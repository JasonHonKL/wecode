//! Source extraction: tree-sitter based symbol and reference extraction.
//!
//! Supports TypeScript, TSX, JavaScript, JSX ([`ts`]), Python ([`python`]),
//! Go ([`go`]), C/C++ ([`cpp`]) and Rust ([`rust`]).

pub mod cpp;
pub mod go;
pub mod python;
pub mod rust;
pub mod ts;

use anyhow::{bail, Result};
use sha1::{Digest, Sha1};
use tree_sitter::Node;

/// Maximum characters kept in a compact signature string.
pub const MAX_SIGNATURE_LEN: usize = 200;
/// Maximum characters kept in a cleaned docstring.
pub const MAX_DOCSTRING_LEN: usize = 1200;

/// A symbol extracted from a single source file.
#[derive(Debug, Clone)]
pub struct ExtractedNode {
    pub id: String,
    /// One of: file, class, interface, enum, type_alias, function, method,
    /// property, field, constant, variable, namespace.
    pub kind: String,
    pub name: String,
    pub qualified_name: String,
    pub start_line: u32,
    pub end_line: u32,
    pub start_col: u32,
    pub end_col: u32,
    pub signature: Option<String>,
    pub docstring: Option<String>,
    pub visibility: Option<String>,
    pub is_exported: bool,
    pub is_async: bool,
}

/// A resolved-by-construction structural edge (contains / exports).
#[derive(Debug, Clone)]
pub struct ExtractedEdge {
    pub source: String,
    pub target: String,
    pub kind: String,
    pub line: Option<u32>,
    pub col: Option<u32>,
    pub confidence: f64,
}

/// An unresolved reference emitted during extraction.
#[derive(Debug, Clone)]
pub struct ExtractedRef {
    /// Node that owns the reference (nearest enclosing function/method, or the file node).
    pub from_node_id: String,
    pub reference_name: String,
    /// One of: calls, instantiates, extends, implements, imports, references.
    pub reference_kind: String,
    pub line: u32,
    pub col: u32,
    pub is_member: bool,
    pub receiver: Option<String>,
    pub enclosing_class: Option<String>,
}

/// An import / re-export binding used by the resolver.
#[derive(Debug, Clone)]
pub struct ExtractedBinding {
    pub module_specifier: String,
    pub local_name: String,
    /// `"*"` for namespace imports, `"default"` for default imports.
    pub imported_name: String,
    /// One of: `named`, `default`, `namespace`, `reexport`, `reexport_all`.
    pub kind: String,
}

/// An export alias, e.g. `export { foo as bar }` or `export default foo`.
#[derive(Debug, Clone)]
pub struct ExtractedExportAlias {
    pub exported_name: String,
    pub local_name: String,
}

/// Everything extracted from one file.
#[derive(Debug, Clone, Default)]
pub struct ExtractionResult {
    pub nodes: Vec<ExtractedNode>,
    pub edges: Vec<ExtractedEdge>,
    pub refs: Vec<ExtractedRef>,
    pub bindings: Vec<ExtractedBinding>,
    pub export_aliases: Vec<ExtractedExportAlias>,
}

/// 1-based line/col span of a node.
pub(crate) struct Span {
    pub start_line: u32,
    pub end_line: u32,
    pub start_col: u32,
    pub end_col: u32,
}

pub(crate) fn span_of(node: Node) -> Span {
    let s = node.start_position();
    let e = node.end_position();
    Span {
        start_line: s.row as u32 + 1,
        end_line: e.row as u32 + 1,
        start_col: s.column as u32 + 1,
        end_col: e.column as u32 + 1,
    }
}

pub(crate) fn pos_of(node: Node) -> (u32, u32) {
    let s = node.start_position();
    (s.row as u32 + 1, s.column as u32 + 1)
}

/// Child of `node` with the given kind.
pub(crate) fn find_child<'n>(node: Node<'n>, kind: &str) -> Option<Node<'n>> {
    let mut cursor = node.walk();
    let found: Option<Node<'n>> = node.children(&mut cursor).find(|c| c.kind() == kind);
    found
}

/// All named children of `node`.
pub(crate) fn named_children_vec<'n>(node: Node<'n>) -> Vec<Node<'n>> {
    let mut cursor = node.walk();
    let out: Vec<Node<'n>> = node.named_children(&mut cursor).collect();
    out
}

/// Deterministic node id: first 16 hex chars of `sha1(file_path::qualified_name::kind)`.
pub fn make_node_id(file_path: &str, qualified_name: &str, kind: &str) -> String {
    let mut hasher = Sha1::new();
    hasher.update(file_path.as_bytes());
    hasher.update(b"::");
    hasher.update(qualified_name.as_bytes());
    hasher.update(b"::");
    hasher.update(kind.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(16);
    for b in digest.iter().take(8) {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// Extract symbols and references from `source`.
pub fn extract_file(file_path: &str, language: &str, source: &str) -> Result<ExtractionResult> {
    match language {
        "typescript" | "tsx" | "javascript" | "jsx" => ts::extract_file(file_path, language, source),
        "python" => python::extract_file(file_path, source),
        "go" => go::extract_file(file_path, source),
        "cpp" => cpp::extract_file(file_path, source),
        "rust" => rust::extract_file(file_path, source),
        other => bail!("unsupported language for extraction: {other}"),
    }
}

/// Collapse runs of whitespace into single spaces and trim.
pub fn collapse_whitespace(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_ws = false;
    for ch in text.chars() {
        if ch.is_whitespace() {
            if !out.is_empty() {
                in_ws = true;
            }
        } else {
            if in_ws {
                out.push(' ');
                in_ws = false;
            }
            out.push(ch);
        }
    }
    out
}

/// Truncate to at most `max` characters (on a char boundary), appending `...` when cut.
pub fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let cut: String = text.chars().take(max.saturating_sub(3)).collect();
    format!("{}...", cut.trim_end())
}

/// Remove matching single/double/backtick quotes from a literal's text.
pub fn strip_quotes(text: &str) -> String {
    let t = text.trim();
    let bytes = t.as_bytes();
    if bytes.len() >= 2 {
        let first = bytes[0];
        let last = bytes[bytes.len() - 1];
        if (first == b'"' || first == b'\'' || first == b'`') && first == last {
            return t[1..t.len() - 1].to_string();
        }
    }
    t.to_string()
}

/// Clean a raw comment (JSDoc, block or line comments) into plain text.
pub fn clean_comment(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut lines: Vec<String> = Vec::new();
    if let Some(rest) = trimmed.strip_prefix("/*") {
        // Block or JSDoc comment.
        let body = rest.strip_prefix('*').unwrap_or(rest);
        let body = body.strip_suffix("*/").unwrap_or(body);
        for line in body.lines() {
            let l = line.trim();
            let l = l.strip_prefix('*').unwrap_or(l).trim();
            if !l.is_empty() {
                lines.push(l.to_string());
            }
        }
    } else if trimmed.starts_with("//") {
        for line in trimmed.lines() {
            let l = line.trim();
            let l = l.strip_prefix("//").unwrap_or(l).trim();
            if !l.is_empty() {
                lines.push(l.to_string());
            }
        }
    } else {
        return None;
    }
    if lines.is_empty() {
        return None;
    }
    let joined = lines.join("\n");
    Some(truncate_chars(&joined, MAX_DOCSTRING_LEN))
}
