//! Go extractor built on tree-sitter.
//!
//! Emits function/method/type symbols, call and import references, and import
//! bindings. Exported-ness follows Go's capitalization rule; method symbols
//! are qualified by receiver type (`Greeter.Greet`). Go comments are anonymous
//! extras, so doc comments walk the plain sibling chain.

use std::collections::{HashMap, HashSet};

use anyhow::{anyhow, Result};
use tree_sitter::{Node, Parser};

use super::{
    collapse_whitespace, find_child, make_node_id, named_children_vec, pos_of, span_of,
    truncate_chars, ExtractedBinding, ExtractedEdge, ExtractedNode, ExtractedRef, ExtractionResult,
    Span, MAX_DOCSTRING_LEN, MAX_SIGNATURE_LEN,
};

/// Extract symbols and references from a Go source file.
pub fn extract_file(file_path: &str, source: &str) -> Result<ExtractionResult> {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_go::LANGUAGE.into())
        .map_err(|e| anyhow!("failed to load tree-sitter grammar: {e}"))?;
    let tree = parser
        .parse(source, None)
        .ok_or_else(|| anyhow!("tree-sitter produced no syntax tree"))?;

    let mut extractor = GoExtractor::new(file_path, source);
    extractor.run(tree.root_node())?;
    Ok(extractor.finish())
}

struct SymbolSpec {
    kind: &'static str,
    name: String,
    qname_base: String,
    span: Span,
    signature: Option<String>,
    docstring: Option<String>,
    is_exported: bool,
}

struct GoExtractor<'a> {
    file_path: &'a str,
    source: &'a str,
    file_node_id: String,
    nodes: Vec<ExtractedNode>,
    edges: Vec<ExtractedEdge>,
    refs: Vec<ExtractedRef>,
    ref_dedupe: HashSet<(String, String, String, u32, u32)>,
    bindings: Vec<ExtractedBinding>,
    used_qnames: HashMap<(String, String), usize>,
    fn_owners: HashMap<usize, String>,
    /// Receiver type of the enclosing method, for reference ownership context.
    method_class_by_start: HashMap<usize, String>,
}

impl<'a> GoExtractor<'a> {
    fn new(file_path: &'a str, source: &'a str) -> Self {
        Self {
            file_path,
            source,
            file_node_id: make_node_id(file_path, file_path, "file"),
            nodes: Vec::new(),
            edges: Vec::new(),
            refs: Vec::new(),
            ref_dedupe: HashSet::new(),
            bindings: Vec::new(),
            used_qnames: HashMap::new(),
            fn_owners: HashMap::new(),
            method_class_by_start: HashMap::new(),
        }
    }

    fn finish(self) -> ExtractionResult {
        ExtractionResult {
            nodes: self.nodes,
            edges: self.edges,
            refs: self.refs,
            bindings: self.bindings,
            export_aliases: Vec::new(),
        }
    }

