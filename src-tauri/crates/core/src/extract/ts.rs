//! TypeScript / TSX / JavaScript / JSX extractor built on tree-sitter.

use std::collections::{HashMap, HashSet};

use anyhow::{anyhow, Result};
use tree_sitter::{Node, Parser};

use super::{
    clean_comment, collapse_whitespace, make_node_id, strip_quotes, truncate_chars, ExtractedBinding,
    ExtractedEdge, ExtractedExportAlias, ExtractedNode, ExtractedRef, ExtractionResult,
    MAX_SIGNATURE_LEN,
};

/// Type names that come from the standard library and should not produce
/// `references` edges.
const BUILTIN_TYPES: &[&str] = &[
    "Array",
    "ReadonlyArray",
    "Promise",
    "PromiseLike",
    "Record",
    "Partial",
    "Required",
    "Readonly",
    "Pick",
    "Omit",
    "Exclude",
    "Extract",
    "NonNullable",
    "ReturnType",
    "Parameters",
    "ConstructorParameters",
    "InstanceType",
    "Awaited",
    "Map",
    "Set",
    "WeakMap",
    "WeakSet",
    "Date",
    "RegExp",
    "Error",
    "Function",
    "Object",
    "String",
    "Number",
    "Boolean",
    "Symbol",
    "BigInt",
    "Iterable",
    "Iterator",
    "IterableIterator",
    "AsyncIterable",
    "AsyncIterator",
    "AsyncIterableIterator",
    "Generator",
    "AsyncGenerator",
    "ArrayLike",
    "ThisType",
    "ThisParameterType",
    "OmitThisParameter",
    "Uppercase",
    "Lowercase",
    "Capitalize",
    "Uncapitalize",
    "NoInfer",
    "PropertyKey",
    "TemplateStringsArray",
    "JSX",
];

/// Extract symbols and references from a TS/TSX/JS/JSX source file.
pub fn extract_file(file_path: &str, language: &str, source: &str) -> Result<ExtractionResult> {
    let grammar: tree_sitter::Language = match language {
        "typescript" => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
        "tsx" => tree_sitter_typescript::LANGUAGE_TSX.into(),
        _ => tree_sitter_javascript::LANGUAGE.into(),
    };
    let mut parser = Parser::new();
    parser
        .set_language(&grammar)
        .map_err(|e| anyhow!("failed to load tree-sitter grammar: {e}"))?;
    let tree = parser
        .parse(source, None)
        .ok_or_else(|| anyhow!("tree-sitter produced no syntax tree"))?;

    let mut extractor = TsExtractor::new(file_path, language, source);
    extractor.run(tree.root_node())?;
    Ok(extractor.finish())
}

#[derive(Clone, Copy)]
struct Span {
    start_line: u32,
    end_line: u32,
    start_col: u32,
    end_col: u32,
}

fn span_of(node: Node) -> Span {
    let s = node.start_position();
    let e = node.end_position();
    Span {
        start_line: s.row as u32 + 1,
        end_line: e.row as u32 + 1,
        start_col: s.column as u32 + 1,
        end_col: e.column as u32 + 1,
    }
}

fn pos_of(node: Node) -> (u32, u32) {
    let s = node.start_position();
    (s.row as u32 + 1, s.column as u32 + 1)
}

fn has_token(node: Node, kind: &str) -> bool {
    let mut cursor = node.walk();
    let found = node.children(&mut cursor).any(|c| c.kind() == kind);
    found
}

fn find_child<'n>(node: Node<'n>, kind: &str) -> Option<Node<'n>> {
    let mut cursor = node.walk();
    let found = node.children(&mut cursor).find(|c| c.kind() == kind);
    found
}

fn named_children_vec<'n>(node: Node<'n>) -> Vec<Node<'n>> {
    let mut cursor = node.walk();
    let out: Vec<Node<'n>> = node.named_children(&mut cursor).collect();
    out
}

fn find_type_parameters(node: Node<'_>) -> Option<Node<'_>> {
    if let Some(tp) = node.child_by_field_name("type_parameters") {
        return Some(tp);
    }
    find_child(node, "type_parameters")
}

fn unwrap_expr<'n>(mut node: Node<'n>) -> Node<'n> {
    loop {
        match node.kind() {
            "parenthesized_expression"
            | "non_null_expression"
            | "as_expression"
            | "satisfies_expression"
            | "instantiation_expression" => {
                let next = {
                    let mut cursor = node.walk();
                    let first = node.named_children(&mut cursor).next();
                    first
                };
                match next {
                    Some(n) => node = n,
                    None => return node,
                }
            }
            _ => return node,
        }
    }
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

struct FnOwner {
    node_id: String,
    class_name: Option<String>,
}

struct PendingExport {
    local_name: String,
    exported_name: String,
}

struct TsExtractor<'a> {
    file_path: &'a str,
    source: &'a str,
    file_node_id: String,
    nodes: Vec<ExtractedNode>,
    edges: Vec<ExtractedEdge>,
    refs: Vec<ExtractedRef>,
    ref_dedupe: HashSet<(String, String, String, u32, u32)>,
    bindings: Vec<ExtractedBinding>,
    export_aliases: Vec<ExtractedExportAlias>,
    pending_exports: Vec<PendingExport>,
    used_qnames: HashMap<(String, String), usize>,
    by_qname: HashMap<String, usize>,
    fn_owners: HashMap<usize, FnOwner>,
    ref_owners: HashMap<usize, String>,
    class_by_start: HashMap<usize, String>,
    type_scopes: Vec<Vec<String>>,
}

impl<'a> TsExtractor<'a> {
    fn new(file_path: &'a str, _language: &'a str, source: &'a str) -> Self {
        Self {
            file_path,
            source,
            file_node_id: make_node_id(file_path, file_path, "file"),
            nodes: Vec::new(),
            edges: Vec::new(),
            refs: Vec::new(),
            ref_dedupe: HashSet::new(),
            bindings: Vec::new(),
            export_aliases: Vec::new(),
            pending_exports: Vec::new(),
            used_qnames: HashMap::new(),
            by_qname: HashMap::new(),
            fn_owners: HashMap::new(),
            ref_owners: HashMap::new(),
            class_by_start: HashMap::new(),
            type_scopes: Vec::new(),
        }
    }

