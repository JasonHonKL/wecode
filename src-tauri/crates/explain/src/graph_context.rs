//! Read-only access to the graph tables owned by `wecode-core` (same SQLite file), plus
//! compact grounding context builders for briefs and follow-up questions.
//!
//! Every function tolerates missing graph tables (e.g. a DB that only has explain tables, or a
//! test fixture that never created `nodes`/`files`/`edges`): missing data is treated as "no
//! context" / an empty hash rather than an error.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use anyhow::{bail, Result};
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};

use crate::model::Brief;
use crate::util::{one_line, truncate_chars};

const MAX_SOURCE_LINES: usize = 400;
const MAX_SOURCE_CHARS: usize = 16_000;
const MAX_NEIGHBORS_PER_GROUP: usize = 25;
const MAX_SIBLINGS: usize = 30;
const MAX_FOLDER_FILES: usize = 80;
const MAX_FOLDER_SYMBOLS: usize = 120;
const MAX_CROSS_DEPS: usize = 20;
const MAX_CHILD_BRIEFS: usize = 8;

/// True when a table (or view) with this name exists in the DB.
pub fn table_exists(conn: &Connection, name: &str) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?1",
        params![name],
        |_| Ok(()),
    )
    .optional()
    .map(|o| o.is_some())
    .unwrap_or(false)
}

pub fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

/// Normalize a folder target id: forward slashes, no leading `./` or `/`, no trailing `/`;
/// root is `"."`.
pub fn normalize_folder(folder: &str) -> String {
    let mut f = folder.trim().replace('\\', "/");
    while let Some(rest) = f.strip_prefix("./") {
        f = rest.to_string();
    }
    let f = f.trim_matches('/').to_string();
    if f.is_empty() || f == "." {
        ".".to_string()
    } else {
        f
    }
}

/// Is `file_path` (relative, forward slashes) inside `normalized_folder`?
pub fn file_in_folder(file_path: &str, normalized_folder: &str) -> bool {
    if normalized_folder == "." {
        return true;
    }
    file_path == normalized_folder
        || (file_path.starts_with(normalized_folder)
            && file_path.as_bytes().get(normalized_folder.len()) == Some(&b'/'))
}

/// Folder containing a relative file path (`.` for files at the project root).
pub fn folder_of(file_path: &str) -> String {
    match file_path.rsplit_once('/') {
        Some((dir, _)) if !dir.is_empty() => dir.to_string(),
        _ => ".".to_string(),
    }
}

// ---------------------------------------------------------------------------
// Graph node rows
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct NodeRow {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub qualified_name: String,
    pub file_path: String,
    pub language: String,
    pub start_line: u32,
    pub end_line: u32,
    pub signature: Option<String>,
    pub docstring: Option<String>,
    pub is_exported: bool,
    pub is_async: bool,
}

const NODE_SELECT: &str = "SELECT id, COALESCE(kind,''), COALESCE(name,''), COALESCE(qualified_name,''), \
    COALESCE(file_path,''), COALESCE(language,''), COALESCE(start_line,1), COALESCE(end_line,1), \
    signature, docstring, COALESCE(is_exported,0), COALESCE(is_async,0) FROM nodes";

fn row_to_node(row: &rusqlite::Row<'_>) -> rusqlite::Result<NodeRow> {
    let start: i64 = row.get(6)?;
    let end: i64 = row.get(7)?;
    let exported: i64 = row.get(10)?;
    let is_async: i64 = row.get(11)?;
    Ok(NodeRow {
        id: row.get(0)?,
        kind: row.get(1)?,
        name: row.get(2)?,
        qualified_name: row.get(3)?,
        file_path: row.get(4)?,
        language: row.get(5)?,
        start_line: start.max(0) as u32,
        end_line: end.max(0) as u32,
        signature: row.get::<_, Option<String>>(8)?,
        docstring: row.get::<_, Option<String>>(9)?,
        is_exported: exported != 0,
        is_async: is_async != 0,
    })
}

/// Look up a node row; returns `None` when the table or row is missing.
pub fn get_node_row(conn: &Connection, node_id: &str) -> Option<NodeRow> {
    if !table_exists(conn, "nodes") {
        return None;
    }
    let sql = format!("{NODE_SELECT} WHERE id = ?1");
    conn.query_row(&sql, params![node_id], row_to_node)
        .optional()
        .ok()
        .flatten()
}

fn read_file_lines(root: &Path, rel_path: &str) -> Option<Vec<String>> {
    let path = root.join(rel_path);
    let bytes = std::fs::read(path).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    Some(text.lines().map(|l| l.to_string()).collect())
}

/// Paths + content hashes from `files` inside the normalized folder, unsorted; empty if the
/// `files` table does not exist.
fn folder_file_rows(conn: &Connection, normalized_folder: &str) -> Vec<(String, String)> {
    let mut rows = Vec::new();
    if !table_exists(conn, "files") {
        return rows;
    }
    let Ok(mut stmt) = conn.prepare("SELECT path, COALESCE(content_hash,'') FROM files") else {
        return rows;
    };
    let Ok(iter) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
    else {
        return rows;
    };
    for (path, hash) in iter.flatten() {
        let norm = path.replace('\\', "/");
        if file_in_folder(&norm, normalized_folder) {
            rows.push((norm, hash));
        }
    }
    rows
}

/// Sorted relative paths of indexed files in `folder` (`"."` = all files).
pub fn folder_files(conn: &Connection, folder: &str) -> Vec<String> {
    let folder = normalize_folder(folder);
    let mut files: Vec<String> = folder_file_rows(conn, &folder)
        .into_iter()
        .map(|(p, _)| p)
        .collect();
    files.sort();
    files
}

/// True when the folder has at least one indexed file.
pub fn folder_exists(conn: &Connection, folder: &str) -> bool {
    let folder = normalize_folder(folder);
    !folder_file_rows(conn, &folder).is_empty()
}

