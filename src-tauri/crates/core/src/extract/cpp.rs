//! C/C++ extractor built on tree-sitter.
//!
//! Emits namespace/class/function/method symbols, call / include / inheritance
//! references. Class members track `public`/`protected`/`private` from access
//! specifiers; out-of-line method definitions (`void C::f() {}`) qualify as
//! methods of their class. Quoted `#include`s become import bindings resolved
//! by the resolver; angle includes are treated as external and skipped.

use std::collections::{HashMap, HashSet};

use anyhow::{anyhow, Result};
use tree_sitter::{Node, Parser};

use super::{
    collapse_whitespace, find_child, make_node_id, named_children_vec, pos_of, span_of,
    truncate_chars, ExtractedBinding, ExtractedEdge, ExtractedNode, ExtractedRef, ExtractionResult,
    Span, MAX_DOCSTRING_LEN, MAX_SIGNATURE_LEN,
};

/// Extract symbols and references from a C/C++ source file.
pub fn extract_file(file_path: &str, source: &str) -> Result<ExtractionResult> {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_cpp::LANGUAGE.into())
        .map_err(|e| anyhow!("failed to load tree-sitter grammar: {e}"))?;
    let tree = parser
        .parse(source, None)
        .ok_or_else(|| anyhow!("tree-sitter produced no syntax tree"))?;

    let mut extractor = CppExtractor::new(file_path, source);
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
    visibility: Option<String>,
    is_exported: bool,
}

struct CppExtractor<'a> {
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
    /// Class name of the enclosing method body, for reference context.
    method_class_by_start: HashMap<usize, String>,
}