    fn finish(self) -> ExtractionResult {
        ExtractionResult {
            nodes: self.nodes,
            edges: self.edges,
            refs: self.refs,
            bindings: self.bindings,
            export_aliases: self.export_aliases,
        }
    }

    // ------------------------------------------------------------------
    // Text / source helpers
    // ------------------------------------------------------------------

    fn text(&self, node: Node) -> &'a str {
        self.source.get(node.byte_range()).unwrap_or("")
    }

    fn slice(&self, start: usize, end: usize) -> &'a str {
        if end <= start {
            return "";
        }
        self.source.get(start..end).unwrap_or("")
    }

    /// Collapse whitespace and trim trailing punctuation from a signature slice.
    fn sig_until(&self, start_byte: usize, end_byte: usize) -> Option<String> {
        let raw = self.slice(start_byte, end_byte);
        let collapsed = collapse_whitespace(raw);
        let trimmed = collapsed
            .trim()
            .trim_end_matches(|c| c == '{' || c == ';' || c == ',' || c == '=')
            .trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(truncate_chars(trimmed, MAX_SIGNATURE_LEN))
        }
    }

    fn sig_full(&self, node: Node) -> Option<String> {
        self.sig_until(node.start_byte(), node.end_byte())
    }

    fn is_trailing_comment(&self, comment: Node) -> bool {
        let start = comment.start_byte();
        let line_start = self.source[..start].rfind('\n').map(|i| i + 1).unwrap_or(0);
        !self.slice(line_start, start).trim().is_empty()
    }

    /// Leading JSDoc / comment directly above a declaration.
    fn leading_doc(&self, node: Node) -> Option<String> {
        // `export <declaration>`: the comment sits above the export statement.
        if node.prev_named_sibling().is_none() {
            if let Some(parent) = node.parent() {
                if parent.kind() == "export_statement"
                    && parent.child_by_field_name("declaration") == Some(node)
                {
                    return self.doc_before(parent);
                }
            }
        }
        self.doc_before(node)
    }

    fn doc_before(&self, node: Node) -> Option<String> {
        let mut comments: Vec<Node> = Vec::new();
        let mut next_start_row = node.start_position().row;
        let mut cursor = node.prev_named_sibling();
        while let Some(prev) = cursor {
            if prev.kind() != "comment" {
                break;
            }
            if prev.end_position().row + 1 < next_start_row {
                break;
            }
            if self.is_trailing_comment(prev) {
                break;
            }
            comments.push(prev);
            next_start_row = prev.start_position().row;
            cursor = prev.prev_named_sibling();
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
        clean_comment(&raw)
    }

    fn visibility(&self, node: Node) -> Option<String> {
        find_child(node, "accessibility_modifier").map(|n| self.text(n).to_string())
    }

    fn member_name(&self, name_node: Node) -> Option<String> {
        let raw = self.text(name_node);
        if raw.is_empty() {
            return None;
        }
        match name_node.kind() {
            "string" => Some(strip_quotes(raw)),
            "computed_property_name" => Some(collapse_whitespace(raw)),
            _ => Some(raw.to_string()),
        }
    }

    /// Best-effort simple name of an expression or type node.
    fn expr_name(&self, node: Node) -> Option<String> {
        match node.kind() {
            "identifier" | "type_identifier" | "property_identifier" => {
                let t = self.text(node);
                if t.is_empty() {
                    None
                } else {
                    Some(t.to_string())
                }
            }
            "nested_identifier" | "nested_type_identifier" => {
                let t = self.text(node);
                t.rsplit('.').next().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
            }
            "member_expression" => self
                .expr_name(node.child_by_field_name("property")?)
                .or_else(|| None),
            "generic_type" => self.expr_name(node.child_by_field_name("name")?),
            "parenthesized_expression" | "parenthesized_type" => {
                let mut c = node.walk();
                let first = node.named_children(&mut c).next()?;
                self.expr_name(first)
            }
            _ => None,
        }
    }

    // ------------------------------------------------------------------
    // Graph building primitives
    // ------------------------------------------------------------------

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
        let idx = self.nodes.len();
        self.nodes.push(ExtractedNode {
            id: id.clone(),
            kind: spec.kind.to_string(),
            name: spec.name,
            qualified_name: qname.clone(),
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
        self.by_qname.entry(qname).or_insert(idx);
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
    fn push_ref_at(
        &mut self,
        from: &str,
        kind: &str,
        name: &str,
        line: u32,
        col: u32,
        is_member: bool,
        receiver: Option<&str>,
        enclosing_class: Option<&str>,
    ) {
        if name.is_empty() {
            return;
        }
        let key = (from.to_string(), kind.to_string(), name.to_string(), line, col);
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
        let (line, col) = pos_of(at);
        self.push_ref_at(from, kind, name, line, col, is_member, receiver, enclosing_class);
    }

    // ------------------------------------------------------------------
    // Top-level driver
    // ------------------------------------------------------------------

    fn run(&mut self, root: Node) -> Result<()> {
        let file_name = self.file_path.rsplit('/').next().unwrap_or(self.file_path);
        let file_id = self.add_symbol(SymbolSpec {
            kind: "file",
            name: file_name.to_string(),
            qname_base: self.file_path.to_string(),
            span: span_of(root),
            signature: None,
            docstring: None,
            visibility: None,
            is_exported: false,
            is_async: false,
        });
        debug_assert_eq!(file_id, self.file_node_id);

        let statements: Vec<Node> = {
            let mut cursor = root.walk();
            root.named_children(&mut cursor).collect()
        };
        let file_id = self.file_node_id.clone();
        self.process_statements(&statements, "", &file_id);
        self.resolve_pending_exports();

        let file_id = self.file_node_id.clone();
        self.scan_refs(root, &file_id, None);
        Ok(())
    }

    fn process_statements(&mut self, statements: &[Node], prefix: &str, container_id: &str) {
        for stmt in statements {
            self.process_statement(*stmt, prefix, container_id, false, None);
        }
    }

    /// Process a declaration statement.
    ///
    /// `exported` marks declarations wrapped by `export` / `export default`;
    /// `name_override` is used for anonymous default-exported functions/classes.
    fn process_statement(
        &mut self,
        node: Node,
        prefix: &str,
        container_id: &str,
        exported: bool,
        name_override: Option<&str>,
    ) {
        match node.kind() {
            "import_statement" => self.handle_import(node),
            "export_statement" => self.handle_export(node, prefix, container_id),
            "function_declaration" | "generator_function_declaration" => {
                self.handle_function_decl(node, prefix, container_id, exported, name_override)
            }
            "class_declaration" | "abstract_class_declaration" => {
                let name = match name_override {
                    Some(n) => n.to_string(),
                    None => match node.child_by_field_name("name") {
                        Some(n) => self.text(n).to_string(),
                        None => return,
                    },
                };
                let doc = self.leading_doc(node);
                let start = node.start_byte();
                self.handle_class(node, &name, prefix, container_id, exported, start, doc);
            }
            "interface_declaration" => self.handle_interface(node, prefix, container_id, exported),
            "type_alias_declaration" => self.handle_type_alias(node, prefix, container_id, exported),
            "enum_declaration" => self.handle_enum(node, prefix, container_id, exported),
            "lexical_declaration" | "variable_declaration" => {
                self.handle_variables(node, prefix, container_id, exported)
            }
            "internal_module" => self.handle_namespace(node, prefix, container_id, exported),
            "ambient_declaration" | "module" => {}
            _ => {}
        }
    }

    // ------------------------------------------------------------------
    // Imports / exports
    // ------------------------------------------------------------------

    fn handle_import(&mut self, node: Node) {
        let spec_node = node
            .child_by_field_name("source")
            .or_else(|| find_child(node, "import_require_clause").and_then(|c| c.child_by_field_name("source")))
            .or_else(|| find_descendant_of_kind(node, "string"));
        let Some(spec_node) = spec_node else {
            return;
        };
        let specifier = strip_quotes(self.text(spec_node));
        if specifier.is_empty() {
            return;
        }
        let file_id = self.file_node_id.clone();
        self.push_ref(&file_id, "imports", &specifier, spec_node, false, None, None);

        if let Some(clause) = find_child(node, "import_clause") {
            let mut cursor = clause.walk();
            let children: Vec<Node> = clause.named_children(&mut cursor).collect();
            for child in children {
                match child.kind() {
                    "identifier" => {
                        // Default import: `import Foo from ...`
                        self.bindings.push(ExtractedBinding {
                            module_specifier: specifier.clone(),
                            local_name: self.text(child).to_string(),
                            imported_name: "default".to_string(),
                            kind: "default".to_string(),
                        });
                    }
                    "named_imports" => {
                        let mut c2 = child.walk();
                        let specs: Vec<Node> = child
                            .named_children(&mut c2)
                            .filter(|n| n.kind() == "import_specifier")
                            .collect();
                        for s in specs {
                            let Some(name_node) = s.child_by_field_name("name") else {
                                continue;
                            };
                            let imported = strip_quotes(self.text(name_node));
                            let local = s
                                .child_by_field_name("alias")
                                .map(|a| self.text(a).to_string())
                                .unwrap_or_else(|| imported.clone());
                            self.bindings.push(ExtractedBinding {
                                module_specifier: specifier.clone(),
                                local_name: local,
                                imported_name: imported,
                                kind: "named".to_string(),
                            });
                        }
                    }
                    "namespace_import" => {
                        let local = named_children_vec(child)
                            .into_iter()
                            .find(|n| n.kind() == "identifier")
                            .map(|n| self.text(n).to_string());
                        if let Some(local) = local {
                            self.bindings.push(ExtractedBinding {
                                module_specifier: specifier.clone(),
                                local_name: local,
                                imported_name: "*".to_string(),
                                kind: "namespace".to_string(),
                            });
                        }
                    }
                    _ => {}
                }
            }
        } else if let Some(require_clause) = find_child(node, "import_require_clause") {
            // TS `import x = require("./y")`
            let local = find_child(require_clause, "identifier").map(|n| self.text(n).to_string());
            if let Some(local) = local {
                self.bindings.push(ExtractedBinding {
                    module_specifier: specifier.clone(),
                    local_name: local,
                    imported_name: "*".to_string(),
                    kind: "namespace".to_string(),
                });
            }
        }
    }

    fn handle_export(&mut self, node: Node, prefix: &str, container_id: &str) {
        let is_default = has_token(node, "default");
        if let Some(decl) = node.child_by_field_name("declaration") {
            let decl_kind = decl.kind();
            let is_anonymous_capable = matches!(
                decl_kind,
                "function_declaration"
                    | "generator_function_declaration"
                    | "class_declaration"
                    | "abstract_class_declaration"
            );
            let decl_name: Option<String> = if is_anonymous_capable {
                decl.child_by_field_name("name").map(|n| self.text(n).to_string())
            } else {
                None
            };
            let override_name = if is_default && is_anonymous_capable && decl_name.is_none() {
                Some("default")
            } else {
                None
            };
            self.process_statement(decl, prefix, container_id, true, override_name);
            if is_default && is_anonymous_capable {
                let local = match &decl_name {
                    Some(n) => format!("{prefix}{n}"),
                    None => format!("{prefix}default"),
                };
                self.record_default_export(&local);
            }
            return;
        }

        // Anonymous default exports are parsed as `value: class | function_expression | arrow_function`.
        if is_default {
            if let Some(value) = node.child_by_field_name("value") {
                match value.kind() {
                    "class" => {
                        let doc = self.leading_doc(node);
                        self.handle_class(value, "default", prefix, container_id, true, value.start_byte(), doc);
                        self.record_default_export(&format!("{prefix}default"));
                        return;
                    }
                    "function_expression" | "generator_function" | "arrow_function" => {
                        let body = value.child_by_field_name("body");
                        let sig = match body {
                            Some(b) => self.sig_until(value.start_byte(), b.start_byte()),
                            None => self.sig_full(value),
                        };
                        let doc = self.leading_doc(node);
                        let is_async = has_token(value, "async");
                        let qname = format!("{prefix}default");
                        let id = self.add_symbol(SymbolSpec {
                            kind: "function",
                            name: "default".to_string(),
                            qname_base: qname.clone(),
                            span: span_of(value),
                            signature: sig,
                            docstring: doc,
                            visibility: None,
                            is_exported: true,
                            is_async,
                        });
                        self.add_contains(container_id, &id);
                        self.add_exports(&id);
                        if body.is_some() {
                            self.fn_owners.insert(
                                value.start_byte(),
                                FnOwner {
                                    node_id: id,
                                    class_name: None,
                                },
                            );
                        }
                        self.record_default_export(&qname);
                        return;
                    }
                    _ => {}
                }
            }
        }

        if let Some(source_node) = node.child_by_field_name("source") {
            // Re-exports: `export { a as b } from './m'`, `export * from './m'`, `export * as ns from './m'`
            let specifier = strip_quotes(self.text(source_node));
            if !specifier.is_empty() {
                let file_id = self.file_node_id.clone();
                self.push_ref(&file_id, "imports", &specifier, source_node, false, None, None);
            }
            if let Some(clause) = find_child(node, "export_clause") {
                let mut cursor = clause.walk();
                let specs: Vec<Node> = clause
                    .named_children(&mut cursor)
                    .filter(|n| n.kind() == "export_specifier")
                    .collect();
                for s in specs {
                    let Some(name_node) = s.child_by_field_name("name") else {
                        continue;
                    };
                    let imported = self.text(name_node).trim_matches('"').trim_matches('\'').to_string();
                    let exported = s
                        .child_by_field_name("alias")
                        .map(|a| self.text(a).trim_matches('"').trim_matches('\'').to_string())
                        .unwrap_or_else(|| imported.clone());
                    if !specifier.is_empty() {
                        self.bindings.push(ExtractedBinding {
                            module_specifier: specifier.clone(),
                            local_name: exported,
                            imported_name: imported,
                            kind: "reexport".to_string(),
                        });
                    }
                }
            } else if find_child(node, "namespace_export").is_none() && !specifier.is_empty() {
                // `export * from './m'`
                self.bindings.push(ExtractedBinding {
                    module_specifier: specifier.clone(),
                    local_name: "*".to_string(),
                    imported_name: "*".to_string(),
                    kind: "reexport_all".to_string(),
                });
            }
            return;
        }

        if let Some(clause) = find_child(node, "export_clause") {
            // `export { a, b as c };`
            let mut cursor = clause.walk();
            let specs: Vec<Node> = clause
                .named_children(&mut cursor)
                .filter(|n| n.kind() == "export_specifier")
                .collect();
            for s in specs {
                let Some(name_node) = s.child_by_field_name("name") else {
                    continue;
                };
                let local = self.text(name_node).trim_matches('"').trim_matches('\'').to_string();
                let exported = s
                    .child_by_field_name("alias")
                    .map(|a| self.text(a).trim_matches('"').trim_matches('\'').to_string())
                    .unwrap_or_else(|| local.clone());
                self.pending_exports.push(PendingExport {
                    local_name: format!("{prefix}{local}"),
                    exported_name: exported,
                });
            }
            return;
        }

        if is_default {
            // `export default foo;` (identifier expression) - only when not `export { x as default }`.
            if let Some(value) = node.child_by_field_name("value") {
                if value.kind() == "identifier" {
                    let local = format!("{prefix}{}", self.text(value));
                    self.record_default_export(&local);
                }
            }
        }
    }

    fn record_default_export(&mut self, local_name: &str) {
        self.pending_exports.push(PendingExport {
            local_name: local_name.to_string(),
            exported_name: "default".to_string(),
        });
    }

    fn resolve_pending_exports(&mut self) {
        let pending = std::mem::take(&mut self.pending_exports);
        for p in pending {
            if let Some(&idx) = self.by_qname.get(&p.local_name) {
                if !self.nodes[idx].is_exported {
                    self.nodes[idx].is_exported = true;
                    let id = self.nodes[idx].id.clone();
                    self.add_exports(&id);
                }
            }
            self.export_aliases.push(ExtractedExportAlias {
                exported_name: p.exported_name,
                local_name: p.local_name,
            });
        }
    }

    // ------------------------------------------------------------------
    // Declarations
    // ------------------------------------------------------------------

    fn handle_function_decl(
        &mut self,
        node: Node,
        prefix: &str,
        container_id: &str,
        exported: bool,
        name_override: Option<&str>,
    ) {
        let name = match name_override {
            Some(n) => n.to_string(),
            None => match node.child_by_field_name("name") {
                Some(n) => self.text(n).to_string(),
                None => return,
            },
        };
        let body = node.child_by_field_name("body");
        let sig = match body {
            Some(b) => self.sig_until(node.start_byte(), b.start_byte()),
            None => self.sig_full(node),
        };
        let doc = self.leading_doc(node);
        let is_async = has_token(node, "async");
        let id = self.add_symbol(SymbolSpec {
            kind: "function",
            name: name.clone(),
            qname_base: format!("{prefix}{name}"),
            span: span_of(node),
            signature: sig,
            docstring: doc,
            visibility: None,
            is_exported: exported,
            is_async,
        });
        self.add_contains(container_id, &id);
        if exported {
            self.add_exports(&id);
        }
        if body.is_some() {
            self.fn_owners.insert(
                node.start_byte(),
                FnOwner {
                    node_id: id,
                    class_name: None,
                },
            );
        } else {
            self.ref_owners.insert(node.start_byte(), id);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_class(
        &mut self,
        class_node: Node,
        name: &str,
        prefix: &str,
        container_id: &str,
        exported: bool,
        sig_start_byte: usize,
        doc: Option<String>,
    ) {
        let qname = format!("{prefix}{name}");
        let body = class_node.child_by_field_name("body");
        let sig = self.sig_until(
            sig_start_byte,
            body.map(|b| b.start_byte()).unwrap_or(class_node.end_byte()),
        );
        let class_id = self.add_symbol(SymbolSpec {
            kind: "class",
            name: name.to_string(),
            qname_base: qname.clone(),
            span: span_of(class_node),
            signature: sig,
            docstring: doc,
            visibility: None,
            is_exported: exported,
            is_async: false,
        });
        self.add_contains(container_id, &class_id);
        if exported {
            self.add_exports(&class_id);
        }
        // Class context is tracked by qualified name so nested namespace classes resolve too.
        self.class_by_start.insert(class_node.start_byte(), qname.clone());
        self.handle_class_heritage(class_node, &class_id, Some(name));

        if let Some(body) = body {
            let members: Vec<Node> = {
                let mut cursor = body.walk();
                body.named_children(&mut cursor).collect()
            };
            for member in members {
                match member.kind() {
                    "method_definition" => self.handle_method(member, &qname, &qname, &class_id),
                    "public_field_definition" | "field_definition" => {
                        self.handle_field(member, &qname, &qname, &class_id)
                    }
                    "abstract_method_signature" => self.handle_abstract_method(member, &qname, &class_id),
                    "class_static_block" => {
                        self.fn_owners.insert(
                            member.start_byte(),
                            FnOwner {
                                node_id: class_id.clone(),
                                class_name: Some(qname.clone()),
                            },
                        );
                    }
                    _ => {}
                }
            }
        }
    }

    fn handle_class_heritage(&mut self, class_node: Node, class_id: &str, class_ctx: Option<&str>) {
        if let Some(heritage) = find_child(class_node, "class_heritage") {
            let children: Vec<Node> = {
                let mut cursor = heritage.walk();
                heritage.named_children(&mut cursor).collect()
            };
            for child in children {
                match child.kind() {
                    "extends_clause" => {
                        let target = child
                            .child_by_field_name("value")
                            .or_else(|| named_children_vec(child).into_iter().next());
                        if let Some(target) = target {
                            // Unwrap generic/type wrappers when present.
                            if let Some(name) = self.expr_name(target) {
                                self.push_ref(class_id, "extends", &name, target, false, None, class_ctx);
                            }
                        }
                    }
                    "implements_clause" => {
                        let types = named_children_vec(child);
                        for t in types {
                            if let Some(name) = self.expr_name(t) {
                                self.push_ref(class_id, "implements", &name, t, false, None, class_ctx);
                            }
                        }
                    }
                    _ => {
                        // JavaScript grammar: `class_heritage -> extends <expression>`
                        if let Some(name) = self.expr_name(child) {
                            self.push_ref(class_id, "extends", &name, child, false, None, class_ctx);
                        }
                    }
                }
            }
            return;
        }
        // Fallback for grammars without the class_heritage wrapper.
        let mut cursor = class_node.walk();
        let mut after_extends = false;
        for child in class_node.children(&mut cursor) {
            if child.kind() == "extends" {
                after_extends = true;
                continue;
            }
            if after_extends && child.is_named() {
                if let Some(name) = self.expr_name(child) {
                    self.push_ref(class_id, "extends", &name, child, false, None, class_ctx);
                }
                after_extends = false;
            }
        }
    }

    fn handle_method(&mut self, member: Node, class_name: &str, class_qname: &str, class_id: &str) {
        let Some(name_node) = member.child_by_field_name("name") else {
            return;
        };
        let Some(name) = self.member_name(name_node) else {
            return;
        };
        let body = member.child_by_field_name("body");
        let sig = match body {
            Some(b) => self.sig_until(member.start_byte(), b.start_byte()),
            None => self.sig_full(member),
        };
        let doc = self.leading_doc(member);
        let vis = self.visibility(member);
        let is_async = has_token(member, "async");
        let id = self.add_symbol(SymbolSpec {
            kind: "method",
            name: name.clone(),
            qname_base: format!("{class_qname}.{name}"),
            span: span_of(member),
            signature: sig,
            docstring: doc,
            visibility: vis,
            is_exported: false,
            is_async,
        });
        self.add_contains(class_id, &id);
        if body.is_some() {
            self.fn_owners.insert(
                member.start_byte(),
                FnOwner {
                    node_id: id,
                    class_name: Some(class_name.to_string()),
                },
            );
        } else {
            self.ref_owners.insert(member.start_byte(), id);
        }
    }

    fn handle_abstract_method(&mut self, member: Node, class_qname: &str, class_id: &str) {
        let Some(name_node) = member.child_by_field_name("name") else {
            return;
        };
        let Some(name) = self.member_name(name_node) else {
            return;
        };
        let sig = self.sig_full(member);
        let doc = self.leading_doc(member);
        let vis = self.visibility(member);
        let id = self.add_symbol(SymbolSpec {
            kind: "method",
            name: name.clone(),
            qname_base: format!("{class_qname}.{name}"),
            span: span_of(member),
            signature: sig,
            docstring: doc,
            visibility: vis,
            is_exported: false,
            is_async: false,
        });
        self.add_contains(class_id, &id);
        self.ref_owners.insert(member.start_byte(), id);
    }

    fn sig_for_field(&self, member: Node, value: Option<Node>) -> Option<String> {
        if let Some(v) = value {
            if matches!(v.kind(), "arrow_function" | "function_expression") {
                let body = v.child_by_field_name("body");
                return self.sig_until(
                    member.start_byte(),
                    body.map(|b| b.start_byte()).unwrap_or(v.end_byte()),
                );
            }
            let raw = collapse_whitespace(self.text(member));
            let raw = raw.trim().trim_end_matches(';').trim();
            if raw.chars().count() <= 80 {
                return Some(truncate_chars(raw, MAX_SIGNATURE_LEN));
            }
            return self.sig_until(member.start_byte(), v.start_byte());
        }
        self.sig_full(member)
    }

    fn handle_field(&mut self, member: Node, class_name: &str, class_qname: &str, class_id: &str) {
        let name_node = member
            .child_by_field_name("name")
            .or_else(|| member.child_by_field_name("property"));
        let Some(name_node) = name_node else {
            return;
        };
        let Some(name) = self.member_name(name_node) else {
            return;
        };
        let value = member.child_by_field_name("value");
        let sig = self.sig_for_field(member, value);
        let doc = self.leading_doc(member);
        let vis = self.visibility(member);
        let id = self.add_symbol(SymbolSpec {
            kind: "property",
            name: name.clone(),
            qname_base: format!("{class_qname}.{name}"),
            span: span_of(member),
            signature: sig,
            docstring: doc,
            visibility: vis,
            is_exported: false,
            is_async: false,
        });
        self.add_contains(class_id, &id);
        self.ref_owners.insert(member.start_byte(), id.clone());
        if let Some(v) = value {
            if matches!(v.kind(), "arrow_function" | "function_expression") {
                self.fn_owners.insert(
                    v.start_byte(),
                    FnOwner {
                        node_id: id,
                        class_name: Some(class_name.to_string()),
                    },
                );
            }
        }
    }

    fn handle_interface(&mut self, node: Node, prefix: &str, container_id: &str, exported: bool) {
        let Some(name_node) = node.child_by_field_name("name") else {
            return;
        };
        let name = self.text(name_node).to_string();
        let qname = format!("{prefix}{name}");
        let body = node.child_by_field_name("body");
        let sig = match body {
            Some(b) => self.sig_until(node.start_byte(), b.start_byte()),
            None => self.sig_full(node),
        };
        let doc = self.leading_doc(node);
        let iface_id = self.add_symbol(SymbolSpec {
            kind: "interface",
            name: name.clone(),
            qname_base: qname.clone(),
            span: span_of(node),
            signature: sig,
            docstring: doc,
            visibility: None,
            is_exported: exported,
            is_async: false,
        });
        self.add_contains(container_id, &iface_id);
        if exported {
            self.add_exports(&iface_id);
        }
        self.ref_owners.insert(node.start_byte(), iface_id.clone());

        // `interface X extends A, B`
        for clause in named_children_vec(node)
            .into_iter()
            .filter(|n| n.kind() == "extends_type_clause")
        {
            let types = named_children_vec(clause);
            for t in types {
                if let Some(tname) = self.expr_name(t) {
                    self.push_ref(&iface_id, "extends", &tname, t, false, None, None);
                }
            }
        }

        if let Some(body) = body {
            let members: Vec<Node> = {
                let mut c = body.walk();
                body.named_children(&mut c).collect()
            };
            for member in members {
                match member.kind() {
                    "property_signature" | "method_signature" => {
                        let Some(mname_node) = member.child_by_field_name("name") else {
                            continue;
                        };
                        let Some(mname) = self.member_name(mname_node) else {
                            continue;
                        };
                        let kind = if member.kind() == "property_signature" {
                            "property"
                        } else {
                            "method"
                        };
                        let msig = self.sig_full(member);
                        let mdoc = self.leading_doc(member);
                        let mid = self.add_symbol(SymbolSpec {
                            kind,
                            name: mname.clone(),
                            qname_base: format!("{qname}.{mname}"),
                            span: span_of(member),
                            signature: msig,
                            docstring: mdoc,
                            visibility: self.visibility(member),
                            is_exported: false,
                            is_async: false,
                        });
                        self.add_contains(&iface_id, &mid);
                        self.ref_owners.insert(member.start_byte(), mid);
                    }
                    _ => {}
                }
            }
        }
    }

    fn handle_type_alias(&mut self, node: Node, prefix: &str, container_id: &str, exported: bool) {
        let Some(name_node) = node.child_by_field_name("name") else {
            return;
        };
        let name = self.text(name_node).to_string();
        let sig = self.sig_full(node);
        let doc = self.leading_doc(node);
        let id = self.add_symbol(SymbolSpec {
            kind: "type_alias",
            name: name.clone(),
            qname_base: format!("{prefix}{name}"),
            span: span_of(node),
            signature: sig,
            docstring: doc,
            visibility: None,
            is_exported: exported,
            is_async: false,
        });
        self.add_contains(container_id, &id);
        if exported {
            self.add_exports(&id);
        }
        self.ref_owners.insert(node.start_byte(), id);
    }

    fn handle_enum(&mut self, node: Node, prefix: &str, container_id: &str, exported: bool) {
        let Some(name_node) = node.child_by_field_name("name") else {
            return;
        };
        let name = self.text(name_node).to_string();
        let body = node.child_by_field_name("body");
        let sig = match body {
            Some(b) => self.sig_until(node.start_byte(), b.start_byte()),
            None => self.sig_full(node),
        };
        let doc = self.leading_doc(node);
        let id = self.add_symbol(SymbolSpec {
            kind: "enum",
            name: name.clone(),
            qname_base: format!("{prefix}{name}"),
            span: span_of(node),
            signature: sig,
            docstring: doc,
            visibility: None,
            is_exported: exported,
            is_async: false,
        });
        self.add_contains(container_id, &id);
        if exported {
            self.add_exports(&id);
        }
        self.ref_owners.insert(node.start_byte(), id);
    }

    fn handle_namespace(&mut self, node: Node, prefix: &str, container_id: &str, exported: bool) {
        let Some(name_node) = node.child_by_field_name("name") else {
            return;
        };
        let name = collapse_whitespace(self.text(name_node)).replace(' ', "");
        if name.is_empty() {
            return;
        }
        let body = node.child_by_field_name("body");
        let sig = match body {
            Some(b) => self.sig_until(node.start_byte(), b.start_byte()),
            None => self.sig_full(node),
        };
        let doc = self.leading_doc(node);
        let ns_id = self.add_symbol(SymbolSpec {
            kind: "namespace",
            name: name.clone(),
            qname_base: format!("{prefix}{name}"),
            span: span_of(node),
            signature: sig,
            docstring: doc,
            visibility: None,
            is_exported: exported,
            is_async: false,
        });
        self.add_contains(container_id, &ns_id);
        if exported {
            self.add_exports(&ns_id);
        }
        if let Some(body) = body {
            let statements: Vec<Node> = {
                let mut c = body.walk();
                body.named_children(&mut c).collect()
            };
            self.process_statements(&statements, &format!("{prefix}{name}."), &ns_id);
        }
    }

    fn handle_variables(&mut self, node: Node, prefix: &str, container_id: &str, exported: bool) {
        let is_const = {
            let mut cursor = node.walk();
            let found = node
                .children(&mut cursor)
                .any(|c| !c.is_named() && c.kind() == "const");
            found
        };
        let doc = self.leading_doc(node);
        let declarators: Vec<Node> = named_children_vec(node)
            .into_iter()
            .filter(|n| n.kind() == "variable_declarator")
            .collect();
        for decl in declarators {
            let Some(name_node) = decl.child_by_field_name("name") else {
                continue;
            };
            let value = decl.child_by_field_name("value");

            // CommonJS `require("./mod")` bindings.
            if let Some(spec) = value.and_then(|v| self.require_specifier(v)) {
                if name_node.kind() == "identifier" {
                    self.bindings.push(ExtractedBinding {
                        module_specifier: spec,
                        local_name: self.text(name_node).to_string(),
                        imported_name: "*".to_string(),
                        kind: "namespace".to_string(),
                    });
                } else {
                    for (local, imported) in self.pattern_bindings(name_node) {
                        self.bindings.push(ExtractedBinding {
                            module_specifier: spec.clone(),
                            local_name: local,
                            imported_name: imported,
                            kind: "named".to_string(),
                        });
                    }
                }
            }

            if name_node.kind() == "identifier" {
                let name = self.text(name_node).to_string();
                let qname = format!("{prefix}{name}");
                if let Some(v) = value {
                    match v.kind() {
                        "arrow_function" | "function_expression" => {
                            let body = v.child_by_field_name("body");
                            let sig = self.sig_until(
                                node.start_byte(),
                                body.map(|b| b.start_byte()).unwrap_or(v.end_byte()),
                            );
                            let is_async = has_token(v, "async");
                            let id = self.add_symbol(SymbolSpec {
                                kind: "function",
                                name: name.clone(),
                                qname_base: qname,
                                span: span_of(v),
                                signature: sig,
                                docstring: doc.clone(),
                                visibility: None,
                                is_exported: exported,
                                is_async,
                            });
                            self.add_contains(container_id, &id);
                            if exported {
                                self.add_exports(&id);
                            }
                            self.fn_owners.insert(
                                v.start_byte(),
                                FnOwner {
                                    node_id: id,
                                    class_name: None,
                                },
                            );
                            continue;
                        }
                        "class" => {
                            self.handle_class(v, &name, prefix, container_id, exported, node.start_byte(), doc.clone());
                            continue;
                        }
                        _ => {}
                    }
                }
                let kind = if is_const { "constant" } else { "variable" };
                let sig = self.sig_for_value_decl(node, decl, value);
                let id = self.add_symbol(SymbolSpec {
                    kind,
                    name,
                    qname_base: qname,
                    span: span_of(decl),
                    signature: sig,
                    docstring: doc.clone(),
                    visibility: None,
                    is_exported: exported,
                    is_async: false,
                });
                self.add_contains(container_id, &id);
                if exported {
                    self.add_exports(&id);
                }
            } else {
                // Destructured `require("./mod")` only creates import bindings;
                // the bound names are aliases for imported symbols, not new symbols.
                if value.and_then(|v| self.require_specifier(v)).is_some() {
                    continue;
                }
                // Destructuring declaration: emit one symbol per bound name.
                let kind = if is_const { "constant" } else { "variable" };
                let sig = self.sig_for_value_decl(node, decl, value);
                for (name, _) in self.pattern_bindings(name_node) {
                    let id = self.add_symbol(SymbolSpec {
                        kind,
                        name: name.clone(),
                        qname_base: format!("{prefix}{name}"),
                        span: span_of(decl),
                        signature: sig.clone(),
                        docstring: doc.clone(),
                        visibility: None,
                        is_exported: exported,
                        is_async: false,
                    });
                    self.add_contains(container_id, &id);
                    if exported {
                        self.add_exports(&id);
                    }
                }
            }
        }
    }

    fn sig_for_value_decl(&self, decl_node: Node, declarator: Node, value: Option<Node>) -> Option<String> {
        let full = collapse_whitespace(self.slice(decl_node.start_byte(), declarator.end_byte()));
        let full = full.trim().trim_end_matches(';').trim();
        if full.chars().count() <= 80 || value.is_none() {
            return Some(truncate_chars(full, MAX_SIGNATURE_LEN));
        }
        let v = value?;
        self.sig_until(decl_node.start_byte(), v.start_byte())
    }

    /// If `value` is a `require("spec")` call, return the module specifier.
    fn require_specifier(&self, value: Node) -> Option<String> {
        let value = unwrap_expr(value);
        if value.kind() != "call_expression" {
            return None;
        }
        let func = value.child_by_field_name("function")?;
        if func.kind() != "identifier" || self.text(func) != "require" {
            return None;
        }
        let args = value.child_by_field_name("arguments")?;
        let first = first_string_arg(Some(args))?;
        let spec = strip_quotes(self.text(first));
        if spec.is_empty() {
            None
        } else {
            Some(spec)
        }
    }

    /// Collect `(local_name, imported_name)` pairs from a destructuring pattern.
    fn pattern_bindings(&self, pattern: Node) -> Vec<(String, String)> {
        let mut out = Vec::new();
        let mut stack: Vec<(Node, Option<String>)> = vec![(pattern, None)];
        while let Some((node, hint)) = stack.pop() {
            match node.kind() {
                "identifier" | "shorthand_property_identifier_pattern" => {
                    let name = self.text(node).to_string();
                    if !name.is_empty() {
                        let imported = hint.clone().unwrap_or_else(|| name.clone());
                        out.push((name, imported));
                    }
                }
                "pair_pattern" => {
                    let key = node
                        .child_by_field_name("key")
                        .map(|k| strip_quotes(self.text(k)));
                    if let Some(value) = node.child_by_field_name("value") {
                        stack.push((value, key));
                    }
                }
                "assignment_pattern" => {
                    if let Some(left) = node.child_by_field_name("left") {
                        stack.push((left, hint));
                    } else {
                        let first = {
                            let mut c = node.walk();
                            let f = node.named_children(&mut c).next();
                            f
                        };
                        if let Some(first) = first {
                            stack.push((first, hint));
                        }
                    }
                }
                "object_assignment_pattern" => {
                    let left = node.child_by_field_name("left").or_else(|| {
                        let mut c = node.walk();
                        let f = node.named_children(&mut c).next();
                        f
                    });
                    if let Some(left) = left {
                        stack.push((left, hint));
                    }
                }
                "rest_pattern" | "object_pattern" | "array_pattern" => {
                    let children = named_children_vec(node);
                    for child in children.into_iter().rev() {
                        let child_hint = if node.kind() == "rest_pattern" { None } else { hint.clone() };
                        stack.push((child, child_hint));
                    }
                }
                _ => {}
            }
        }
        // Reverse because of the stack-based (LIFO) traversal.
        out.reverse();
        out
    }

    // ------------------------------------------------------------------
    // Reference scanning
    // ------------------------------------------------------------------

    fn push_type_params(&mut self, node: Node) -> bool {
        let Some(tp) = find_type_parameters(node) else {
            return false;
        };
        let mut names: Vec<String> = Vec::new();
        let params: Vec<Node> = named_children_vec(tp)
            .into_iter()
            .filter(|n| n.kind() == "type_parameter")
            .collect();
        for p in params {
            if let Some(n) = p.child_by_field_name("name") {
                let t = self.text(n);
                if !t.is_empty() {
                    names.push(t.to_string());
                }
            }
        }
        if names.is_empty() {
            return false;
        }
        self.type_scopes.push(names);
        true
    }

    fn in_type_params(&self, name: &str) -> bool {
        self.type_scopes.iter().any(|scope| scope.iter().any(|n| n == name))
    }

    fn skip_type_ref(&self, node: Node) -> bool {
        let Some(parent) = node.parent() else {
            return false;
        };
        match parent.kind() {
            "class_declaration" | "abstract_class_declaration" | "interface_declaration"
            | "type_alias_declaration" | "type_parameter" => {
                if parent.child_by_field_name("name") == Some(node) {
                    return true;
                }
            }
            _ => {}
        }
        let mut anc = Some(parent);
        let mut hops = 0;
        while let Some(a) = anc {
            if hops > 8 {
                break;
            }
            match a.kind() {
                "extends_clause" | "implements_clause" | "extends_type_clause" | "import_statement" => {
                    return true
                }
                _ => {}
            }
            anc = a.parent();
            hops += 1;
        }
        false
    }

    fn scan_refs(&mut self, node: Node, owner: &str, class_ctx: Option<&str>) {
        if node.kind() == "import_statement" {
            return;
        }
        let pushed_tp = self.push_type_params(node);

        let mut next_owner: String = owner.to_string();
        let mut next_class: Option<String> = class_ctx.map(|s| s.to_string());
        if let Some(fo) = self.fn_owners.get(&node.start_byte()) {
            next_owner = fo.node_id.clone();
            if let Some(c) = &fo.class_name {
                next_class = Some(c.clone());
            }
        } else if let Some(id) = self.ref_owners.get(&node.start_byte()) {
            next_owner = id.clone();
        }
        if let Some(cls) = self.class_by_start.get(&node.start_byte()) {
            next_class = Some(cls.clone());
        }

        match node.kind() {
            "type_identifier" => {
                let name = self.text(node);
                if !name.is_empty()
                    && !self.skip_type_ref(node)
                    && !self.in_type_params(name)
                    && !BUILTIN_TYPES.contains(&name)
                {
                    self.push_ref(owner, "references", name, node, false, None, class_ctx);
                }
            }
            "call_expression" => self.handle_call(node, owner, class_ctx),
            "new_expression" => self.handle_new(node, owner, class_ctx),
            "jsx_opening_element" | "jsx_self_closing_element" => {
                if let Some(name_node) = node.child_by_field_name("name") {
                    if name_node.kind() == "identifier" {
                        let name = self.text(name_node);
                        if name.chars().next().map(|c| c.is_ascii_uppercase()).unwrap_or(false) {
                            self.push_ref(owner, "references", name, name_node, false, None, class_ctx);
                        }
                    }
                }
            }
            _ => {}
        }

        let children: Vec<Node> = {
            let mut cursor = node.walk();
            node.named_children(&mut cursor).collect()
        };
        for child in children {
            self.scan_refs(child, &next_owner, next_class.as_deref());
        }
        if pushed_tp {
            self.type_scopes.pop();
        }
    }

    fn handle_call(&mut self, node: Node, owner: &str, class_ctx: Option<&str>) {
        let Some(func) = node.child_by_field_name("function") else {
            return;
        };
        let func = unwrap_expr(func);
        let args = node.child_by_field_name("arguments");
        match func.kind() {
            "identifier" => {
                let name = self.text(func);
                if name == "require" {
                    if let Some(spec_node) = first_string_arg(args) {
                        let spec = strip_quotes(self.text(spec_node));
                        if !spec.is_empty() {
                            let file_id = self.file_node_id.clone();
                            let (line, col) = pos_of(spec_node);
                            self.push_ref_at(&file_id, "imports", &spec, line, col, false, None, None);
                        }
                    }
                    return;
                }
                if name.is_empty() || name == "super" {
                    return;
                }
                self.push_ref(owner, "calls", name, func, false, None, class_ctx);
            }
            "member_expression" => {
                let Some(prop) = func.child_by_field_name("property") else {
                    return;
                };
                let name = self.text(prop).to_string();
                if name.is_empty() {
                    return;
                }
                let receiver = func
                    .child_by_field_name("object")
                    .map(|o| truncate_chars(&collapse_whitespace(self.text(o)), 80));
                self.push_ref(owner, "calls", &name, prop, true, receiver.as_deref(), class_ctx);
            }
            "import" => {
                if let Some(spec_node) = first_string_arg(args) {
                    let spec = strip_quotes(self.text(spec_node));
                    if !spec.is_empty() {
                        let file_id = self.file_node_id.clone();
                        let (line, col) = pos_of(spec_node);
                        self.push_ref_at(&file_id, "imports", &spec, line, col, false, None, None);
                    }
                }
            }
            _ => {}
        }
    }

    fn handle_new(&mut self, node: Node, owner: &str, class_ctx: Option<&str>) {
        let Some(ctor) = node.child_by_field_name("constructor") else {
            return;
        };
        let ctor = unwrap_expr(ctor);
        match ctor.kind() {
            "identifier" => {
                let name = self.text(ctor);
                if !name.is_empty() {
                    self.push_ref(owner, "instantiates", name, ctor, false, None, class_ctx);
                }
            }
            "member_expression" => {
                let Some(prop) = ctor.child_by_field_name("property") else {
                    return;
                };
                let name = self.text(prop).to_string();
                if name.is_empty() {
                    return;
                }
                let receiver = ctor
                    .child_by_field_name("object")
                    .map(|o| truncate_chars(&collapse_whitespace(self.text(o)), 80));
                self.push_ref(owner, "instantiates", &name, prop, true, receiver.as_deref(), class_ctx);
            }
            _ => {}
        }
    }
}

fn first_string_arg(args: Option<Node>) -> Option<Node> {
    let args = args?;
    let mut cursor = args.walk();
    let first = args.named_children(&mut cursor).next()?;
    match first.kind() {
        "string" => Some(first),
        "template_string" => {
            // Only plain template strings without substitutions count as literal specifiers.
            let has_sub = {
                let mut c = first.walk();
                let f = first.named_children(&mut c).any(|n| n.kind() == "template_substitution");
                f
            };
            if has_sub {
                None
            } else {
                Some(first)
            }
        }
        _ => None,
    }
}

fn find_descendant_of_kind<'n>(node: Node<'n>, kind: &str) -> Option<Node<'n>> {
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if child.kind() == kind {
            return Some(child);
        }
        if let Some(found) = find_descendant_of_kind(child, kind) {
            return Some(found);
        }
    }
    None
}