// ---------------------------------------------------------------------------
// Content hashes (freshness)
// ---------------------------------------------------------------------------

/// sha256 hex of the node's source slice: lines `start_line..=end_line` (1-based, inclusive) of
/// `file_path` under `root`, joined with `\n`.
///
/// Graceful: if the nodes table, the node row, the file or the line range is missing, returns the
/// sha256 of the empty string (so any previously stored annotation becomes stale).
pub fn node_content_hash(conn: &Connection, root: &Path, node_id: &str) -> Result<String> {
    let Some(node) = get_node_row(conn, node_id) else {
        return Ok(sha256_hex(b""));
    };
    let Some(lines) = read_file_lines(root, &node.file_path) else {
        return Ok(sha256_hex(b""));
    };
    let start = node.start_line.max(1) as usize;
    if start > lines.len() {
        return Ok(sha256_hex(b""));
    }
    let end = (node.end_line as usize).max(start).min(lines.len());
    let slice = lines[start - 1..end].join("\n");
    Ok(sha256_hex(slice.as_bytes()))
}

/// sha256 hex over the sorted `(path, content_hash)` rows of `files` inside `folder`
/// (`"."` = all files). Hash input: `path \0 content_hash \n` per row.
pub fn folder_content_hash(conn: &Connection, folder: &str) -> Result<String> {
    let folder = normalize_folder(folder);
    let mut rows = folder_file_rows(conn, &folder);
    rows.sort();
    let mut hasher = Sha256::new();
    for (path, hash) in &rows {
        hasher.update(path.as_bytes());
        hasher.update(b"\0");
        hasher.update(hash.as_bytes());
        hasher.update(b"\n");
    }
    Ok(hex::encode(hasher.finalize()))
}

// ---------------------------------------------------------------------------
// Node context
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct NodeContext {
    pub text: String,
    pub id: String,
    pub kind: String,
    pub name: String,
    pub qualified_name: String,
    pub file_path: String,
    pub start_line: u32,
    pub end_line: u32,
}

fn code_fence(body: &str) -> String {
    // Use a fence longer than any backtick run inside the body.
    let mut max_run = 0usize;
    let mut cur = 0usize;
    for ch in body.chars() {
        if ch == '`' {
            cur += 1;
            max_run = max_run.max(cur);
        } else {
            cur = 0;
        }
    }
    let fence = "`".repeat((max_run + 1).max(3));
    format!("{fence}\n{body}\n{fence}")
}

#[derive(Debug, Clone)]
struct EdgeRow {
    kind: String,
    neighbor_id: String,
    neighbor_kind: String,
    neighbor_name: String,
    file_path: String,
    start_line: u32,
    signature: Option<String>,
}

fn direct_edges(conn: &Connection, node_id: &str) -> (Vec<EdgeRow>, Vec<EdgeRow>) {
    let mut outgoing = Vec::new();
    let mut incoming = Vec::new();
    if !table_exists(conn, "edges") || !table_exists(conn, "nodes") {
        return (outgoing, incoming);
    }
    let map = |row: &rusqlite::Row<'_>| -> rusqlite::Result<EdgeRow> {
        let line: i64 = row.get(5)?;
        Ok(EdgeRow {
            kind: row.get(0)?,
            neighbor_id: row.get(1)?,
            neighbor_kind: row.get(2)?,
            neighbor_name: row.get(3)?,
            file_path: row.get(4)?,
            start_line: line.max(0) as u32,
            signature: row.get::<_, Option<String>>(6)?,
        })
    };
    let out_sql = "SELECT e.kind, n.id, COALESCE(n.kind,''), COALESCE(n.name,''), \
        COALESCE(n.file_path,''), COALESCE(n.start_line,1), n.signature \
        FROM edges e JOIN nodes n ON n.id = e.target \
        WHERE e.source = ?1 AND e.kind != 'contains' \
        ORDER BY e.kind, n.file_path, n.start_line";
    if let Ok(mut stmt) = conn.prepare(out_sql) {
        if let Ok(rows) = stmt.query_map(params![node_id], map) {
            outgoing = rows.flatten().collect();
        }
    }
    let in_sql = "SELECT e.kind, n.id, COALESCE(n.kind,''), COALESCE(n.name,''), \
        COALESCE(n.file_path,''), COALESCE(n.start_line,1), n.signature \
        FROM edges e JOIN nodes n ON n.id = e.source \
        WHERE e.target = ?1 AND e.kind != 'contains' \
        ORDER BY e.kind, n.file_path, n.start_line";
    if let Ok(mut stmt) = conn.prepare(in_sql) {
        if let Ok(rows) = stmt.query_map(params![node_id], map) {
            incoming = rows.flatten().collect();
        }
    }
    (outgoing, incoming)
}

fn format_neighbor(edge: &EdgeRow, annotation: Option<&str>) -> String {
    let mut line = format!(
        "- {} `{}` — {}:{}",
        edge.neighbor_kind, edge.neighbor_name, edge.file_path, edge.start_line
    );
    if let Some(a) = annotation {
        line.push_str(&format!(" ({a})"));
    }
    if let Some(sig) = edge.signature.as_deref().map(one_line).filter(|s| !s.is_empty()) {
        line.push_str(&format!(" — `{}`", truncate_chars(&sig, 140)));
    }
    line
}

struct Group {
    title: &'static str,
    items: Vec<String>,
    total: usize,
    seen: HashSet<String>,
}

impl Group {
    fn new(title: &'static str) -> Self {
        Group {
            title,
            items: Vec::new(),
            total: 0,
            seen: HashSet::new(),
        }
    }

