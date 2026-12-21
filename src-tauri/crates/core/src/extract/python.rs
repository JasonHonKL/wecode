//! Python extractor built on tree-sitter.
//!
//! Emits module/class/function symbols, call and import references, and
//! import bindings. Python comments are anonymous extras, so leading-comment
//! docstrings walk the plain sibling chain. Relative `from` imports are
//! pre-resolved against the file's own path into project-relative module
//! paths (e.g. `from ..pkg import x` in `pkg/sub/a.py` -> `pkg`), which is
//! the canonical form the resolver probes.

use std::collections::{HashMap, HashSet};

use anyhow::{anyhow, Result};
use tree_sitter::{Node, Parser};

use super::{
    collapse_whitespace, find_child, make_node_id, named_children_vec, pos_of, span_of,
    truncate_chars, ExtractedBinding, ExtractedEdge, ExtractedNode, ExtractedRef, ExtractionResult,
    Span, MAX_DOCSTRING_LEN, MAX_SIGNATURE_LEN,
};

/// Extract symbols and references from a Python source file.
pub fn extract_file(file_path: &str, source: &str) -> Result<ExtractionResult> {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_python::LANGUAGE.into())
        .map_err(|e| anyhow!("failed to load tree-sitter grammar: {e}"))?;
    let tree = parser
        .parse(source, None)
        .ok_or_else(|| anyhow!("tree-sitter produced no syntax tree"))?;

    let mut extractor = PyExtractor::new(file_path, source);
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
    is_async: bool,
}

struct PyExtractor<'a> {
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
    class_by_start: HashMap<usize, String>,
}

