//! Rust extractor built on tree-sitter.
//!
//! Emits modules, structs, enums, traits, functions, methods, fields,
//! constants and type aliases. `impl` blocks attach their methods (and
//! associated items) to the implementing type; `impl Trait for Type` becomes
//! an `implements` reference, trait supertraits become `extends` references.
//! `use` declarations are flattened into import bindings and re-export
//! aliases; `mod foo;` declarations link to `foo.rs` / `foo/mod.rs`.

use std::collections::{HashMap, HashSet};

use anyhow::{anyhow, Result};
use tree_sitter::{Node, Parser};

use super::{
    collapse_whitespace, find_child, make_node_id, named_children_vec, pos_of, span_of,
    truncate_chars, ExtractedBinding, ExtractedEdge, ExtractedExportAlias, ExtractedNode,
    ExtractedRef, ExtractionResult, Span, MAX_DOCSTRING_LEN, MAX_SIGNATURE_LEN,
};

/// Extract symbols and references from a Rust source file.
pub fn extract_file(file_path: &str, source: &str) -> Result<ExtractionResult> {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_rust::LANGUAGE.into())
        .map_err(|e| anyhow!("failed to load tree-sitter grammar: {e}"))?;
    let tree = parser
        .parse(source, None)
        .ok_or_else(|| anyhow!("tree-sitter produced no syntax tree"))?;

    let mut extractor = RustExtractor::new(file_path, source);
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

struct RustExtractor<'a> {
    file_path: &'a str,
    source: &'a str,
    file_node_id: String,
    nodes: Vec<ExtractedNode>,
    edges: Vec<ExtractedEdge>,
    refs: Vec<ExtractedRef>,
    ref_dedupe: HashSet<(String, String, String, u32, u32)>,
    bindings: Vec<ExtractedBinding>,
    export_aliases: Vec<ExtractedExportAlias>,
    used_qnames: HashMap<(String, String), usize>,
    fn_owners: HashMap<usize, String>,
    method_class_by_start: HashMap<usize, String>,
    /// Type name (qualified by module prefix) -> node id, for impl ownership.
    type_ids: HashMap<String, String>,
}

struct UseEntry<'n> {
    path: String,
    alias: Option<String>,
    wildcard: bool,
    at: Node<'n>,
}