    fn push(&mut self, edge: &EdgeRow, annotation: Option<&str>) {
        let key = format!("{}|{}", edge.neighbor_id, annotation.unwrap_or(""));
        if !self.seen.insert(key) {
            return;
        }
        self.total += 1;
        if self.items.len() < MAX_NEIGHBORS_PER_GROUP {
            self.items.push(format_neighbor(edge, annotation));
        }
    }
}

fn siblings_of(conn: &Connection, node: &NodeRow) -> Vec<String> {
    if !table_exists(conn, "nodes") {
        return Vec::new();
    }
    let mut out: Vec<String> = Vec::new();
    // Preferred: symbols contained by the file node (top-level symbols).
    let mut from_contains = Vec::new();
    if table_exists(conn, "edges") {
        let sql = "SELECT n.kind, n.name, n.file_path, n.start_line, n.signature \
            FROM edges e \
            JOIN nodes f ON f.id = e.source \
            JOIN nodes n ON n.id = e.target \
            WHERE e.kind = 'contains' AND f.kind = 'file' AND f.file_path = ?1 \
              AND n.id != ?2 AND n.kind != 'file' \
            ORDER BY n.start_line LIMIT ?3";
        if let Ok(mut stmt) = conn.prepare(sql) {
            if let Ok(rows) = stmt.query_map(
                params![node.file_path, node.id, MAX_SIBLINGS as i64],
                |row| {
                    let kind: String = row.get(0)?;
                    let name: String = row.get(1)?;
                    let file: String = row.get(2)?;
                    let line: i64 = row.get(3)?;
                    let sig: Option<String> = row.get(4)?;
                    Ok((kind, name, file, line.max(0) as u32, sig))
                },
            ) {
                from_contains = rows.flatten().collect();
            }
        }
    }
    let rows: Vec<(String, String, String, u32, Option<String>)> = if from_contains.is_empty() {
        // Fallback (no contains edges recorded): any non-file symbols in the same file.
        let sql = "SELECT kind, name, file_path, start_line, signature FROM nodes \
            WHERE file_path = ?1 AND id != ?2 AND kind != 'file' \
            ORDER BY start_line LIMIT ?3";
        let mut fallback = Vec::new();
        if let Ok(mut stmt) = conn.prepare(sql) {
            if let Ok(rows) = stmt.query_map(
                params![node.file_path, node.id, MAX_SIBLINGS as i64],
                |row| {
                    let kind: String = row.get(0)?;
                    let name: String = row.get(1)?;
                    let file: String = row.get(2)?;
                    let line: i64 = row.get(3)?;
                    let sig: Option<String> = row.get(4)?;
                    Ok((kind, name, file, line.max(0) as u32, sig))
                },
            ) {
                fallback = rows.flatten().collect();
            }
        }
        fallback
    } else {
        from_contains
    };
    for (kind, name, file, line, sig) in rows {
        let mut item = format!("- {kind} `{name}` — {file}:{line}");
        if let Some(sig) = sig.as_deref().map(one_line).filter(|s| !s.is_empty()) {
            item.push_str(&format!(" — `{}`", truncate_chars(&sig, 120)));
        }
        out.push(item);
    }
    out
}

/// Build compact grounding context for a graph node: header (kind/name/qualified name/signature/
/// docstring/location), the node's source (clamped), direct non-`contains` edges grouped into
/// callers / callees / instantiates / extends / implements / references, and sibling top-level
/// symbols in the same file.
pub fn build_node_context(conn: &Connection, root: &Path, node_id: &str) -> Result<NodeContext> {
    let Some(node) = get_node_row(conn, node_id) else {
        bail!("node `{node_id}` not found in index");
    };

    let mut out = String::new();
    let mut flags: Vec<&str> = Vec::new();
    if node.is_exported {
        flags.push("exported");
    }
    if node.is_async {
        flags.push("async");
    }
    let flag_suffix = if flags.is_empty() {
        String::new()
    } else {
        format!(" · {}", flags.join(", "))
    };
    let qname = if node.qualified_name.is_empty() || node.qualified_name == node.name {
        String::new()
    } else {
        format!(" (qualified name `{}`)", node.qualified_name)
    };
    let lang = if node.language.is_empty() {
        String::new()
    } else {
        format!(" · {}", node.language)
    };
    let end_line = node.end_line.max(node.start_line);
    out.push_str(&format!("Target: {} `{}`{}\n", node.kind, node.name, qname));
    out.push_str(&format!(
        "Location: {}:{}-{}{}{}\n",
        node.file_path, node.start_line, end_line, lang, flag_suffix
    ));
    if let Some(sig) = node.signature.as_deref().map(one_line).filter(|s| !s.is_empty()) {
        out.push_str(&format!("Signature: {}\n", truncate_chars(&sig, 400)));
    }
    if let Some(doc) = node.docstring.as_deref().map(one_line).filter(|s| !s.is_empty()) {
        out.push_str(&format!("Docstring: {}\n", truncate_chars(&doc, 400)));
    }

    // Source code (clamped by lines and characters).
    out.push_str("\n## Source\n");
    match read_file_lines(root, &node.file_path) {
        Some(lines) => {
            let start = node.start_line.max(1) as usize;
            if start > lines.len() {
                out.push_str("(the node's line range is outside the indexed file)\n");
            } else {
                let end = (end_line as usize).max(start).min(lines.len());
                let total = end - start + 1;
                let take = total.min(MAX_SOURCE_LINES);
                let mut body = lines[start - 1..start - 1 + take].join("\n");
                if total > take {
                    body.push_str(&format!("\n… ({} more lines omitted)", total - take));
                }
                if body.chars().count() > MAX_SOURCE_CHARS {
                    body = truncate_chars(&body, MAX_SOURCE_CHARS);
                    body.push_str("\n… (truncated)");
                }
                out.push_str(&format!("{}:{}-{}\n", node.file_path, start, end));
                out.push_str(&code_fence(&body));
                out.push('\n');
            }
        }
        None => {
            out.push_str(&format!(
                "(source file `{}` is not readable under the project root)\n",
                node.file_path
            ));
        }
    }

    // Direct edges grouped by relation.
    let (outgoing, incoming) = direct_edges(conn, node_id);
    let mut callers = Group::new("Callers (these call or instantiate this target)");
    let mut callees = Group::new("Callees (this target calls)");
    let mut instantiates = Group::new("Instantiates (this target creates)");
    let mut extends_out = Group::new("Extends / implements (outgoing)");
    let mut extends_in = Group::new("Extended / implemented by (incoming)");
    let mut refs_out = Group::new("Other outgoing references / imports / exports");
    let mut refs_in = Group::new("Other incoming references / imports / exports");

    for e in &outgoing {
        match e.kind.as_str() {
            "calls" => callees.push(e, None),
            "instantiates" => instantiates.push(e, None),
            "extends" => extends_out.push(e, Some("extends")),
            "implements" => extends_out.push(e, Some("implements")),
            other => refs_out.push(e, Some(other)),
        }
    }
    for e in &incoming {
        match e.kind.as_str() {
            "calls" => callers.push(e, None),
            "instantiates" => callers.push(e, Some("instantiates")),
            "extends" => extends_in.push(e, Some("extends this")),
            "implements" => extends_in.push(e, Some("implements this")),
            other => refs_in.push(e, Some(other)),
        }
    }

    let groups = [
        &callers,
        &callees,
        &instantiates,
        &extends_out,
        &extends_in,
        &refs_out,
        &refs_in,
    ];
    out.push_str("\n## Direct edges\n");
    let mut any_edges = false;
    for group in groups {
        if group.items.is_empty() {
            continue;
        }
        any_edges = true;
        out.push_str(&format!("### {}\n", group.title));
        for item in &group.items {
            out.push_str(item);
            out.push('\n');
        }
        if group.total > group.items.len() {
            out.push_str(&format!(
                "- … and {} more\n",
                group.total - group.items.len()
            ));
        }
    }
    if !any_edges {
        out.push_str("No direct call/extends/implements/reference edges recorded for this symbol.\n");
    }

    // Sibling top-level symbols in the same file.
    let siblings = siblings_of(conn, &node);
    if !siblings.is_empty() {
        out.push_str(&format!("\n## Other symbols in {}\n", node.file_path));
        for s in siblings {
            out.push_str(&s);
            out.push('\n');
        }
    }

    Ok(NodeContext {
        text: out,
        id: node.id,
        kind: node.kind,
        name: node.name,
        qualified_name: node.qualified_name,
        file_path: node.file_path,
        start_line: node.start_line,
        end_line,
    })
}