impl<'a> PyExtractor<'a> {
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
            class_by_start: HashMap::new(),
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
        let trimmed = raw.trim().trim_end_matches(':').trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(truncate_chars(trimmed, MAX_SIGNATURE_LEN))
        }
    }

    fn docstring_of_body(&self, node: Node) -> Option<String> {
        let body = node.child_by_field_name("body").unwrap_or(node);
        let first = named_children_vec(body).into_iter().next()?;
        if first.kind() != "expression_statement" {
            return None;
        }
        let string = named_children_vec(first)
            .into_iter()
            .find(|c| c.kind() == "string")?;
        let raw = strip_py_quotes(self.text(string));
        let cleaned = raw.trim();
        if cleaned.is_empty() {
            None
        } else {
            Some(truncate_chars(cleaned, MAX_DOCSTRING_LEN))
        }
    }

    /// Leading `#` comments directly above a node (comments are unnamed extras).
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
            .map(|l| l.trim().strip_prefix('#').unwrap_or(l).trim().to_string())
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
            visibility: spec.visibility,
            is_exported: spec.is_exported,
            is_async: spec.is_async,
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

    fn visibility_for(name: &str) -> Option<String> {
        if name.starts_with('_') {
            Some("private".to_string())
        } else {
            None
        }
    }

    fn is_exported_for(name: &str, in_class: bool) -> bool {
        !in_class && !name.starts_with('_')
    }

    // ------------------------------------------------------------------
    // Top-level driver
    // ------------------------------------------------------------------

    fn run(&mut self, root: Node) -> Result<()> {
        let file_name = self.file_path.rsplit('/').next().unwrap_or(self.file_path);
        let doc = self.docstring_of_body(root);
        self.add_symbol(SymbolSpec {
            kind: "file",
            name: file_name.to_string(),
            qname_base: self.file_path.to_string(),
            span: span_of(root),
            signature: None,
            docstring: doc,
            visibility: None,
            is_exported: false,
            is_async: false,
        });

        let statements = named_children_vec(root);
        let file_id = self.file_node_id.clone();
        self.process_statements(&statements, "", &file_id, false);

        let file_id = self.file_node_id.clone();
        self.scan_refs(root, &file_id, None);
        Ok(())
    }

    fn process_statements(
        &mut self,
        statements: &[Node],
        prefix: &str,
        container_id: &str,
        in_class: bool,
    ) {
        for stmt in statements {
            self.process_statement(*stmt, prefix, container_id, in_class);
        }
    }

    fn process_statement(&mut self, node: Node, prefix: &str, container_id: &str, in_class: bool) {
        // Unwrap decorators: the declaration (and its doc comments) sit inside.
        let node = match node.kind() {
            "decorated_definition" => match node.child_by_field_name("definition") {
                Some(inner) => inner,
                None => return,
            },
            _ => node,
        };
        match node.kind() {
            "import_statement" => self.handle_import(node),
            "import_from_statement" => self.handle_import_from(node),
            "function_definition" => self.handle_function(node, prefix, container_id, "function"),
            "class_definition" => self.handle_class(node, prefix, container_id),
            "expression_statement" => self.handle_assignment(node, prefix, container_id, in_class),
            _ => {}
        }
    }

    // ------------------------------------------------------------------
    // Imports
    // ------------------------------------------------------------------

    fn handle_import(&mut self, node: Node) {
        let file_id = self.file_node_id.clone();
        let module_nodes: Vec<Node> = node
            .children(&mut node.walk())
            .filter(|c| matches!(c.kind(), "dotted_name" | "aliased_import"))
            .collect();
        for m in module_nodes {
            let (dotted, alias) = match m.kind() {
                "aliased_import" => {
                    let dotted = m.child_by_field_name("name");
                    let alias = m
                        .child_by_field_name("alias")
                        .map(|a| self.text(a).to_string());
                    (dotted, alias)
                }
                _ => (Some(m), None),
            };
            let Some(dotted) = dotted else { continue };
            let path = dotted_name_to_path(self.text(dotted));
            if path.is_empty() {
                continue;
            }
            self.push_ref(&file_id, "imports", &path, m, false, None, None);
            // `import a.b` binds the top name `a`; `import a.b as x` binds `x`.
            let local = alias.unwrap_or_else(|| {
                self.text(dotted)
                    .split('.')
                    .next()
                    .unwrap_or_default()
                    .to_string()
            });
            if !local.is_empty() {
                self.bindings.push(ExtractedBinding {
                    module_specifier: path.clone(),
                    local_name: local,
                    imported_name: "*".to_string(),
                    kind: "namespace".to_string(),
                });
            }
        }
    }

    fn handle_import_from(&mut self, node: Node) {
        let module_node = node.child_by_field_name("module_name");
        let Some(module_node) = module_node else {
            return;
        };
        let path = self.canonical_module_path(module_node);
        if path.is_empty() {
            return;
        }
        let file_id = self.file_node_id.clone();
        self.push_ref(&file_id, "imports", &path, module_node, false, None, None);

        let imported: Vec<Node> = match find_child(node, "import_list") {
            Some(list) => list
                .children(&mut list.walk())
                .filter(|c| matches!(c.kind(), "dotted_name" | "aliased_import"))
                .collect(),
            None => match node.child_by_field_name("name") {
                Some(d) => vec![d],
                None => vec![],
            },
        };
        for item in imported {
            let (name_node, alias) = match item.kind() {
                "aliased_import" => {
                    let n = item
                        .child_by_field_name("name")
                        .and_then(|n| find_child(n, "identifier"));
                    let alias = item
                        .child_by_field_name("alias")
                        .map(|a| self.text(a).to_string());
                    (n, alias)
                }
                _ => (find_child(item, "identifier"), None),
            };
            let Some(name_node) = name_node else { continue };
            let imported_name = self.text(name_node).to_string();
            let local = alias.unwrap_or_else(|| imported_name.clone());
            self.bindings.push(ExtractedBinding {
                module_specifier: path.clone(),
                local_name: local,
                imported_name,
                kind: "named".to_string(),
            });
        }
    }

    /// Canonical project-relative module path for an import's module node.
    fn canonical_module_path(&self, module_node: Node) -> String {
        let text = self.text(module_node);
        if module_node.kind() == "dotted_name" {
            return dotted_name_to_path(text);
        }
        // relative_import: leading dots (from the file's directory) then a dotted path.
        let dir = match self.file_path.rfind('/') {
            Some(i) => &self.file_path[..i],
            None => "",
        };
        let (dots, rest) = text.split_at(text.chars().take_while(|c| *c == '.').count());
        let mut base_parts: Vec<&str> = dir.split('/').filter(|p| !p.is_empty()).collect();
        // One dot = current package, two = parent, ...
        for _ in 1..dots.len() {
            base_parts.pop();
        }
        let rest_path = dotted_name_to_path(rest);
        let mut parts = base_parts;
        if !rest_path.is_empty() {
            for seg in rest_path.split('/') {
                parts.push(seg);
            }
        }
        parts.join("/")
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
        let sig = match body {
            Some(b) => self.sig_until(node.start_byte(), b.start_byte()),
            None => self.sig_until(node.start_byte(), node.end_byte()),
        };
        let doc = self
            .docstring_of_body(node)
            .or_else(|| self.doc_before(node));
        let is_async = node
            .children(&mut node.walk())
            .any(|c| !c.is_named() && c.kind() == "async");
        let is_exported = Self::is_exported_for(&name, kind == "method");
        let id = self.add_symbol(SymbolSpec {
            kind,
            name: name.clone(),
            qname_base: format!("{prefix}{name}"),
            span: span_of(node),
            signature: sig,
            docstring: doc,
            visibility: Self::visibility_for(&name),
            is_exported,
            is_async,
        });
        self.add_contains(container_id, &id);
        if is_exported {
            self.add_exports(&id);
        }
        if body.is_some() {
            self.fn_owners.insert(node.start_byte(), id.clone());
        }
        // Nested declarations inside the body.
        if let Some(body) = body {
            let inner: Vec<Node> = named_children_vec(body)
                .into_iter()
                .filter(|n| {
                    matches!(
                        n.kind(),
                        "function_definition" | "class_definition" | "decorated_definition"
                    )
                })
                .collect();
            let inner_prefix = format!("{prefix}{name}.");
            self.process_statements(&inner, &inner_prefix, &id, false);
        }
    }

    fn handle_class(&mut self, node: Node, prefix: &str, container_id: &str) {
        let Some(name_node) = node.child_by_field_name("name") else {
            return;
        };
        let name = self.text(name_node).to_string();
        if name.is_empty() {
            return;
        }
        let qname = format!("{prefix}{name}");
        let body = node.child_by_field_name("body");
        let sig = match &body {
            Some(b) => self.sig_until(node.start_byte(), b.start_byte()),
            None => self.sig_until(node.start_byte(), node.end_byte()),
        };
        let doc = self
            .docstring_of_body(node)
            .or_else(|| self.doc_before(node));
        let class_id = self.add_symbol(SymbolSpec {
            kind: "class",
            name: name.clone(),
            qname_base: qname.clone(),
            span: span_of(node),
            signature: sig,
            docstring: doc,
            visibility: Self::visibility_for(&name),
            is_exported: Self::is_exported_for(&name, false),
            is_async: false,
        });
        self.add_contains(container_id, &class_id);
        if Self::is_exported_for(&name, false) {
            self.add_exports(&class_id);
        }
        self.class_by_start.insert(node.start_byte(), qname.clone());

        // Base classes: plain identifier arguments produce `extends` refs.
        if let Some(args) = find_child(node, "argument_list") {
            let class_id = class_id.clone();
            let class_ctx = qname.clone();
            for arg in named_children_vec(args) {
                if arg.kind() == "identifier" {
                    let base = self.text(arg).to_string();
                    self.push_ref(
                        &class_id,
                        "extends",
                        &base,
                        arg,
                        false,
                        None,
                        Some(&class_ctx),
                    );
                }
            }
        }

        if let Some(body) = body {
            let members: Vec<Node> = named_children_vec(body)
                .into_iter()
                .map(|n| match n.kind() {
                    "decorated_definition" => n.child_by_field_name("definition").unwrap_or(n),
                    _ => n,
                })
                .collect();
            for member in members {
                match member.kind() {
                    "function_definition" => {
                        self.handle_function(member, &format!("{qname}."), &class_id, "method")
                    }
                    "class_definition" => {
                        self.handle_class(member, &format!("{qname}."), &class_id)
                    }
                    "expression_statement" => {
                        self.handle_assignment(member, &format!("{qname}."), &class_id, true)
                    }
                    _ => {}
                }
            }
        }
    }

    fn handle_assignment(&mut self, node: Node, prefix: &str, container_id: &str, in_class: bool) {
        let Some(assign) = named_children_vec(node)
            .into_iter()
            .find(|n| n.kind() == "assignment")
        else {
            return;
        };
        let Some(left) = assign.child_by_field_name("left") else {
            return;
        };
        if left.kind() != "identifier" {
            return;
        }
        let name = self.text(left).to_string();
        if name.is_empty() {
            return;
        }
        let value = assign.child_by_field_name("value");
        let kind: &'static str = if in_class {
            "property"
        } else if name
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
        {
            "constant"
        } else {
            "variable"
        };
        let sig = match value {
            Some(v) => self.sig_until(node.start_byte(), v.start_byte()),
            None => self.sig_until(node.start_byte(), assign.end_byte()),
        };
        let doc = self.doc_before(node);
        let is_exported = Self::is_exported_for(&name, in_class);
        let id = self.add_symbol(SymbolSpec {
            kind,
            name: name.clone(),
            qname_base: format!("{prefix}{name}"),
            span: span_of(node),
            signature: sig,
            docstring: doc,
            visibility: Self::visibility_for(&name),
            is_exported,
            is_async: false,
        });
        self.add_contains(container_id, &id);
        if is_exported {
            self.add_exports(&id);
        }
    }

    // ------------------------------------------------------------------
    // Reference scanning
    // ------------------------------------------------------------------

    fn scan_refs(&mut self, node: Node, owner: &str, class_ctx: Option<&str>) {
        if matches!(node.kind(), "import_statement" | "import_from_statement") {
            return;
        }
        let mut next_owner = owner.to_string();
        let mut next_class = class_ctx.map(|s| s.to_string());
        if let Some(id) = self.fn_owners.get(&node.start_byte()) {
            next_owner = id.clone();
        }
        if let Some(cls) = self.class_by_start.get(&node.start_byte()) {
            next_class = Some(cls.clone());
        }

        if node.kind() == "call" {
            if let Some(func) = node.child_by_field_name("function") {
                self.emit_call_ref(func, &next_owner, next_class.as_deref());
            }
        }

        for child in named_children_vec(node) {
            self.scan_refs(child, &next_owner, next_class.as_deref());
        }
        // Comments are unnamed extras; walk them for refs only at no cost — skipped.
    }

    fn emit_call_ref(&mut self, func: Node, owner: &str, class_ctx: Option<&str>) {
        match func.kind() {
            "identifier" => {
                let name = self.text(func).to_string();
                self.push_ref(owner, "calls", &name, func, false, None, class_ctx);
            }
            "attribute" => {
                let Some(attr) = func.child_by_field_name("attribute") else {
                    return;
                };
                let name = self.text(attr).to_string();
                let receiver = func
                    .child_by_field_name("object")
                    .map(|o| self.receiver_text(o));
                self.push_ref(
                    owner,
                    "calls",
                    &name,
                    attr,
                    true,
                    receiver.as_deref(),
                    class_ctx,
                );
            }
            _ => {}
        }
    }

    /// Best-effort receiver name: the innermost object of a chained attribute.
    fn receiver_text(&self, object: Node) -> String {
        let mut cur = object;
        for _ in 0..8 {
            if cur.kind() == "attribute" {
                match cur.child_by_field_name("object") {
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

/// `a.b.c` -> `a/b/c`.
fn dotted_name_to_path(text: &str) -> String {
    let parts: Vec<&str> = text.split('.').filter(|p| !p.is_empty()).collect();
    parts.join("/")
}

/// Strip matching Python quotes (single, double or triple) around a string literal,
/// tolerating a one-character prefix (r/f/b/u).
fn strip_py_quotes(raw: &str) -> &str {
    let t = raw.trim();
    let Some(start) = t.find(['"', '\'']) else {
        return t;
    };
    if start > 1 {
        return t;
    }
    let q = t.as_bytes()[start];
    let lead = t.as_bytes()[start..]
        .iter()
        .take_while(|c| **c == q)
        .count()
        .min(3);
    let trailing = t
        .as_bytes()
        .iter()
        .rev()
        .take_while(|c| **c == q)
        .count()
        .min(lead);
    if trailing == 0 {
        return t;
    }
    let from = start + lead;
    let to = t.len() - trailing;
    if from > to {
        return "";
    }
    &t[from..to]
}