    fn text(&self, node: Node) -> &'a str {
        self.source.get(node.byte_range()).unwrap_or("")
    }

    fn slice(&self, start: usize, end: usize) -> &'a str {
        if end <= start {
            return "";
        }
        self.source.get(start..end).unwrap_or("")
    }

    fn sig_until(&self, start_byte: usize, end_byte: usize) -> Option<String> {
        let raw = collapse_whitespace(self.slice(start_byte, end_byte));
        let trimmed = raw.trim().trim_end_matches('{').trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(truncate_chars(trimmed, MAX_SIGNATURE_LEN))
        }
    }

    /// Leading `//` or `/* */` comments directly above a node (unnamed extras).
    fn doc_before(&self, node: Node) -> Option<String> {
        let mut comments: Vec<Node> = Vec::new();
        let mut next_start_row = node.start_position().row;
        let mut cursor = node.prev_sibling();
        while let Some(prev) = cursor {
            if prev.kind() != "comment" {
                break;
            }
            if prev.end_position().row + 1 < next_start_row {
                break;
            }
            comments.push(prev);
            next_start_row = prev.start_position().row;
            cursor = prev.prev_sibling();
        }
        if comments.is_empty() {
            return None;
        }
        comments.reverse();
        let raw = comments
            .iter()
            .map(|c| self.text(*c))
            .collect::<Vec<_>>()
            .join("\n");
        let stripped: Vec<String> = raw
            .lines()
            .map(|l| l.trim().trim_start_matches('/').trim().to_string())
            .filter(|l| !l.is_empty())
            .collect();
        if stripped.is_empty() {
            None
        } else {
            Some(truncate_chars(&stripped.join("\n"), MAX_DOCSTRING_LEN))
        }
    }

    fn add_symbol(&mut self, spec: SymbolSpec) -> String {
        let mut qname = spec.qname_base.clone();
        let key = (qname.clone(), spec.kind.to_string());
        if let Some(count) = self.used_qnames.get_mut(&key) {
            *count += 1;
            qname = format!("{}#{}", spec.qname_base, count);
        } else {
            self.used_qnames.insert(key, 1);
        }
        let id = make_node_id(self.file_path, &qname, spec.kind);
        self.nodes.push(ExtractedNode {
            id: id.clone(),
            kind: spec.kind.to_string(),
            name: spec.name,
            qualified_name: qname,
            start_line: spec.span.start_line,
            end_line: spec.span.end_line.max(spec.span.start_line),
            start_col: spec.span.start_col,
            end_col: spec.span.end_col,
            signature: spec.signature,
            docstring: spec.docstring,
            visibility: None,
            is_exported: spec.is_exported,
            is_async: false,
        });
        id
    }

    fn add_contains(&mut self, parent_id: &str, child_id: &str) {
        if parent_id == child_id {
            return;
        }
        self.edges.push(ExtractedEdge {
            source: parent_id.to_string(),
            target: child_id.to_string(),
            kind: "contains".to_string(),
            line: None,
            col: None,
            confidence: 1.0,
        });
    }

    fn add_exports(&mut self, node_id: &str) {
        self.edges.push(ExtractedEdge {
            source: self.file_node_id.clone(),
            target: node_id.to_string(),
            kind: "exports".to_string(),
            line: None,
            col: None,
            confidence: 1.0,
        });
    }

    #[allow(clippy::too_many_arguments)]
    fn push_ref(
        &mut self,
        from: &str,
        kind: &str,
        name: &str,
        at: Node,
        is_member: bool,
        receiver: Option<&str>,
        enclosing_class: Option<&str>,
    ) {
        if name.is_empty() {
            return;
        }
        let (line, col) = pos_of(at);
        let key = (
            from.to_string(),
            kind.to_string(),
            name.to_string(),
            line,
            col,
        );
        if !self.ref_dedupe.insert(key) {
            return;
        }
        self.refs.push(ExtractedRef {
            from_node_id: from.to_string(),
            reference_name: name.to_string(),
            reference_kind: kind.to_string(),
            line,
            col,
            is_member,
            receiver: receiver.map(|s| s.to_string()),
            enclosing_class: enclosing_class.map(|s| s.to_string()),
        });
    }

    fn is_exported_name(name: &str) -> bool {
        name.chars()
            .next()
            .map(|c| c.is_ascii_uppercase())
            .unwrap_or(false)
    }

    // ------------------------------------------------------------------
    // Top-level driver
    // ------------------------------------------------------------------

    fn run(&mut self, root: Node) -> Result<()> {
        let file_name = self.file_path.rsplit('/').next().unwrap_or(self.file_path);
        self.add_symbol(SymbolSpec {
            kind: "file",
            name: file_name.to_string(),
            qname_base: self.file_path.to_string(),
            span: span_of(root),
            signature: None,
            docstring: None,
            is_exported: false,
        });

        let file_id = self.file_node_id.clone();
        for node in named_children_vec(root) {
            self.process_top_level(node, &file_id);
        }

        let file_id = self.file_node_id.clone();
        self.scan_refs(root, &file_id, None);
        Ok(())
    }

    fn process_top_level(&mut self, node: Node, container_id: &str) {
        match node.kind() {
            "import_declaration" => self.handle_import(node),
            "function_declaration" => self.handle_function(node, "", container_id, "function"),
            "method_declaration" => self.handle_method(node, container_id),
            "type_declaration" => self.handle_type_declaration(node, container_id),
            "const_declaration" => self.handle_const_or_var(node, container_id, "constant"),
            "var_declaration" => self.handle_const_or_var(node, container_id, "variable"),
            _ => {}
        }
    }

    // ------------------------------------------------------------------
    // Imports
    // ------------------------------------------------------------------

    fn handle_import(&mut self, node: Node) {
        let specs: Vec<Node> = match find_child(node, "import_spec_list") {
            Some(list) => list
                .children(&mut list.walk())
                .filter(|c| c.kind() == "import_spec")
                .collect(),
            // Single-import form: `import "path"` has a direct import_spec child.
            None => node
                .children(&mut node.walk())
                .filter(|c| c.kind() == "import_spec")
                .collect(),
        };
        for spec in specs {
            let Some(path_node) = spec.child_by_field_name("path") else {
                continue;
            };
            let path = self.text(path_node).trim_matches('"').to_string();
            if path.is_empty() {
                continue;
            }
            let file_id = self.file_node_id.clone();
            self.push_ref(&file_id, "imports", &path, path_node, false, None, None);
            let alias = spec
                .child_by_field_name("name")
                .map(|n| self.text(n).to_string());
            let local =
                alias.unwrap_or_else(|| path.rsplit('/').next().unwrap_or_default().to_string());
            if !local.is_empty() && local != "_" && local != "." {
                self.bindings.push(ExtractedBinding {
                    module_specifier: path.clone(),
                    local_name: local,
                    imported_name: "*".to_string(),
                    kind: "namespace".to_string(),
                });
            }
        }
    }

    // ------------------------------------------------------------------
    // Declarations
    // ------------------------------------------------------------------

    fn handle_function(
        &mut self,
        node: Node,
        prefix: &str,
        container_id: &str,
        kind: &'static str,
    ) {
        let Some(name_node) = node.child_by_field_name("name") else {
            return;
        };
        let name = self.text(name_node).to_string();
        if name.is_empty() {
            return;
        }
        let body = node.child_by_field_name("body");
        let sig = self.sig_until(
            node.start_byte(),
            body.map(|b| b.start_byte()).unwrap_or(node.end_byte()),
        );
        let doc = self.doc_before(node);
        let is_exported = Self::is_exported_name(&name);
        let id = self.add_symbol(SymbolSpec {
            kind,
            name: name.clone(),
            qname_base: format!("{prefix}{name}"),
            span: span_of(node),
            signature: sig,
            docstring: doc,
            is_exported,
        });
        self.add_contains(container_id, &id);
        if is_exported {
            self.add_exports(&id);
        }
        if body.is_some() {
            self.fn_owners.insert(node.start_byte(), id);
        }
    }

    fn handle_method(&mut self, node: Node, container_id: &str) {
        let Some(name_node) = node.child_by_field_name("name") else {
            return;
        };
        let name = self.text(name_node).to_string();
        let receiver_type = node
            .child_by_field_name("receiver")
            .and_then(|r| find_child(r, "parameter_declaration"))
            .and_then(|p| p.child_by_field_name("type"))
            .map(|t| {
                let mut ty = t;
                if ty.kind() == "pointer_type" {
                    if let Some(inner) = find_child(ty, "type_identifier") {
                        ty = inner;
                    }
                }
                self.text(ty).to_string()
            })
            .unwrap_or_default();
        if name.is_empty() || receiver_type.is_empty() {
            return;
        }
        let body = node.child_by_field_name("body");
        let sig = self.sig_until(
            node.start_byte(),
            body.map(|b| b.start_byte()).unwrap_or(node.end_byte()),
        );
        let doc = self.doc_before(node);
        let is_exported = Self::is_exported_name(&name);
        let id = self.add_symbol(SymbolSpec {
            kind: "method",
            name: name.clone(),
            qname_base: format!("{receiver_type}.{name}"),
            span: span_of(node),
            signature: sig,
            docstring: doc,
            is_exported,
        });
        self.add_contains(container_id, &id);
        if is_exported {
            self.add_exports(&id);
        }
        if body.is_some() {
            self.fn_owners.insert(node.start_byte(), id.clone());
            self.method_class_by_start
                .insert(node.start_byte(), receiver_type);
        }
    }

    fn handle_type_declaration(&mut self, node: Node, container_id: &str) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "type_spec" => self.handle_type_spec(child, node, container_id),
                "type_alias" => self.handle_go_type_alias(child, container_id),
                _ => {}
            }
        }
    }

    fn handle_type_spec(&mut self, spec: Node, decl: Node, container_id: &str) {
        let Some(name_node) = spec.child_by_field_name("name") else {
            return;
        };
        let name = self.text(name_node).to_string();
        if name.is_empty() {
            return;
        }
        let Some(type_node) = spec.child_by_field_name("type") else {
            return;
        };
        let kind = match type_node.kind() {
            "struct_type" => "class",
            "interface_type" => "interface",
            _ => "type_alias",
        };
        let sig = self
            .sig_until(spec.start_byte(), type_node.start_byte())
            .or_else(|| self.sig_until(spec.start_byte(), spec.end_byte()));
        let doc = self.doc_before(decl);
        let is_exported = Self::is_exported_name(&name);
        let id = self.add_symbol(SymbolSpec {
            kind,
            name: name.clone(),
            qname_base: name.clone(),
            span: span_of(spec),
            signature: sig,
            docstring: doc,
            is_exported,
        });
        self.add_contains(container_id, &id);
        if is_exported {
            self.add_exports(&id);
        }

        match type_node.kind() {
            "struct_type" => self.handle_struct_members(type_node, &name, &id),
            "interface_type" => self.handle_interface_members(type_node, &name, &id),
            _ => {}
        }
    }

    fn handle_go_type_alias(&mut self, alias: Node, container_id: &str) {
        let Some(name_node) = alias.child_by_field_name("name") else {
            return;
        };
        let name = self.text(name_node).to_string();
        if name.is_empty() {
            return;
        }
        let doc = self.doc_before(alias);
        let is_exported = Self::is_exported_name(&name);
        let id = self.add_symbol(SymbolSpec {
            kind: "type_alias",
            name: name.clone(),
            qname_base: name,
            span: span_of(alias),
            signature: self.sig_until(alias.start_byte(), alias.end_byte()),
            docstring: doc,
            is_exported,
        });
        self.add_contains(container_id, &id);
        if is_exported {
            self.add_exports(&id);
        }
    }

    fn handle_struct_members(&mut self, struct_type: Node, class_name: &str, class_id: &str) {
        let Some(list) = find_child(struct_type, "field_declaration_list") else {
            return;
        };
        for field in list
            .children(&mut list.walk())
            .filter(|c| c.kind() == "field_declaration")
        {
            let Some(type_node) = field.child_by_field_name("type") else {
                continue;
            };
            match field.child_by_field_name("name") {
                Some(name_node) => {
                    let name = self.text(name_node).to_string();
                    if name.is_empty() {
                        continue;
                    }
                    let doc = self.doc_before(field);
                    let is_exported = Self::is_exported_name(&name);
                    let id = self.add_symbol(SymbolSpec {
                        kind: "property",
                        name: name.clone(),
                        qname_base: format!("{class_name}.{name}"),
                        span: span_of(field),
                        signature: self.sig_until(field.start_byte(), type_node.start_byte()),
                        docstring: doc,
                        is_exported,
                    });
                    self.add_contains(class_id, &id);
                    if is_exported {
                        self.add_exports(&id);
                    }
                }
                None => {
                    // Embedded field: `type A struct { B }` -> A extends B.
                    if type_node.kind() == "type_identifier" {
                        let base = self.text(type_node).to_string();
                        let class_ctx = class_name.to_string();
                        self.push_ref(
                            class_id,
                            "extends",
                            &base,
                            type_node,
                            false,
                            None,
                            Some(&class_ctx),
                        );
                    }
                }
            }
        }
    }

    fn handle_interface_members(&mut self, interface_type: Node, iface_name: &str, iface_id: &str) {
        for elem in named_children_vec(interface_type)
            .into_iter()
            .filter(|n| n.kind() == "method_elem")
        {
            let Some(name_node) = elem.child_by_field_name("name") else {
                continue;
            };
            let name = self.text(name_node).to_string();
            if name.is_empty() {
                continue;
            }
            let doc = self.doc_before(elem);
            let is_exported = Self::is_exported_name(&name);
            let id = self.add_symbol(SymbolSpec {
                kind: "method",
                name: name.clone(),
                qname_base: format!("{iface_name}.{name}"),
                span: span_of(elem),
                signature: self.sig_until(elem.start_byte(), elem.end_byte()),
                docstring: doc,
                is_exported,
            });
            self.add_contains(iface_id, &id);
            if is_exported {
                self.add_exports(&id);
            }
        }
    }

    fn handle_const_or_var(&mut self, node: Node, container_id: &str, kind: &'static str) {
        let doc = self.doc_before(node);
        for spec in node
            .children(&mut node.walk())
            .filter(|c| matches!(c.kind(), "const_spec" | "var_spec"))
        {
            let declared: Vec<String> = spec
                .children(&mut spec.walk())
                .filter(|c| c.kind() == "identifier")
                .map(|c| self.text(c).to_string())
                .collect();
            for name in declared {
                if name.is_empty() {
                    continue;
                }
                let value = spec.child_by_field_name("value");
                let sig = match value {
                    Some(v) => self.sig_until(spec.start_byte(), v.start_byte()),
                    None => self.sig_until(spec.start_byte(), spec.end_byte()),
                };
                let is_exported = Self::is_exported_name(&name);
                let id = self.add_symbol(SymbolSpec {
                    kind,
                    name: name.clone(),
                    qname_base: name.clone(),
                    span: span_of(spec),
                    signature: sig,
                    docstring: doc.clone(),
                    is_exported,
                });
                self.add_contains(container_id, &id);
                if is_exported {
                    self.add_exports(&id);
                }
            }
        }
    }

    // ------------------------------------------------------------------
    // Reference scanning
    // ------------------------------------------------------------------

    fn scan_refs(&mut self, node: Node, owner: &str, class_ctx: Option<&str>) {
        if node.kind() == "import_declaration" {
            return;
        }
        let mut next_owner = owner.to_string();
        let mut next_class = class_ctx.map(|s| s.to_string());
        if let Some(id) = self.fn_owners.get(&node.start_byte()) {
            next_owner = id.clone();
        }
        if let Some(cls) = self.method_class_by_start.get(&node.start_byte()) {
            next_class = Some(cls.clone());
        }

        match node.kind() {
            "call_expression" => {
                if let Some(func) = node.child_by_field_name("function") {
                    self.emit_call_ref(func, &next_owner, next_class.as_deref());
                }
            }
            "composite_literal" => {
                if let Some(type_node) = node.child_by_field_name("type") {
                    if type_node.kind() == "type_identifier" {
                        let name = self.text(type_node).to_string();
                        self.push_ref(
                            &next_owner,
                            "instantiates",
                            &name,
                            type_node,
                            false,
                            None,
                            next_class.as_deref(),
                        );
                    }
                }
            }
            _ => {}
        }

        for child in named_children_vec(node) {
            self.scan_refs(child, &next_owner, next_class.as_deref());
        }
    }

    fn emit_call_ref(&mut self, func: Node, owner: &str, class_ctx: Option<&str>) {
        match func.kind() {
            "identifier" => {
                let name = self.text(func).to_string();
                self.push_ref(owner, "calls", &name, func, false, None, class_ctx);
            }
            "selector_expression" => {
                let Some(field) = func.child_by_field_name("field") else {
                    return;
                };
                let name = self.text(field).to_string();
                let receiver = func
                    .child_by_field_name("operand")
                    .map(|o| self.receiver_text(o));
                self.push_ref(
                    owner,
                    "calls",
                    &name,
                    field,
                    true,
                    receiver.as_deref(),
                    class_ctx,
                );
            }
            _ => {}
        }
    }

    /// Best-effort receiver name: the innermost operand of a chained selector.
    fn receiver_text(&self, operand: Node) -> String {
        let mut cur = operand;
        for _ in 0..8 {
            if cur.kind() == "selector_expression" {
                match cur.child_by_field_name("operand") {
                    Some(inner) => cur = inner,
                    None => break,
                }
            } else {
                break;
            }
        }
        self.text(cur).to_string()
    }
}