// ---------------------------------------------------------------------------
// Auxiliary node context (symbol the user is currently viewing)
// ---------------------------------------------------------------------------

const AUX_NODE_MAX_LINES: usize = 80;
const AUX_NODE_MAX_CHARS: usize = 6_000;

/// Compact context for another node the user is looking at while asking a follow-up
/// question: `<name> (<kind>, <file>:<line>)`, its signature, and a source excerpt capped at
/// ~80 lines / 6000 characters. Returns `None` when the node does not exist.
pub fn build_other_node_context(conn: &Connection, root: &Path, node_id: &str) -> Option<String> {
    let node = get_node_row(conn, node_id)?;
    let mut out = String::new();
    out.push_str(&format!(
        "{} ({}, {}:{})\n",
        node.name, node.kind, node.file_path, node.start_line
    ));
    if let Some(sig) = node
        .signature
        .as_deref()
        .map(one_line)
        .filter(|s| !s.is_empty())
    {
        out.push_str(&format!("Signature: {}\n", truncate_chars(&sig, 400)));
    }
    let end_line = node.end_line.max(node.start_line);
    match read_file_lines(root, &node.file_path) {
        Some(lines) => {
            let start = node.start_line.max(1) as usize;
            if start > lines.len() {
                out.push_str("Source: (the node's line range is outside the indexed file)\n");
            } else {
                let end = (end_line as usize).max(start).min(lines.len());
                let total = end - start + 1;
                let take = total.min(AUX_NODE_MAX_LINES);
                let mut body = lines[start - 1..start - 1 + take].join("\n");
                if total > take {
                    body.push_str(&format!("\n… ({} more lines omitted)", total - take));
                }
                if body.chars().count() > AUX_NODE_MAX_CHARS {
                    body = truncate_chars(&body, AUX_NODE_MAX_CHARS);
                }
                out.push_str(&format!(
                    "Source ({}:{}-{}):\n{}\n",
                    node.file_path,
                    start,
                    end,
                    code_fence(&body)
                ));
            }
        }
        None => out.push_str("Source: (source file is not readable under the project root)\n"),
    }
    Some(out)
}

// ---------------------------------------------------------------------------
// Folder context
// ---------------------------------------------------------------------------

fn descendant_folder(target: &str, folder: &str) -> bool {
    let t = normalize_folder(target);
    if folder == "." {
        t != "."
    } else {
        t.starts_with(folder) && t.as_bytes().get(folder.len()) == Some(&b'/')
    }
}

/// other folder -> (total edges, kind -> count)
type FolderDeps = HashMap<String, (usize, HashMap<String, usize>)>;