impl<'a> CppExtractor<'a> {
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
        let trimmed = raw
            .trim()
            .trim_end_matches(';')
            .trim()
            .trim_end_matches('{')
            .trim();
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
        let cleaned = clean_cpp_comment(&raw);
        if cleaned.is_empty() {
            None
        } else {
            Some(truncate_chars(&cleaned, MAX_DOCSTRING_LEN))
        }
    }

    /// Doc comment for a declaration, also accepting a comment above a
    /// wrapping `template_declaration`.
    fn doc_for(&self, node: Node) -> Option<String> {
        if let Some(direct) = self.doc_before(node) {
            return Some(direct);
        }
        match node.parent() {
            Some(p) if p.kind() == "template_declaration" => self.doc_before(p),
            _ => None,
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
            visibility: spec.visibility,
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
            visibility: None,
            is_exported: false,
        });

        let file_id = self.file_node_id.clone();
        self.process_declarations(root, &file_id);

        let file_id = self.file_node_id.clone();
        self.scan_refs(root, &file_id, None);
        Ok(())
    }

    /// Process declaration nodes in a translation unit or namespace body,
    /// unwrapping template declarations to their wrapped definition.
    fn process_declarations(&mut self, scope: Node, container_id: &str) {
        for node in scope.children(&mut scope.walk()) {
            let node = match node.kind() {
                "template_declaration" => {
                    let inner: Option<Node> = {
                        let mut cursor = node.walk();
                        let found: Option<Node> = node
                            .named_children(&mut cursor)
                            .find(|n| n.kind() != "template_parameter_list");
                        found
                    };
                    match inner {
                        Some(inner) => inner,
                        None => continue,
                    }
                }
                "declaration"
                | "function_definition"
                | "class_specifier"
                | "struct_specifier"
                | "namespace_definition"
                | "enum_specifier"
                | "alias_declaration"
                | "preproc_include"
                | "type_definition" => node,
                _ => continue,
            };
            self.process_declaration(node, container_id);
        }
    }

    fn process_declaration(&mut self, node: Node, container_id: &str) {
        match node.kind() {
            "preproc_include" => self.handle_include(node),
            "namespace_definition" => self.handle_namespace(node, container_id),
            "class_specifier" | "struct_specifier" => {
                self.handle_class(node, container_id);
            }
            "function_definition" => self.handle_function_definition(node, container_id),
            "declaration" => self.handle_declaration(node, container_id),
            "enum_specifier" => self.handle_enum(node, container_id),
            "alias_declaration" | "type_definition" => self.handle_type_alias(node, container_id),
            _ => {}
        }
    }

    // ------------------------------------------------------------------
    // Includes / namespaces
    // ------------------------------------------------------------------

    fn handle_include(&mut self, node: Node) {
        let Some(path_node) = node.child_by_field_name("path") else {
            return;
        };
        // Angle includes are external system headers; quoted includes resolve
        // against the project.
        if path_node.kind() != "string_literal" {
            return;
        }
        let path = self.text(path_node).trim_matches('"').to_string();
        if path.is_empty() {
            return;
        }
        let file_id = self.file_node_id.clone();
        self.push_ref(&file_id, "imports", &path, path_node, false, None, None);
        self.bindings.push(ExtractedBinding {
            module_specifier: path,
            local_name: "*".to_string(),
            imported_name: "*".to_string(),
            kind: "namespace".to_string(),
        });
    }

    fn handle_namespace(&mut self, node: Node, container_id: &str) {
        let name = node
            .child_by_field_name("name")
            .map(|n| self.text(n).to_string())
            .unwrap_or_default();
        let body = node.child_by_field_name("body");
        let doc = self.doc_before(node);
        let id = self.add_symbol(SymbolSpec {
            kind: "namespace",
            name: name.clone(),
            qname_base: name,
            span: span_of(node),
            signature: self.sig_until(
                node.start_byte(),
                body.map(|b| b.start_byte()).unwrap_or(node.end_byte()),
            ),
            docstring: doc,
            visibility: None,
            is_exported: true,
        });
        self.add_contains(container_id, &id);
        if let Some(body) = body {
            self.process_declarations(body, &id);
        }
    }

    // ------------------------------------------------------------------
    // Classes
    // ------------------------------------------------------------------

    fn handle_class(&mut self, node: Node, container_id: &str) {
        let name = node
            .child_by_field_name("name")
            .map(|n| self.text(n).to_string())
            .unwrap_or_default();
        if name.is_empty() {
            return;
        }
        let body = node.child_by_field_name("body");
        let doc = self.doc_for(node);
        let class_id = self.add_symbol(SymbolSpec {
            kind: "class",
            name: name.clone(),
            qname_base: name.clone(),
            span: span_of(node),
            signature: self.sig_until(
                node.start_byte(),
                body.map(|b| b.start_byte()).unwrap_or(node.end_byte()),
            ),
            docstring: doc,
            visibility: None,
            is_exported: true,
        });
        self.add_contains(container_id, &class_id);
        self.add_exports(&class_id);

        if let Some(base_clause) = find_child(node, "base_class_clause") {
            for base in base_clause.children(&mut base_clause.walk()) {
                if base.kind() == "type_identifier" {
                    let base_name = self.text(base).to_string();
                    let class_ctx = name.clone();
                    self.push_ref(
                        &class_id,
                        "extends",
                        &base_name,
                        base,
                        false,
                        None,
                        Some(&class_ctx),
                    );
                }
            }
        }

        if let Some(body) = body {
            let default_visibility = if node.kind() == "struct_specifier" { "public" } else { "private" };
            self.handle_class_body(body, &name, &class_id, default_visibility);
        }
    }

    fn handle_class_body(&mut self, body: Node, class_name: &str, class_id: &str, default_visibility: &str) {
        let mut visibility = default_visibility.to_string();

        for member in body.children(&mut body.walk()) {
            match member.kind() {
                "access_specifier" => {
                    visibility = self.text(member).trim_end_matches(':').to_string();
                }
                "function_definition" => {
                    self.handle_method(member, class_name, class_id, &visibility)
                }
                "field_declaration" => {
                    self.handle_field_declaration(member, class_name, class_id, &visibility)
                }
                "declaration" => {
                    self.handle_member_declaration(member, class_name, class_id, &visibility)
                }
                _ => {}
            }
        }
    }

    fn handle_method(&mut self, node: Node, class_name: &str, class_id: &str, visibility: &str) {
        let Some(declarator) = node.child_by_field_name("declarator") else {
            return;
        };
        let Some(name_node) = declarator.child_by_field_name("declarator") else {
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
        let id = self.add_symbol(SymbolSpec {
            kind: "method",
            name: name.clone(),
            qname_base: format!("{class_name}.{name}"),
            span: span_of(node),
            signature: sig,
            docstring: doc,
            visibility: Some(visibility.to_string()),
            is_exported: false,
        });
        self.add_contains(class_id, &id);
        if body.is_some() {
            self.fn_owners.insert(node.start_byte(), id);
            self.method_class_by_start
                .insert(node.start_byte(), class_name.to_string());
        }
    }

    /// `field_declaration` covers method declarations (`void run();`) and data
    /// members (`int size_;`).
    fn handle_field_declaration(
        &mut self,
        member: Node,
        class_name: &str,
        class_id: &str,
        visibility: &str,
    ) {
        match find_child(member, "function_declarator") {
            Some(fdeclarator) => {
                let Some(name_node) = fdeclarator.child_by_field_name("declarator") else {
                    return;
                };
                let name = self.text(name_node).to_string();
                if name.is_empty() {
                    return;
                }
                let doc = self.doc_before(member);
                let id = self.add_symbol(SymbolSpec {
                    kind: "method",
                    name: name.clone(),
                    qname_base: format!("{class_name}.{name}"),
                    span: span_of(member),
                    signature: self.sig_until(member.start_byte(), member.end_byte()),
                    docstring: doc,
                    visibility: Some(visibility.to_string()),
                    is_exported: false,
                });
                self.add_contains(class_id, &id);
            }
            None => {
                // Data member: the declarator is a bare field_identifier.
                let name_node = member
                    .children(&mut member.walk())
                    .find(|c| c.kind() == "field_identifier");
                let Some(name_node) = name_node else {
                    return;
                };
                let name = self.text(name_node).to_string();
                if name.is_empty() {
                    return;
                }
                let doc = self.doc_before(member);
                let id = self.add_symbol(SymbolSpec {
                    kind: "property",
                    name: name.clone(),
                    qname_base: format!("{class_name}.{name}"),
                    span: span_of(member),
                    signature: self.sig_until(member.start_byte(), name_node.start_byte()),
                    docstring: doc,
                    visibility: Some(visibility.to_string()),
                    is_exported: false,
                });
                self.add_contains(class_id, &id);
            }
        }
    }

    /// Constructor / destructor declarations inside a class body are plain
    /// `declaration` nodes with an `identifier` (or destructor) declarator.
    fn handle_member_declaration(
        &mut self,
        member: Node,
        class_name: &str,
        class_id: &str,
        visibility: &str,
    ) {
        let Some(declarator) = member.child_by_field_name("declarator") else {
            return;
        };
        if declarator.kind() != "function_declarator" {
            return;
        }
        let name_node = declarator
            .child_by_field_name("declarator")
            .or_else(|| find_child(declarator, "destructor_name"));
        let Some(name_node) = name_node else {
            return;
        };
        let name = self.text(name_node).to_string();
        if name.is_empty() {
            return;
        }
        let doc = self.doc_before(member);
        let id = self.add_symbol(SymbolSpec {
            kind: "method",
            name: name.clone(),
            qname_base: format!("{class_name}.{name}"),
            span: span_of(member),
            signature: self.sig_until(member.start_byte(), member.end_byte()),
            docstring: doc,
            visibility: Some(visibility.to_string()),
            is_exported: false,
        });
        self.add_contains(class_id, &id);
    }

    // ------------------------------------------------------------------
    // Free functions, variables, enums, type aliases
    // ------------------------------------------------------------------

    fn handle_function_definition(&mut self, node: Node, container_id: &str) {
        let Some(declarator) = node.child_by_field_name("declarator") else {
            return;
        };
        if declarator.kind() != "function_declarator" {
            return;
        }
        let body = node.child_by_field_name("body");
        let sig = self.sig_until(
            node.start_byte(),
            body.map(|b| b.start_byte()).unwrap_or(node.end_byte()),
        );
        let doc = self.doc_for(node);

        // Out-of-line method definition: `void Widget::run() { ... }`.
        match declarator.child_by_field_name("declarator") {
            Some(name_node) if name_node.kind() == "qualified_identifier" => {
                let name = name_node
                    .child_by_field_name("name")
                    .map(|n| self.text(n).to_string())
                    .unwrap_or_default();
                let scope = name_node
                    .child_by_field_name("scope")
                    .map(|n| self.text(n).to_string())
                    .unwrap_or_default();
                if name.is_empty() || scope.is_empty() {
                    return;
                }
                let id = self.add_symbol(SymbolSpec {
                    kind: "method",
                    name: name.clone(),
                    qname_base: format!("{scope}.{name}"),
                    span: span_of(node),
                    signature: sig,
                    docstring: doc,
                    visibility: None,
                    is_exported: false,
                });
                self.add_contains(container_id, &id);
                if body.is_some() {
                    self.fn_owners.insert(node.start_byte(), id);
                    self.method_class_by_start.insert(node.start_byte(), scope);
                }
            }
            Some(name_node) => {
                let name = self.text(name_node).to_string();
                if name.is_empty() {
                    return;
                }
                let id = self.add_symbol(SymbolSpec {
                    kind: "function",
                    name: name.clone(),
                    qname_base: name,
                    span: span_of(node),
                    signature: sig,
                    docstring: doc,
                    visibility: None,
                    is_exported: true,
                });
                self.add_contains(container_id, &id);
                if body.is_some() {
                    self.fn_owners.insert(node.start_byte(), id);
                }
            }
            None => {}
        }
    }

    fn handle_declaration(&mut self, node: Node, container_id: &str) {
        // Function declaration (no body): `void run();`
        if let Some(declarator) = node.child_by_field_name("declarator") {
            if declarator.kind() == "function_declarator" {
                let name_node = declarator
                    .child_by_field_name("declarator")
                    .or_else(|| find_child(declarator, "destructor_name"));
                if let Some(name_node) = name_node {
                    let name = self.text(name_node).to_string();
                    if !name.is_empty() {
                        let doc = self.doc_before(node);
                        let id = self.add_symbol(SymbolSpec {
                            kind: "function",
                            name: name.clone(),
                            qname_base: name,
                            span: span_of(node),
                            signature: self.sig_until(node.start_byte(), node.end_byte()),
                            docstring: doc,
                            visibility: None,
                            is_exported: true,
                        });
                        self.add_contains(container_id, &id);
                        return;
                    }
                }
            }
        }

        // Variable declaration: `const int kMax = 10;` (init_declarator) and
        // the initializer-less `int plain;` (bare identifier declarator).
        let is_const = node
            .children(&mut node.walk())
            .any(|c| c.kind() == "type_qualifier" && self.text(c).contains("const"));
        let declarators: Vec<Node> = node
            .children(&mut node.walk())
            .filter(|c| matches!(c.kind(), "init_declarator" | "identifier"))
            .collect();
        let doc = self.doc_before(node);
        for d in declarators {
            let name_node = if d.kind() == "identifier" {
                Some(d)
            } else {
                d.child_by_field_name("declarator")
            };
            let Some(name_node) = name_node else {
                continue;
            };
            if name_node.kind() != "identifier" {
                continue;
            }
            let name = self.text(name_node).to_string();
            if name.is_empty() {
                continue;
            }
            let value = d.child_by_field_name("value");
            let kind: &'static str = if is_const { "constant" } else { "variable" };
            let sig = match value {
                Some(v) => self.sig_until(node.start_byte(), v.start_byte()),
                None => self.sig_until(node.start_byte(), name_node.end_byte()),
            };
            let id = self.add_symbol(SymbolSpec {
                kind,
                name: name.clone(),
                qname_base: name,
                span: span_of(node),
                signature: sig,
                docstring: doc.clone(),
                visibility: None,
                is_exported: true,
            });
            self.add_contains(container_id, &id);
        }
    }

    fn handle_enum(&mut self, node: Node, container_id: &str) {
        let name = node
            .child_by_field_name("name")
            .map(|n| self.text(n).to_string())
            .unwrap_or_default();
        if name.is_empty() {
            return;
        }
        let body = node.child_by_field_name("body");
        let doc = self.doc_before(node);
        let id = self.add_symbol(SymbolSpec {
            kind: "enum",
            name: name.clone(),
            qname_base: name,
            span: span_of(node),
            signature: self.sig_until(
                node.start_byte(),
                body.map(|b| b.start_byte()).unwrap_or(node.end_byte()),
            ),
            docstring: doc,
            visibility: None,
            is_exported: true,
        });
        self.add_contains(container_id, &id);
    }

    fn handle_type_alias(&mut self, node: Node, container_id: &str) {
        let name = node
            .child_by_field_name("name")
            .map(|n| self.text(n).to_string())
            .unwrap_or_default();
        if name.is_empty() {
            return;
        }
        let doc = self.doc_before(node);
        let id = self.add_symbol(SymbolSpec {
            kind: "type_alias",
            name: name.clone(),
            qname_base: name,
            span: span_of(node),
            signature: self.sig_until(node.start_byte(), node.end_byte()),
            docstring: doc,
            visibility: None,
            is_exported: true,
        });
        self.add_contains(container_id, &id);
    }

    // ------------------------------------------------------------------
    // Reference scanning
    // ------------------------------------------------------------------

    fn scan_refs(&mut self, node: Node, owner: &str, class_ctx: Option<&str>) {
        if node.kind() == "preproc_include" {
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
            "new_expression" => {
                if let Some(type_node) = find_descendant_of_kind(node, "type_identifier") {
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
            "type_identifier" if !self.is_definition_position(node) => {
                let name = self.text(node).to_string();
                self.push_ref(
                    &next_owner,
                    "references",
                    &name,
                    node,
                    false,
                    None,
                    next_class.as_deref(),
                );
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
            "field_expression" => {
                let Some(field) = func.child_by_field_name("field") else {
                    return;
                };
                let name = self.text(field).to_string();
                let receiver = func
                    .child_by_field_name("argument")
                    .map(|a| self.text(a).to_string());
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
            "qualified_identifier" => {
                let Some(name_node) = func.child_by_field_name("name") else {
                    return;
                };
                let name = self.text(name_node).to_string();
                let receiver = func
                    .child_by_field_name("scope")
                    .map(|s| self.text(s).to_string());
                self.push_ref(
                    owner,
                    "calls",
                    &name,
                    name_node,
                    true,
                    receiver.as_deref(),
                    class_ctx,
                );
            }
            _ => {}
        }
    }

    /// True when a type_identifier is the name being defined (class/enum/alias
    /// name) or sits inside a base class clause / template parameter list /
    /// new expression, where a separate ref is (or is not) emitted.
    fn is_definition_position(&self, node: Node) -> bool {
        let parent = match node.parent() {
            Some(p) => p,
            None => return false,
        };
        match parent.kind() {
            "class_specifier" | "struct_specifier" | "enum_specifier" | "alias_declaration"
            | "type_definition" => parent.child_by_field_name("name") == Some(node),
            "type_parameter_declaration" => true,
            _ => {
                let mut anc = Some(parent);
                let mut hops = 0;
                while let Some(a) = anc {
                    if hops > 3 {
                        break;
                    }
                    match a.kind() {
                        "base_class_clause" | "type_parameter_declaration" | "new_expression" => {
                            return true
                        }
                        _ => {}
                    }
                    anc = a.parent();
                    hops += 1;
                }
                false
            }
        }
    }
}

fn find_descendant_of_kind<'n>(node: Node<'n>, kind: &str) -> Option<Node<'n>> {
    let mut stack: Vec<Node<'n>> = named_children_vec(node);
    while let Some(cur) = stack.pop() {
        if cur.kind() == kind {
            return Some(cur);
        }
        stack.extend(named_children_vec(cur));
    }
    None
}

/// Strip `//` and `/* */` comment markers from raw comment text.
fn clean_cpp_comment(raw: &str) -> String {
    let trimmed = raw.trim();
    let body = if let Some(rest) = trimmed.strip_prefix("/*") {
        let b = rest.strip_prefix('*').unwrap_or(rest);
        b.strip_suffix("*/").unwrap_or(b)
    } else {
        trimmed
    };
    let lines: Vec<String> = body
        .lines()
        .map(|l| {
            let l = l.trim();
            l.strip_prefix("//").unwrap_or(l).trim()
        })
        .filter(|l| !l.is_empty())
        .map(|l| l.to_string())
        .collect();
    lines.join("\n")
}