impl<'a> RustExtractor<'a> {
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
            export_aliases: Vec::new(),
            used_qnames: HashMap::new(),
            fn_owners: HashMap::new(),
            method_class_by_start: HashMap::new(),
            type_ids: HashMap::new(),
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
            .trim_end_matches(',')
            .trim()
            .trim_end_matches('{')
            .trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(truncate_chars(trimmed, MAX_SIGNATURE_LEN))
        }
    }

    /// Outer doc/leading comments directly above a node, skipping attributes
    /// (`#[derive(...)]`) that sit between the docs and the declaration.
    fn doc_before(&self, node: Node) -> Option<String> {
        let mut comments: Vec<Node> = Vec::new();
        let mut next_start_byte = node.start_byte();
        let mut cursor = node.prev_sibling();
        while let Some(prev) = cursor {
            let kind = prev.kind();
            if !matches!(
                kind,
                "attribute_item" | "inner_attribute_item" | "line_comment" | "block_comment"
            ) {
                break;
            }
            // Line comments consume their trailing newline; attributes and block
            // comments do not. One newline gap is adjacency for the latter, no
            // newline gap is adjacency after a line comment (a blank line breaks).
            let gap = self
                .source
                .get(prev.end_byte()..next_start_byte)
                .unwrap_or("");
            let adjacent = if kind == "line_comment" {
                !gap.contains('\n')
            } else {
                gap.matches('\n').count() <= 1
            };
            if !adjacent {
                break;
            }
            if matches!(kind, "line_comment" | "block_comment") {
                comments.push(prev);
            }
            next_start_byte = prev.start_byte();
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
        let cleaned = clean_rust_comment(&raw);
        if cleaned.is_empty() {
            None
        } else {
            Some(truncate_chars(&cleaned, MAX_DOCSTRING_LEN))
        }
    }

    /// Inner (`//!`, `/*! */`) doc comments at the top of a file/module body.
    fn inner_docs(&self, scope: Node) -> Option<String> {
        let mut raw_parts: Vec<String> = Vec::new();
        for child in named_children_vec(scope) {
            match child.kind() {
                "line_comment" | "block_comment" => {
                    let text = self.text(child).trim();
                    if text.starts_with("//!") || text.starts_with("/*!") {
                        raw_parts.push(text.to_string());
                    } else {
                        break;
                    }
                }
                "inner_attribute_item" => continue,
                _ => break,
            }
        }
        if raw_parts.is_empty() {
            return None;
        }
        let cleaned = clean_rust_comment(&raw_parts.join("\n"));
        if cleaned.is_empty() {
            None
        } else {
            Some(truncate_chars(&cleaned, MAX_DOCSTRING_LEN))
        }
    }

    fn visibility(&self, node: Node) -> (Option<String>, bool) {
        match find_child(node, "visibility_modifier") {
            Some(v) => {
                let text = collapse_whitespace(self.text(v));
                let exported = text.starts_with("pub");
                (Some(text), exported)
            }
            None => (Some("private".to_string()), false),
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

    // ------------------------------------------------------------------
    // Top-level driver
    // ------------------------------------------------------------------

    fn run(&mut self, root: Node) -> Result<()> {
        let file_name = self.file_path.rsplit('/').next().unwrap_or(self.file_path);
        let doc = self.inner_docs(root);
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

        let file_id = self.file_node_id.clone();
        self.process_scope(root, &file_id, "");

        let file_id = self.file_node_id.clone();
        self.scan_refs(root, &file_id, None);
        Ok(())
    }

    /// Process one module scope. Non-impl declarations run first so every type
    /// node exists before `impl` blocks attach methods to it.
    fn process_scope(&mut self, scope: Node, container_id: &str, prefix: &str) {
        let children = named_children_vec(scope);
        for &child in &children {
            if child.kind() == "impl_item" {
                continue;
            }
            self.process_declaration(child, container_id, prefix);
        }
        for &child in &children {
            if child.kind() == "impl_item" {
                self.handle_impl(child, container_id, prefix);
            }
        }
    }

    fn process_declaration(&mut self, node: Node, container_id: &str, prefix: &str) {
        match node.kind() {
            "use_declaration" => self.handle_use(node),
            "mod_item" => self.handle_mod(node, container_id, prefix),
            "struct_item" | "union_item" => self.handle_struct(node, container_id, prefix),
            "enum_item" => self.handle_enum(node, container_id, prefix),
            "trait_item" => self.handle_trait(node, container_id, prefix),
            "function_item" => {
                self.handle_function(node, container_id, prefix, "function", None, None)
            }
            "const_item" => self.handle_const(node, container_id, prefix, "constant"),
            "static_item" => self.handle_const(node, container_id, prefix, "variable"),
            "type_item" => self.handle_type_alias(node, container_id, prefix, None),
            _ => {}
        }
    }

    // ------------------------------------------------------------------
    // Imports (`use`) and modules
    // ------------------------------------------------------------------

    fn flatten_use<'n>(&self, node: Node<'n>, prefix: &str, out: &mut Vec<UseEntry<'n>>) {
        let join = |base: &str, part: &str| -> String {
            let p = part.trim();
            if base.is_empty() {
                p.to_string()
            } else if p.is_empty() {
                base.to_string()
            } else {
                format!("{base}::{p}")
            }
        };
        match node.kind() {
            "use_as_clause" => {
                let Some(path) = node.child_by_field_name("path") else {
                    return;
                };
                let alias = node
                    .child_by_field_name("alias")
                    .map(|a| self.text(a).to_string());
                let full = join(prefix, self.text(path));
                out.push(UseEntry {
                    path: full,
                    alias,
                    wildcard: false,
                    at: path,
                });
            }
            "use_list" => {
                for child in named_children_vec(node) {
                    self.flatten_use(child, prefix, out);
                }
            }
            "scoped_use_list" => {
                let new_prefix = match node.child_by_field_name("path") {
                    Some(p) => join(prefix, self.text(p)),
                    None => prefix.to_string(),
                };
                if let Some(list) = node.child_by_field_name("list") {
                    self.flatten_use(list, &new_prefix, out);
                }
            }
            "use_wildcard" => {
                let raw = self.text(node);
                let part = raw
                    .trim()
                    .trim_end_matches('*')
                    .trim_end_matches(':')
                    .trim();
                let full = join(prefix, part);
                out.push(UseEntry {
                    path: full,
                    alias: None,
                    wildcard: true,
                    at: node,
                });
            }
            "identifier" | "scoped_identifier" | "self" | "super" | "crate" => {
                let full = join(prefix, self.text(node));
                out.push(UseEntry {
                    path: full,
                    alias: None,
                    wildcard: false,
                    at: node,
                });
            }
            _ => {}
        }
    }

    fn handle_use(&mut self, node: Node) {
        let Some(argument) = node.child_by_field_name("argument") else {
            return;
        };
        let (_, pub_use) = self.visibility(node);
        let mut entries: Vec<UseEntry> = Vec::new();
        self.flatten_use(argument, "", &mut entries);
        let file_id = self.file_node_id.clone();

        for entry in entries {
            let raw_path = entry.path.trim().trim_end_matches(':').trim().to_string();
            if raw_path.is_empty() {
                continue;
            }
            if entry.wildcard {
                self.push_ref(&file_id, "imports", &raw_path, entry.at, false, None, None);
                if pub_use {
                    self.bindings.push(ExtractedBinding {
                        module_specifier: raw_path,
                        local_name: "*".to_string(),
                        imported_name: "*".to_string(),
                        kind: "reexport_all".to_string(),
                    });
                }
                continue;
            }

            let is_self = raw_path == "self" || raw_path.ends_with("::self");
            if is_self {
                let module_path = if raw_path == "self" {
                    "self".to_string()
                } else {
                    raw_path[..raw_path.len() - "::self".len()].to_string()
                };
                self.push_ref(
                    &file_id,
                    "imports",
                    &module_path,
                    entry.at,
                    false,
                    None,
                    None,
                );
                let local = entry
                    .alias
                    .clone()
                    .unwrap_or_else(|| module_path.rsplit("::").next().unwrap_or("").to_string());
                if !local.is_empty() && local != "self" {
                    self.bindings.push(ExtractedBinding {
                        module_specifier: module_path,
                        local_name: local.clone(),
                        imported_name: "*".to_string(),
                        kind: "namespace".to_string(),
                    });
                    if pub_use {
                        self.export_aliases.push(ExtractedExportAlias {
                            exported_name: local.clone(),
                            local_name: local,
                        });
                    }
                }
                continue;
            }

            self.push_ref(&file_id, "imports", &raw_path, entry.at, false, None, None);
            let imported_name = raw_path.rsplit("::").next().unwrap_or("").to_string();
            if imported_name.is_empty() {
                continue;
            }
            let local = entry.alias.unwrap_or_else(|| imported_name.clone());
            self.bindings.push(ExtractedBinding {
                module_specifier: raw_path,
                local_name: local.clone(),
                imported_name,
                kind: "named".to_string(),
            });
            if pub_use {
                self.export_aliases.push(ExtractedExportAlias {
                    exported_name: local.clone(),
                    local_name: local,
                });
            }
        }
    }

    fn handle_mod(&mut self, node: Node, container_id: &str, prefix: &str) {
        let Some(name_node) = node.child_by_field_name("name") else {
            return;
        };
        let name = self.text(name_node).to_string();
        if name.is_empty() {
            return;
        }
        let (visibility, exported) = self.visibility(node);
        let body = node.child_by_field_name("body");
        let qname = format!("{prefix}{name}");
        let doc = self
            .doc_before(node)
            .or_else(|| body.and_then(|b| self.inner_docs(b)));
        let id = self.add_symbol(SymbolSpec {
            kind: "namespace",
            name: name.clone(),
            qname_base: qname.clone(),
            span: span_of(node),
            signature: self.sig_until(
                node.start_byte(),
                body.map(|b| b.start_byte()).unwrap_or(node.end_byte()),
            ),
            docstring: doc,
            visibility,
            is_exported: exported,
            is_async: false,
        });
        self.add_contains(container_id, &id);
        if exported {
            self.add_exports(&id);
        }
        match body {
            Some(body) => {
                let child_prefix = format!("{qname}.");
                self.process_scope(body, &id, &child_prefix);
            }
            None => {
                // `mod foo;` -> link to foo.rs / foo/mod.rs and bind the module
                // name as a namespace for `foo::bar()` calls.
                let file_id = self.file_node_id.clone();
                let specifier = format!("self::{name}");
                self.push_ref(
                    &file_id, "imports", &specifier, name_node, false, None, None,
                );
                self.bindings.push(ExtractedBinding {
                    module_specifier: specifier,
                    local_name: name,
                    imported_name: "*".to_string(),
                    kind: "namespace".to_string(),
                });
            }
        }
    }

    // ------------------------------------------------------------------
    // Declarations
    // ------------------------------------------------------------------

    fn handle_struct(&mut self, node: Node, container_id: &str, prefix: &str) {
        let Some(name_node) = node.child_by_field_name("name") else {
            return;
        };
        let name = self.text(name_node).to_string();
        if name.is_empty() {
            return;
        }
        let (visibility, exported) = self.visibility(node);
        let body = node.child_by_field_name("body");
        let qname = format!("{prefix}{name}");
        let doc = self.doc_before(node);
        let class_id = self.add_symbol(SymbolSpec {
            kind: "class",
            name: name.clone(),
            qname_base: qname.clone(),
            span: span_of(node),
            signature: self.sig_until(
                node.start_byte(),
                body.map(|b| b.start_byte()).unwrap_or(node.end_byte()),
            ),
            docstring: doc,
            visibility,
            is_exported: exported,
            is_async: false,
        });
        self.type_ids.insert(qname.clone(), class_id.clone());
        self.add_contains(container_id, &class_id);
        if exported {
            self.add_exports(&class_id);
        }

        let Some(body) = body else {
            return;
        };
        if body.kind() != "field_declaration_list" {
            return;
        }
        for field in named_children_vec(body) {
            if field.kind() != "field_declaration" {
                continue;
            }
            let Some(field_name_node) = field.child_by_field_name("name") else {
                continue;
            };
            let field_name = self.text(field_name_node).to_string();
            if field_name.is_empty() {
                continue;
            }
            let (field_vis, field_exported) = self.visibility(field);
            let doc = self.doc_before(field);
            let field_id = self.add_symbol(SymbolSpec {
                kind: "property",
                name: field_name.clone(),
                qname_base: format!("{qname}.{field_name}"),
                span: span_of(field),
                signature: self.sig_until(field.start_byte(), field.end_byte()),
                docstring: doc,
                visibility: field_vis,
                is_exported: field_exported,
                is_async: false,
            });
            self.add_contains(&class_id, &field_id);
            if field_exported {
                self.add_exports(&field_id);
            }
        }
    }

    fn handle_enum(&mut self, node: Node, container_id: &str, prefix: &str) {
        let Some(name_node) = node.child_by_field_name("name") else {
            return;
        };
        let name = self.text(name_node).to_string();
        if name.is_empty() {
            return;
        }
        let (visibility, exported) = self.visibility(node);
        let body = node.child_by_field_name("body");
        let qname = format!("{prefix}{name}");
        let doc = self.doc_before(node);
        let enum_id = self.add_symbol(SymbolSpec {
            kind: "enum",
            name: name.clone(),
            qname_base: qname.clone(),
            span: span_of(node),
            signature: self.sig_until(
                node.start_byte(),
                body.map(|b| b.start_byte()).unwrap_or(node.end_byte()),
            ),
            docstring: doc,
            visibility,
            is_exported: exported,
            is_async: false,
        });
        self.type_ids.insert(qname.clone(), enum_id.clone());
        self.add_contains(container_id, &enum_id);
        if exported {
            self.add_exports(&enum_id);
        }

        let Some(body) = body else {
            return;
        };
        for variant in named_children_vec(body) {
            if variant.kind() != "enum_variant" {
                continue;
            }
            let Some(variant_name_node) = variant.child_by_field_name("name") else {
                continue;
            };
            let variant_name = self.text(variant_name_node).to_string();
            if variant_name.is_empty() {
                continue;
            }
            let doc = self.doc_before(variant);
            let variant_id = self.add_symbol(SymbolSpec {
                kind: "constant",
                name: variant_name.clone(),
                qname_base: format!("{qname}.{variant_name}"),
                span: span_of(variant),
                signature: self.sig_until(variant.start_byte(), variant.end_byte()),
                docstring: doc,
                visibility: Some(if exported { "public" } else { "private" }.to_string()),
                is_exported: exported,
                is_async: false,
            });
            self.add_contains(&enum_id, &variant_id);
            if exported {
                self.add_exports(&variant_id);
            }
        }
    }

    fn handle_trait(&mut self, node: Node, container_id: &str, prefix: &str) {
        let Some(name_node) = node.child_by_field_name("name") else {
            return;
        };
        let name = self.text(name_node).to_string();
        if name.is_empty() {
            return;
        }
        let (visibility, exported) = self.visibility(node);
        let body = node.child_by_field_name("body");
        let qname = format!("{prefix}{name}");
        let doc = self.doc_before(node);
        let trait_id = self.add_symbol(SymbolSpec {
            kind: "interface",
            name: name.clone(),
            qname_base: qname.clone(),
            span: span_of(node),
            signature: self.sig_until(
                node.start_byte(),
                body.map(|b| b.start_byte()).unwrap_or(node.end_byte()),
            ),
            docstring: doc,
            visibility,
            is_exported: exported,
            is_async: false,
        });
        self.type_ids.insert(qname.clone(), trait_id.clone());
        self.add_contains(container_id, &trait_id);
        if exported {
            self.add_exports(&trait_id);
        }

        // Supertraits: `trait Foo: Bar + Baz` -> extends refs.
        if let Some(bounds) = node.child_by_field_name("bounds") {
            for bound in named_children_vec(bounds) {
                if bound.kind() == "lifetime" {
                    continue;
                }
                let base = self.base_type_name(bound);
                if !base.is_empty() && base != "Self" {
                    self.push_ref(
                        &trait_id,
                        "extends",
                        &base,
                        bound,
                        false,
                        None,
                        Some(&qname),
                    );
                }
            }
        }

        let Some(body) = body else {
            return;
        };
        let inherited_public = Some(exported);
        let method_prefix = format!("{qname}.");
        for member in named_children_vec(body) {
            match member.kind() {
                "function_item" => {
                    self.handle_function(
                        member,
                        &trait_id,
                        &method_prefix,
                        "method",
                        Some(&qname),
                        inherited_public,
                    );
                }
                "function_signature_item" => {
                    self.handle_function(
                        member,
                        &trait_id,
                        &method_prefix,
                        "method",
                        Some(&qname),
                        inherited_public,
                    );
                }
                "associated_type" => {
                    self.handle_type_alias(member, &trait_id, &method_prefix, Some(exported));
                }
                "const_item" => self.handle_const(member, &trait_id, &method_prefix, "constant"),
                _ => {}
            }
        }
    }

    fn handle_impl(&mut self, node: Node, container_id: &str, prefix: &str) {
        let Some(type_node) = node.child_by_field_name("type") else {
            return;
        };
        let type_name = self.base_type_name(type_node);
        if type_name.is_empty() {
            return;
        }
        let class_qname = format!("{prefix}{type_name}");
        let class_id = self
            .type_ids
            .get(&class_qname)
            .cloned()
            .unwrap_or_else(|| container_id.to_string());

        if let Some(trait_node) = node.child_by_field_name("trait") {
            let trait_name = self.base_type_name(trait_node);
            if !trait_name.is_empty() && trait_name != "Self" {
                let at = find_type_identifier(trait_node).unwrap_or(trait_node);
                self.push_ref(
                    &class_id,
                    "implements",
                    &trait_name,
                    at,
                    false,
                    None,
                    Some(&class_qname),
                );
            }
        }

        let Some(body) = node.child_by_field_name("body") else {
            return;
        };
        let method_prefix = format!("{class_qname}.");
        for member in named_children_vec(body) {
            match member.kind() {
                "function_item" => {
                    self.handle_function(
                        member,
                        &class_id,
                        &method_prefix,
                        "method",
                        Some(&class_qname),
                        None,
                    );
                }
                "const_item" => self.handle_const(member, &class_id, &method_prefix, "constant"),
                "type_item" | "associated_type" => {
                    self.handle_type_alias(member, &class_id, &method_prefix, None)
                }
                _ => {}
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_function(
        &mut self,
        node: Node,
        container_id: &str,
        qname_prefix: &str,
        kind: &'static str,
        class_ctx: Option<&str>,
        inherited_public: Option<bool>,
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
        let (visibility, exported) = match inherited_public {
            Some(true) => (Some("public".to_string()), true),
            Some(false) => (Some("private".to_string()), false),
            None => self.visibility(node),
        };
        let is_async = node
            .children(&mut node.walk())
            .any(|c| c.kind() == "function_modifiers" && self.text(c).contains("async"));
        let id = self.add_symbol(SymbolSpec {
            kind,
            name: name.clone(),
            qname_base: format!("{qname_prefix}{name}"),
            span: span_of(node),
            signature: sig,
            docstring: doc,
            visibility,
            is_exported: exported,
            is_async,
        });
        self.add_contains(container_id, &id);
        if exported {
            self.add_exports(&id);
        }
        if body.is_some() {
            self.fn_owners.insert(node.start_byte(), id);
            if let Some(cls) = class_ctx {
                self.method_class_by_start
                    .insert(node.start_byte(), cls.to_string());
            }
        }
    }

    fn handle_const(
        &mut self,
        node: Node,
        container_id: &str,
        qname_prefix: &str,
        kind: &'static str,
    ) {
        let Some(name_node) = node.child_by_field_name("name") else {
            return;
        };
        let name = self.text(name_node).to_string();
        if name.is_empty() {
            return;
        }
        let (visibility, exported) = self.visibility(node);
        let doc = self.doc_before(node);
        let id = self.add_symbol(SymbolSpec {
            kind,
            name: name.clone(),
            qname_base: format!("{qname_prefix}{name}"),
            span: span_of(node),
            signature: self.sig_until(node.start_byte(), node.end_byte()),
            docstring: doc,
            visibility,
            is_exported: exported,
            is_async: false,
        });
        self.add_contains(container_id, &id);
        if exported {
            self.add_exports(&id);
        }
    }

    fn handle_type_alias(
        &mut self,
        node: Node,
        container_id: &str,
        qname_prefix: &str,
        inherited_public: Option<bool>,
    ) {
        let Some(name_node) = node.child_by_field_name("name") else {
            return;
        };
        let name = self.text(name_node).to_string();
        if name.is_empty() {
            return;
        }
        let (visibility, exported) = match inherited_public {
            Some(true) => (Some("public".to_string()), true),
            Some(false) => (Some("private".to_string()), false),
            None => self.visibility(node),
        };
        let doc = self.doc_before(node);
        let qname = format!("{qname_prefix}{name}");
        let id = self.add_symbol(SymbolSpec {
            kind: "type_alias",
            name: name.clone(),
            qname_base: qname.clone(),
            span: span_of(node),
            signature: self.sig_until(node.start_byte(), node.end_byte()),
            docstring: doc,
            visibility,
            is_exported: exported,
            is_async: false,
        });
        if !self.type_ids.contains_key(&qname) {
            self.type_ids.insert(qname, id.clone());
        }
        self.add_contains(container_id, &id);
        if exported {
            self.add_exports(&id);
        }
    }

    /// Base type name from a type node: `Foo`, `crate::m::Foo<T>` -> `Foo`.
    fn base_type_name(&self, node: Node) -> String {
        match node.kind() {
            "type_identifier" | "identifier" => self.text(node).to_string(),
            "generic_type" => node
                .child_by_field_name("type")
                .map(|t| self.base_type_name(t))
                .unwrap_or_default(),
            "generic_type_with_turbofish" => node
                .child_by_field_name("type")
                .map(|t| self.base_type_name(t))
                .unwrap_or_default(),
            "scoped_type_identifier" | "scoped_identifier" => node
                .child_by_field_name("name")
                .map(|n| self.text(n).to_string())
                .unwrap_or_else(|| {
                    self.text(node)
                        .rsplit("::")
                        .next()
                        .unwrap_or("")
                        .to_string()
                }),
            "reference_type" | "pointer_type" => node
                .child_by_field_name("type")
                .map(|t| self.base_type_name(t))
                .unwrap_or_default(),
            "dynamic_type" => node
                .child_by_field_name("trait")
                .map(|t| self.base_type_name(t))
                .unwrap_or_default(),
            "qualified_type" => node
                .child_by_field_name("type")
                .map(|t| self.base_type_name(t))
                .unwrap_or_default(),
            _ => {
                let text = self.text(node).trim();
                text.rsplit("::")
                    .next()
                    .unwrap_or(text)
                    .split('<')
                    .next()
                    .unwrap_or(text)
                    .trim()
                    .to_string()
            }
        }
    }

    // ------------------------------------------------------------------
    // Reference scanning
    // ------------------------------------------------------------------

    fn scan_refs(&mut self, node: Node, owner: &str, class_ctx: Option<&str>) {
        match node.kind() {
            "use_declaration"
            | "attribute_item"
            | "inner_attribute_item"
            | "line_comment"
            | "block_comment"
            | "type_parameters"
            | "where_clause" => return,
            _ => {}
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
            "struct_expression" => {
                if let Some(name_node) = node.child_by_field_name("name") {
                    let name = self.base_type_name(name_node);
                    if !name.is_empty() && name != "Self" {
                        let at = find_type_identifier(name_node).unwrap_or(name_node);
                        self.push_ref(
                            &next_owner,
                            "instantiates",
                            &name,
                            at,
                            false,
                            None,
                            next_class.as_deref(),
                        );
                    }
                }
            }
            "type_identifier" if !self.is_type_definition(node) => {
                let name = self.text(node).to_string();
                if !name.is_empty() && name != "Self" {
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
                if name.is_empty() {
                    return;
                }
                let kind = if name
                    .chars()
                    .next()
                    .map(|c| c.is_ascii_uppercase())
                    .unwrap_or(false)
                {
                    "instantiates"
                } else {
                    "calls"
                };
                self.push_ref(owner, kind, &name, func, false, None, class_ctx);
            }
            "generic_function" => {
                if let Some(inner) = func.child_by_field_name("function") {
                    self.emit_call_ref(inner, owner, class_ctx);
                }
            }
            "field_expression" => {
                let Some(field) = func.child_by_field_name("field") else {
                    return;
                };
                let name = self.text(field).to_string();
                let receiver = func
                    .child_by_field_name("value")
                    .map(|v| self.receiver_text(v));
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
            "scoped_identifier" => {
                let Some(name_node) = func.child_by_field_name("name") else {
                    return;
                };
                let name = self.text(name_node).to_string();
                if name.is_empty() || name == "super" {
                    return;
                }
                let Some(path) = func.child_by_field_name("path") else {
                    self.push_ref(owner, "calls", &name, name_node, false, None, class_ctx);
                    return;
                };
                let path_text = collapse_whitespace(self.text(path));
                if path_text.is_empty() {
                    self.push_ref(owner, "calls", &name, name_node, false, None, class_ctx);
                    return;
                }
                let is_local_prefix = path_text == "crate"
                    || path_text.starts_with("crate::")
                    || path_text == "self"
                    || path_text.starts_with("self::")
                    || path_text == "super"
                    || path_text.starts_with("super::");
                if is_local_prefix {
                    let file_id = self.file_node_id.clone();
                    self.push_ref(&file_id, "imports", &path_text, path, false, None, None);
                }
                let last = path_text
                    .rsplit("::")
                    .next()
                    .unwrap_or(&path_text)
                    .to_string();
                let last_upper = last
                    .chars()
                    .next()
                    .map(|c| c.is_ascii_uppercase())
                    .unwrap_or(false);
                if is_local_prefix && !last_upper && last != "Self" {
                    // Local module call: resolve through the module import edge.
                    self.push_ref(owner, "calls", &name, name_node, false, None, class_ctx);
                } else {
                    self.push_ref(
                        owner,
                        "calls",
                        &name,
                        name_node,
                        true,
                        Some(&last),
                        class_ctx,
                    );
                }
            }
            _ => {}
        }
    }

    fn receiver_text(&self, value: Node) -> String {
        match value.kind() {
            "self" => "self".to_string(),
            "identifier" => self.text(value).to_string(),
            "field_expression" => value
                .child_by_field_name("value")
                .map(|v| self.receiver_text(v))
                .unwrap_or_default(),
            "scoped_identifier" | "scoped_type_identifier" => self.base_type_name(value),
            _ => String::new(),
        }
    }

    fn is_type_definition(&self, node: Node) -> bool {
        let Some(parent) = node.parent() else {
            return false;
        };
        match parent.kind() {
            "struct_item" | "enum_item" | "trait_item" | "type_item" | "associated_type"
            | "union_item" | "type_parameter" | "const_parameter" => {
                parent.child_by_field_name("name") == Some(node)
            }
            "impl_item" => {
                parent.child_by_field_name("type") == Some(node)
                    || parent.child_by_field_name("trait") == Some(node)
            }
            "struct_expression" => parent.child_by_field_name("name") == Some(node),
            _ => false,
        }
    }
}

fn find_type_identifier<'n>(node: Node<'n>) -> Option<Node<'n>> {
    if node.kind() == "type_identifier" {
        return Some(node);
    }
    let mut cursor = node.walk();
    let found = node
        .named_children(&mut cursor)
        .find_map(find_type_identifier);
    found
}

/// Strip Rust comment markers (`///`, `//!`, `//`, `/** */`, `/*! */`) into text.
fn clean_rust_comment(raw: &str) -> String {
    let trimmed = raw.trim();
    let mut lines: Vec<String> = Vec::new();
    if trimmed.starts_with("/*") {
        let body = trimmed
            .strip_prefix("/**")
            .or_else(|| trimmed.strip_prefix("/*!"))
            .or_else(|| trimmed.strip_prefix("/*"))
            .unwrap_or(trimmed);
        let body = body.strip_suffix("*/").unwrap_or(body);
        for line in body.lines() {
            let l = line.trim();
            let l = l.strip_prefix('*').unwrap_or(l).trim();
            if !l.is_empty() {
                lines.push(l.to_string());
            }
        }
    } else {
        for line in trimmed.lines() {
            let l = line.trim();
            let l = l
                .strip_prefix("///")
                .or_else(|| l.strip_prefix("//!"))
                .or_else(|| l.strip_prefix("//"))
                .unwrap_or(l)
                .trim();
            if !l.is_empty() {
                lines.push(l.to_string());
            }
        }
    }
    lines.join("\n")
}