fn render_cross_deps(out: &mut String, title: &str, map: &FolderDeps) {
    out.push_str(&format!("### {}\n", title));
    if map.is_empty() {
        out.push_str("- (none)\n");
        return;
    }
    let mut entries: Vec<_> = map.iter().collect();
    entries.sort_by(|a, b| b.1 .0.cmp(&a.1 .0).then_with(|| a.0.cmp(b.0)));
    for (folder, (total, kinds)) in entries.iter().copied().take(MAX_CROSS_DEPS) {
        let mut kind_counts: Vec<(&String, &usize)> = kinds.iter().collect();
        kind_counts.sort_by(|a, b| b.1.cmp(a.1).then_with(|| a.0.cmp(b.0)));
        let kinds_str = kind_counts
            .iter()
            .map(|(k, n)| format!("{k} {n}"))
            .collect::<Vec<_>>()
            .join(", ");
        let noun = if *total == 1 { "edge" } else { "edges" };
        out.push_str(&format!("- `{folder}`: {total} {noun} ({kinds_str})\n"));
    }
    if entries.len() > MAX_CROSS_DEPS {
        out.push_str(&format!(
            "- … and {} more folders\n",
            entries.len() - MAX_CROSS_DEPS
        ));
    }
}

/// Build compact grounding context for a folder target: path, files (capped), top-level symbols
/// with signatures (capped), cross-folder dependency summary aggregated from graph edges, and
/// purposes of fresh child-folder briefs (if any).
pub fn build_folder_context(conn: &Connection, _root: &Path, folder: &str) -> Result<String> {
    let folder = normalize_folder(folder);
    let files = folder_files(conn, &folder);
    if files.is_empty() {
        bail!("folder `{folder}` has no indexed files");
    }

    let mut out = String::new();
    out.push_str(&format!(
        "Target: folder `{folder}`{}\n",
        if folder == "." { " (project root)" } else { "" }
    ));
    out.push_str(&format!("Files: {} indexed\n", files.len()));

    out.push_str(&format!("\n## Files ({} total)\n", files.len()));
    for f in files.iter().take(MAX_FOLDER_FILES) {
        out.push_str(&format!("- {f}\n"));
    }
    if files.len() > MAX_FOLDER_FILES {
        out.push_str(&format!(
            "- … and {} more files\n",
            files.len() - MAX_FOLDER_FILES
        ));
    }

    // Top-level symbols in the folder.
    out.push_str("\n## Top-level symbols\n");
    if !table_exists(conn, "nodes") {
        out.push_str("(graph symbols are not available)\n");
    } else {
        let sql = "SELECT file_path, kind, name, start_line, signature FROM nodes \
            WHERE kind NOT IN ('file','method','property','field') \
            ORDER BY file_path, start_line";
        let mut symbols: Vec<String> = Vec::new();
        let mut total = 0usize;
        if let Ok(mut stmt) = conn.prepare(sql) {
            if let Ok(rows) = stmt.query_map([], |row| {
                let file: String = row.get(0)?;
                let kind: String = row.get(1)?;
                let name: String = row.get(2)?;
                let line: i64 = row.get(3)?;
                let sig: Option<String> = row.get(4)?;
                Ok((file, kind, name, line.max(0) as u32, sig))
            }) {
                for (file, kind, name, line, sig) in rows.flatten() {
                    let file_norm = file.replace('\\', "/");
                    if !file_in_folder(&file_norm, &folder) {
                        continue;
                    }
                    total += 1;
                    if symbols.len() >= MAX_FOLDER_SYMBOLS {
                        continue;
                    }
                    let mut item = format!("- {kind} `{name}` — {file_norm}:{line}");
                    if let Some(sig) = sig.as_deref().map(one_line).filter(|s| !s.is_empty()) {
                        item.push_str(&format!(" — `{}`", truncate_chars(&sig, 140)));
                    }
                    symbols.push(item);
                }
            }
        }
        if symbols.is_empty() {
            out.push_str("(no top-level symbols recorded)\n");
        } else {
            for s in &symbols {
                out.push_str(s);
                out.push('\n');
            }
            if total > symbols.len() {
                out.push_str(&format!("- … and {} more symbols\n", total - symbols.len()));
            }
        }
    }

    // Cross-folder dependencies from non-contains edges between symbols.
    out.push_str("\n## Cross-folder dependencies\n");
    let mut outgoing = FolderDeps::new();
    let mut incoming = FolderDeps::new();
    if table_exists(conn, "edges") && table_exists(conn, "nodes") {
        let sql = "SELECT e.kind, s.file_path, t.file_path \
            FROM edges e \
            JOIN nodes s ON s.id = e.source \
            JOIN nodes t ON t.id = e.target \
            WHERE e.kind != 'contains'";
        if let Ok(mut stmt) = conn.prepare(sql) {
            if let Ok(rows) = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            }) {
                for (kind, src, tgt) in rows.flatten() {
                    let src_in = file_in_folder(&src.replace('\\', "/"), &folder);
                    let tgt_in = file_in_folder(&tgt.replace('\\', "/"), &folder);
                    if src_in && !tgt_in {
                        let other = folder_of(&tgt.replace('\\', "/"));
                        let entry = outgoing.entry(other).or_default();
                        entry.0 += 1;
                        *entry.1.entry(kind).or_insert(0) += 1;
                    } else if !src_in && tgt_in {
                        let other = folder_of(&src.replace('\\', "/"));
                        let entry = incoming.entry(other).or_default();
                        entry.0 += 1;
                        *entry.1.entry(kind).or_insert(0) += 1;
                    }
                }
            }
        }
    }
    render_cross_deps(
        &mut out,
        "Outgoing (symbols in this folder → symbols elsewhere)",
        &outgoing,
    );
    render_cross_deps(
        &mut out,
        "Incoming (symbols elsewhere → symbols in this folder)",
        &incoming,
    );

    // Purposes of fresh child-folder briefs, one line each.
    if table_exists(conn, "annotations") {
        let mut child_lines: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let sql = "SELECT target_id, content_hash, payload FROM annotations \
            WHERE target_kind = 'folder' AND target_id != ?1 \
            ORDER BY created_at DESC, rowid DESC";
        if let Ok(mut stmt) = conn.prepare(sql) {
            if let Ok(rows) = stmt.query_map(params![folder], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            }) {
                for (target, hash, payload) in rows.flatten() {
                    if child_lines.len() >= MAX_CHILD_BRIEFS {
                        break;
                    }
                    if !descendant_folder(&target, &folder) || !seen.insert(target.clone()) {
                        continue;
                    }
                    let current = folder_content_hash(conn, &target).unwrap_or_default();
                    if current != hash {
                        continue;
                    }
                    let brief: Brief = serde_json::from_str(&payload)
                        .unwrap_or_else(|_| crate::brief::parse_brief(&payload));
                    let purpose = brief
                        .purpose
                        .lines()
                        .map(str::trim)
                        .find(|l| !l.is_empty())
                        .unwrap_or("");
                    if purpose.is_empty() {
                        continue;
                    }
                    child_lines.push(format!(
                        "- `{}`: {}",
                        normalize_folder(&target),
                        truncate_chars(purpose, 160)
                    ));
                }
            }
        }
        if !child_lines.is_empty() {
            out.push_str("\n## Existing fresh briefs for sub-folders\n");
            for l in child_lines {
                out.push_str(&l);
                out.push('\n');
            }
        }
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::open_db;

    fn setup_graph(root: &Path, db: &Path, node_id_override: Option<&str>) {
        let conn = open_db(db).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS files (
                path TEXT PRIMARY KEY, content_hash TEXT, language TEXT, size INTEGER,
                modified_at INTEGER, indexed_at INTEGER, node_count INTEGER
            );
            CREATE TABLE IF NOT EXISTS nodes (
                id TEXT PRIMARY KEY, kind TEXT, name TEXT, qualified_name TEXT, file_path TEXT,
                language TEXT, start_line INTEGER, end_line INTEGER, start_col INTEGER,
                end_col INTEGER, signature TEXT, docstring TEXT, visibility TEXT,
                is_exported INTEGER, is_async INTEGER, updated_at INTEGER
            );
            CREATE TABLE IF NOT EXISTS edges (
                id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT, target TEXT, kind TEXT,
                line INTEGER, col INTEGER, confidence REAL DEFAULT 1.0,
                provenance TEXT DEFAULT 'tree-sitter', metadata TEXT
            );
            "#,
        )
        .unwrap();
        let _ = node_id_override;

        std::fs::create_dir_all(root.join("src/nested")).unwrap();
        std::fs::create_dir_all(root.join("lib")).unwrap();
        std::fs::write(
            root.join("src/math.ts"),
            "import { helper } from './util';\n\nexport function add(a: number, b: number): number {\n  return helper(a) + b;\n}\n\nexport function unused(): void {}\n",
        )
        .unwrap();
        std::fs::write(
            root.join("src/util.ts"),
            "export interface Thing { id: string }\nexport function helper(x: number): number {\n  return x * 2;\n}\n",
        )
        .unwrap();
        std::fs::write(root.join("src/nested/deep.ts"), "export function deep(): number {\n  return 1;\n}\n").unwrap();
        std::fs::write(root.join("lib/extra.ts"), "export const K = 1;\n").unwrap();

        conn.execute_batch(
            r#"
            DELETE FROM edges; DELETE FROM nodes; DELETE FROM files;
            INSERT INTO files VALUES ('src/math.ts','h-math','typescript',200,0,0,2);
            INSERT INTO files VALUES ('src/util.ts','h-util','typescript',60,0,0,2);
            INSERT INTO files VALUES ('src/nested/deep.ts','h-deep','typescript',40,0,0,1);
            INSERT INTO files VALUES ('lib/extra.ts','h-extra','typescript',20,0,0,4);
            INSERT INTO files VALUES ('README.md','h-readme','markdown',10,0,0,0);

            INSERT INTO nodes VALUES ('file:math','file','math.ts','src/math.ts','src/math.ts','typescript',1,7,1,1,NULL,NULL,NULL,0,0,1);
            INSERT INTO nodes VALUES ('fn:add','function','add','add','src/math.ts','typescript',3,5,1,1,'export function add(a: number, b: number): number','Adds two numbers.','export',1,0,1);
            INSERT INTO nodes VALUES ('fn:unused','function','unused','unused','src/math.ts','typescript',7,7,1,1,'export function unused(): void',NULL,'export',1,0,1);
            INSERT INTO nodes VALUES ('file:util','file','util.ts','src/util.ts','src/util.ts','typescript',1,4,1,1,NULL,NULL,NULL,0,0,1);
            INSERT INTO nodes VALUES ('iface:Thing','interface','Thing','Thing','src/util.ts','typescript',1,1,1,1,'export interface Thing','A thing.','export',1,0,1);
            INSERT INTO nodes VALUES ('fn:helper','function','helper','helper','src/util.ts','typescript',2,4,1,1,'export function helper(x: number): number','Doubles x.','export',1,0,1);
            INSERT INTO nodes VALUES ('file:deep','file','deep.ts','src/nested/deep.ts','src/nested/deep.ts','typescript',1,3,1,1,NULL,NULL,NULL,0,0,1);
            INSERT INTO nodes VALUES ('fn:deep','function','deep','deep','src/nested/deep.ts','typescript',1,3,1,1,'export function deep(): number',NULL,'export',1,0,1);
            INSERT INTO nodes VALUES ('file:extra','file','extra.ts','lib/extra.ts','lib/extra.ts','typescript',1,1,1,1,NULL,NULL,NULL,0,0,1);
            INSERT INTO nodes VALUES ('const:K','constant','K','K','lib/extra.ts','typescript',1,1,1,1,'export const K = 1',NULL,'export',1,0,1);
            INSERT INTO nodes VALUES ('class:Base','class','Base','Base','lib/extra.ts','typescript',1,1,1,1,'class Base','Base class',NULL,1,0,1);
            INSERT INTO nodes VALUES ('fn:caller','function','caller','caller','lib/extra.ts','typescript',2,2,1,1,'function caller()',NULL,NULL,0,0,1);

            INSERT INTO edges (source,target,kind,line,col) VALUES ('file:math','fn:add','contains',3,1);
            INSERT INTO edges (source,target,kind,line,col) VALUES ('file:math','fn:unused','contains',7,1);
            INSERT INTO edges (source,target,kind,line,col) VALUES ('file:util','fn:helper','contains',2,1);
            INSERT INTO edges (source,target,kind,line,col) VALUES ('file:util','iface:Thing','contains',1,1);
            INSERT INTO edges (source,target,kind,line,col) VALUES ('file:extra','const:K','contains',1,1);
            INSERT INTO edges (source,target,kind,line,col) VALUES ('file:extra','class:Base','contains',1,1);
            INSERT INTO edges (source,target,kind,line,col) VALUES ('fn:add','fn:helper','calls',4,10);
            INSERT INTO edges (source,target,kind,line,col) VALUES ('fn:caller','fn:add','calls',2,5);
            INSERT INTO edges (source,target,kind,line,col) VALUES ('fn:helper','fn:add','references',2,3);
            INSERT INTO edges (source,target,kind,line,col) VALUES ('class:Base','const:K','extends',1,1);
            INSERT INTO edges (source,target,kind,line,col) VALUES ('fn:add','class:Base','calls',4,10);
            INSERT INTO edges (source,target,kind,line,col) VALUES ('fn:helper','class:Base','calls',3,10);
            INSERT INTO edges (source,target,kind,line,col) VALUES ('class:Base','iface:Thing','implements',1,20);
            "#,
        )
        .unwrap();
    }

    #[test]
    fn node_hash_is_sha256_of_source_slice() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("proj");
        std::fs::create_dir_all(&root).unwrap();
        let db = tmp.path().join("db.sqlite");
        setup_graph(&root, &db, None);
        let conn = open_db(&db).unwrap();

        // add() spans lines 3..=5 of src/math.ts.
        let expected_src = "export function add(a: number, b: number): number {\n  return helper(a) + b;\n}";
        assert_eq!(node_content_hash(&conn, &root, "fn:add").unwrap(), sha256_hex(expected_src.as_bytes()));

        // Unknown node / missing table are graceful (hash of empty string).
        assert_eq!(node_content_hash(&conn, &root, "nope").unwrap(), sha256_hex(b""));

        // Editing the source changes the hash.
        let p = root.join("src/math.ts");
        let text = std::fs::read_to_string(&p).unwrap().replace("helper(a) + b", "helper(a) + b + 1");
        std::fs::write(&p, text).unwrap();
        assert_ne!(node_content_hash(&conn, &root, "fn:add").unwrap(), sha256_hex(expected_src.as_bytes()));
    }

    #[test]
    fn missing_graph_tables_are_graceful() {
        let tmp = tempfile::tempdir().unwrap();
        let db = tmp.path().join("empty.sqlite");
        let conn = open_db(&db).unwrap();
        assert_eq!(node_content_hash(&conn, &tmp.path(), "x").unwrap(), sha256_hex(b""));
        assert_eq!(folder_content_hash(&conn, "src").unwrap(), sha256_hex(b""));
        assert_eq!(folder_content_hash(&conn, ".").unwrap(), sha256_hex(b""));
        assert!(folder_files(&conn, "src").is_empty());
        assert!(build_node_context(&conn, tmp.path(), "x").is_err());
        assert!(build_folder_context(&conn, tmp.path(), "src").is_err());
    }

    #[test]
    fn folder_hash_uses_sorted_path_hash_pairs() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("proj");
        let db = tmp.path().join("db.sqlite");
        setup_graph(&root, &db, None);
        let conn = open_db(&db).unwrap();

        let files = folder_files(&conn, "src");
        assert_eq!(files, vec!["src/math.ts", "src/nested/deep.ts", "src/util.ts"]);
        assert_eq!(folder_files(&conn, "lib"), vec!["lib/extra.ts"]);
        assert_eq!(folder_files(&conn, "src/nested"), vec!["src/nested/deep.ts"]);
        assert_eq!(folder_files(&conn, ".").len(), 5);

        // Manually compute the expected digest for lib.
        let expected = sha256_hex(b"lib/extra.ts\0h-extra\n");
        assert_eq!(folder_content_hash(&conn, "lib").unwrap(), expected);
        assert_eq!(folder_content_hash(&conn, "./lib/").unwrap(), expected);

        let src_manual = sha256_hex(
            b"src/math.ts\0h-math\nsrc/nested/deep.ts\0h-deep\nsrc/util.ts\0h-util\n",
        );
        let all_manual = sha256_hex(
            b"README.md\0h-readme\nlib/extra.ts\0h-extra\nsrc/math.ts\0h-math\nsrc/nested/deep.ts\0h-deep\nsrc/util.ts\0h-util\n",
        );
        assert_eq!(folder_content_hash(&conn, "src").unwrap(), src_manual);
        assert_eq!(folder_content_hash(&conn, ".").unwrap(), all_manual);

        // Changing a file hash changes the folder hash.
        conn.execute("UPDATE files SET content_hash='changed' WHERE path='src/util.ts'", [])
            .unwrap();
        assert_ne!(folder_content_hash(&conn, "src").unwrap(), src_manual);
    }

    #[test]
    fn node_context_contains_source_edges_and_siblings() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("proj");
        let db = tmp.path().join("db.sqlite");
        setup_graph(&root, &db, None);
        let conn = open_db(&db).unwrap();

        let ctx = build_node_context(&conn, &root, "fn:add").unwrap();
        assert_eq!(ctx.name, "add");
        assert_eq!(ctx.file_path, "src/math.ts");
        assert_eq!((ctx.start_line, ctx.end_line), (3, 5));
        let t = &ctx.text;
        assert!(t.contains("function `add`"), "{t}");
        assert!(t.contains("src/math.ts:3-5"), "{t}");
        assert!(t.contains("export function add(a: number, b: number): number"), "{t}");
        assert!(t.contains("Adds two numbers."), "{t}");
        assert!(t.contains("return helper(a) + b;"), "{t}");
        assert!(t.contains("Callers"), "{t}");
        assert!(t.contains("`caller`"), "{t}");
        assert!(t.contains("Callees"), "{t}");
        assert!(t.contains("`helper`"), "{t}");
        assert!(t.contains("`unused`"), "{t}");
        // contains edges are excluded from edge groups.
        assert!(!t.contains("`math.ts` — src/math.ts:1"), "{t}");
        // incoming references grouped separately
        assert!(t.contains("Other incoming references"), "{t}");
    }

    #[test]
    fn other_node_context_includes_sig_and_source_capped() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("proj");
        let db = tmp.path().join("db.sqlite");
        setup_graph(&root, &db, None);
        let conn = open_db(&db).unwrap();

        let ctx = build_other_node_context(&conn, &root, "fn:add").unwrap();
        assert!(ctx.contains("add (function, src/math.ts:3)"), "{ctx}");
        assert!(ctx.contains("Signature: export function add(a: number, b: number): number"), "{ctx}");
        assert!(ctx.contains("return helper(a) + b;"), "{ctx}");
        assert!(!ctx.contains("unused"), "only the symbol's own source is included: {ctx}");

        // Missing nodes are ignored silently.
        assert!(build_other_node_context(&conn, &root, "does-not-exist").is_none());

        // Long nodes are capped at 80 lines and 6000 chars.
        let long_src = (1..=200).map(|i| format!("const line_{i} = {i};")).collect::<Vec<_>>().join("\n");
        std::fs::write(root.join("src/big.ts"), &long_src).unwrap();
        conn.execute(
            "INSERT INTO nodes VALUES ('fn:big','function','big','big','src/big.ts','typescript',1,200,1,1,'export function big()','Big.','export',1,0,1)",
            [],
        )
        .unwrap();
        let big = build_other_node_context(&conn, &root, "fn:big").unwrap();
        assert!(big.contains("big (function, src/big.ts:1)"), "{big}");
        assert!(big.contains("more lines omitted"), "{big}");
        assert!(!big.contains("line_81"), "excerpt should stop at 80 lines: {big}");
        assert!(big.contains("line_80"), "{big}");
        // 6000-char cap (plus the small header/fence overhead).
        let excerpt_start = big.find("```").unwrap();
        assert!(big.len() < 7_000, "context too large: {} bytes", big.len());
        assert!(big.chars().count() < 6_500);
        let _ = excerpt_start;
    }

    #[test]
    fn folder_context_aggregates_dependencies_and_child_briefs() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("proj");
        let db = tmp.path().join("db.sqlite");
        setup_graph(&root, &db, None);
        let conn = open_db(&db).unwrap();

        // Store a fresh child-folder brief for src/nested and a stale one for src/stale.
        let brief = Brief {
            purpose: "Small helpers for the library.\nSecond line".into(),
            ..Brief::default()
        };
        let nested_hash = folder_content_hash(&conn, "src/nested").unwrap();
        crate::store::insert_annotation(&conn, "folder", "src/nested", "folder_summary", &nested_hash, &brief, "claude", None).unwrap();
        crate::store::insert_annotation(&conn, "folder", "src/stale", "folder_summary", "bogus-hash", &brief, "claude", None).unwrap();
        // A brief for src itself must never be listed as its own child.
        crate::store::insert_annotation(&conn, "folder", "src", "folder_summary", &folder_content_hash(&conn, "src").unwrap(), &brief, "claude", None).unwrap();

        let text = build_folder_context(&conn, &root, "src").unwrap();
        assert!(text.contains("folder `src`"), "{text}");
        assert!(text.contains("src/math.ts"), "{text}");
        assert!(text.contains("src/util.ts"), "{text}");
        assert!(text.contains("src/nested/deep.ts"), "{text}");
        assert!(text.contains("function `add`"), "{text}");
        assert!(text.contains("function `helper`"), "{text}");
        assert!(text.contains("Outgoing"), "{text}");
        assert!(text.contains("Incoming"), "{text}");
        // outgoing from src to lib: add/helper -> Base (2 calls)
        assert!(text.contains("`lib`: 2 edges (calls 2)"), "{text}");
        // incoming into src from lib: caller -> add (calls), Base -> Thing (implements)
        assert!(text.contains("`lib`: 2 edges (calls 1, implements 1)"), "{text}");
        // fresh child brief purpose included; stale one excluded; self excluded
        assert!(text.contains("- `src/nested`: Small helpers for the library."), "{text}");
        assert!(!text.contains("src/stale"), "{text}");
        assert!(!text.contains("- `src`: Small helpers"), "{text}");
        // Cross-folder edges from src/lib (inside src) are not external to src.
        assert!(!text.contains("`src/lib`:"), "{text}");

        // And the reverse view from lib.
        let lib_text = build_folder_context(&conn, &root, "lib").unwrap();
        assert!(lib_text.contains("`src`: 2 edges (calls 1, implements 1)"), "{lib_text}");
        assert!(lib_text.contains("`src`: 2 edges (calls 2)"), "{lib_text}");
        // lib has no child-folder briefs.
        assert!(!lib_text.contains("Existing fresh briefs"), "{lib_text}");

        // Root folder works too and lists descendants (not itself).
        let root_text = build_folder_context(&conn, &root, ".").unwrap();
        assert!(root_text.contains("project root"), "{root_text}");
        assert!(root_text.contains("- `src/nested`: Small helpers for the library."), "{root_text}");
        assert!(!root_text.contains("- `.`:"), "{root_text}");
        // Everything is inside the root, so there are no cross-folder dependencies.
        assert!(!root_text.contains("`lib`:"), "{root_text}");
    }
}
