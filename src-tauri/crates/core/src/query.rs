//! Read-side queries: stats, search, node detail, source slices, impact,
//! path finding, module map, file tree, content hashing and folder hashing.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fs;
use std::path::Path;

use anyhow::{anyhow, bail, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::indexer::sha256_hex;
use crate::model::*;
use crate::store::{self, NODE_INFO_COLS, NODE_REF_COLS};
use crate::walker;

const EDGE_COLS: &str = "source, target, kind, line, col, confidence, provenance";

/// Maximum number of nodes returned by `get_impact` (excluding the root).
const IMPACT_MAX_NODES: usize = 2000;
/// Maximum number of files listed per module in `get_map`.
const MAP_MAX_FILES_PER_MODULE: usize = 40;
/// Maximum number of representative symbol pairs per module link.
const MAP_MAX_PAIRS: usize = 6;

fn open_db(db_path: &Path) -> Result<Connection> {
    if !db_path.exists() {
        bail!("index database not found: {}", db_path.display());
    }
    store::open(db_path)
}

fn read_edge(row: &Row, offset: usize) -> rusqlite::Result<EdgeInfo> {
    Ok(EdgeInfo {
        source: row.get(offset)?,
        target: row.get(offset + 1)?,
        kind: row.get(offset + 2)?,
        line: row.get::<_, Option<i64>>(offset + 3)?.map(|v| v as u32),
        column: row.get::<_, Option<i64>>(offset + 4)?.map(|v| v as u32),
        confidence: row.get(offset + 5)?,
        provenance: row.get(offset + 6)?,
    })
}

fn prefixed_cols(alias: &str, cols: &str) -> String {
    cols.split(", ")
        .map(|c| format!("{alias}.{c}"))
        .collect::<Vec<_>>()
        .join(", ")
}

fn fetch_node_ref(conn: &Connection, id: &str) -> Result<Option<NodeRef>> {
    let sql = format!("SELECT {NODE_REF_COLS} FROM nodes WHERE id = ?1");
    let node = conn
        .query_row(&sql, params![id], |row| store::read_node_ref(row, 0))
        .optional()?;
    Ok(node)
}

fn require_node_ref(conn: &Connection, id: &str) -> Result<NodeRef> {
    fetch_node_ref(conn, id)?.ok_or_else(|| anyhow!("node not found: {id}"))
}

fn fetch_node_info(conn: &Connection, id: &str) -> Result<Option<NodeInfo>> {
    let sql = format!("SELECT {NODE_INFO_COLS} FROM nodes WHERE id = ?1");
    let node = conn
        .query_row(&sql, params![id], |row| store::read_node_info(row, 0))
        .optional()?;
    Ok(node)
}

fn escape_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if ch == '%' || ch == '_' || ch == '\\' {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

/// Aggregate statistics for the indexed graph.
pub fn get_stats(db_path: &Path) -> Result<GraphStats> {
    let conn = open_db(db_path)?;
    let files: i64 = conn.query_row("SELECT COUNT(*) FROM files", [], |r| r.get(0))?;
    let nodes: i64 = conn.query_row("SELECT COUNT(*) FROM nodes", [], |r| r.get(0))?;
    let edges: i64 = conn.query_row("SELECT COUNT(*) FROM edges", [], |r| r.get(0))?;

    let mut nodes_by_kind = BTreeMap::new();
    {
        let mut stmt = conn.prepare("SELECT kind, COUNT(*) FROM nodes GROUP BY kind ORDER BY kind")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
        for row in rows {
            let (kind, count) = row?;
            nodes_by_kind.insert(kind, count.max(0) as usize);
        }
    }
    let mut edges_by_kind = BTreeMap::new();
    {
        let mut stmt = conn.prepare("SELECT kind, COUNT(*) FROM edges GROUP BY kind ORDER BY kind")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
        for row in rows {
            let (kind, count) = row?;
            edges_by_kind.insert(kind, count.max(0) as usize);
        }
    }
    let last_indexed_at = store::get_meta(&conn, "last_indexed_at")?.and_then(|v| v.parse::<i64>().ok());
    let mut db_size_bytes = fs::metadata(db_path).map(|m| m.len()).unwrap_or(0);
    // Include the WAL sidecar so size reflects uncheckpointed writes.
    let mut wal = db_path.as_os_str().to_os_string();
    wal.push("-wal");
    if let Ok(meta) = fs::metadata(std::path::PathBuf::from(wal)) {
        db_size_bytes += meta.len();
    }
    Ok(GraphStats {
        files: files.max(0) as usize,
        nodes: nodes.max(0) as usize,
        edges: edges.max(0) as usize,
        nodes_by_kind,
        edges_by_kind,
        last_indexed_at,
        db_size_bytes,
    })
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/// Split an identifier into lowercase words on non-alphanumerics and camelCase boundaries.
fn ident_words(name: &str) -> Vec<String> {
    let chars: Vec<char> = name.chars().collect();
    let mut words: Vec<String> = Vec::new();
    let mut cur = String::new();
    for i in 0..chars.len() {
        let c = chars[i];
        if !(c.is_alphanumeric() || c == '$') {
            if !cur.is_empty() {
                words.push(std::mem::take(&mut cur));
            }
            continue;
        }
        if c.is_uppercase() && !cur.is_empty() {
            let prev = chars[i - 1];
            let next_is_lower = chars.get(i + 1).map(|n| n.is_lowercase()).unwrap_or(false);
            if prev.is_lowercase() || prev.is_ascii_digit() || (prev.is_uppercase() && next_is_lower) {
                words.push(std::mem::take(&mut cur));
            }
        }
        for lc in c.to_lowercase() {
            cur.push(lc);
        }
    }
    if !cur.is_empty() {
        words.push(cur);
    }
    words
}

fn score_node(node: &NodeRef, q: &str, q_lower: &str, tokens: &[String], fts_hit: bool) -> f64 {
    let name = node.name.as_str();
    let name_lower = name.to_lowercase();
    let qname_lower = node.qualified_name.to_lowercase();
    let mut score: f64 = 0.0;

    if name == q {
        score += 1000.0;
    } else if name_lower == q_lower {
        score += 900.0;
    } else if name.starts_with(q) {
        score += 800.0;
    } else if name_lower.starts_with(q_lower) {
        score += 700.0;
    } else if name.contains(q) {
        score += 620.0;
    } else if name_lower.contains(q_lower) {
        score += 520.0;
    } else if qname_lower == q_lower {
        score += 450.0;
    } else if qname_lower.starts_with(q_lower) {
        score += 350.0;
    } else if qname_lower.contains(q_lower) {
        score += 250.0;
    } else {
        score += 50.0;
    }

    // Word-boundary bonuses (e.g. "user" is a word inside "getUser" or "user_service").
    let words = ident_words(name);
    if !q_lower.is_empty() {
        if words.iter().any(|w| w == q_lower) {
            score += 150.0;
        } else if words.iter().any(|w| w.starts_with(q_lower)) {
            score += 100.0;
        }
    }
    // Multi-token query: every token present in the name in order-ish.
    if tokens.len() > 1 && tokens.iter().all(|t| name_lower.contains(t)) {
        score += 80.0;
    }
    if fts_hit {
        score += 15.0;
    }
    score
}

/// Full-text + substring search over symbols.
///
/// Uses SQLite FTS5 for token matching (name, qualified name, signature,
/// docstring) and falls back to case-insensitive `LIKE` substring matching so
/// partial camelCase queries such as `"user"` find `"getUser"`. Results are
/// ranked: exact name > prefix > substring > qualified-name match.
pub fn search_nodes(db_path: &Path, query: &str, limit: usize) -> Result<Vec<SearchHit>> {
    let conn = open_db(db_path)?;
    let q = query.trim();
    if q.is_empty() || limit == 0 {
        return Ok(Vec::new());
    }
    let q_lower = q.to_lowercase();
    let tokens: Vec<String> = q_lower
        .split(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$'))
        .filter(|t| !t.is_empty())
        .map(|t| t.to_string())
        .collect();

    let mut candidates: HashMap<String, NodeRef> = HashMap::new();
    let mut fts_ids: HashSet<String> = HashSet::new();

    // 1. FTS5 candidates.
    if !tokens.is_empty() {
        let fts_query = tokens
            .iter()
            .map(|t| format!("\"{}\"*", t.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(" AND ");
        let sql = format!(
            "SELECT {NODE_REF_COLS} FROM nodes WHERE rowid IN (SELECT rowid FROM nodes_fts WHERE nodes_fts MATCH ?1 LIMIT 1000)"
        );
        if let Ok(mut stmt) = conn.prepare(&sql) {
            if let Ok(rows) = stmt.query_map(params![fts_query], |row| store::read_node_ref(row, 0)) {
                for node in rows.flatten() {
                    fts_ids.insert(node.id.clone());
                    candidates.entry(node.id.clone()).or_insert(node);
                }
            }
        }
    }

    // 2. LIKE substring candidates (camelCase / partial matches).
    let like_body = if tokens.is_empty() {
        escape_like(&q_lower)
    } else {
        escape_like(&tokens.join("%"))
    };
    let pattern = format!("%{like_body}%");
    let sql = format!(
        "SELECT {NODE_REF_COLS} FROM nodes
         WHERE name LIKE ?1 ESCAPE '\\' OR qualified_name LIKE ?1 ESCAPE '\\'
         ORDER BY name COLLATE NOCASE, file_path, start_line, id
         LIMIT 3000"
    );
    {
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params![pattern], |row| store::read_node_ref(row, 0))?;
        for node in rows.flatten() {
            candidates.entry(node.id.clone()).or_insert(node);
        }
    }

    let mut hits: Vec<SearchHit> = candidates
        .into_values()
        .map(|node| {
            let fts_hit = fts_ids.contains(&node.id);
            let score = score_node(&node, q, &q_lower, &tokens, fts_hit);
            SearchHit { node, score }
        })
        .collect();

    hits.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.node.name.to_lowercase().cmp(&b.node.name.to_lowercase()))
            .then_with(|| a.node.name.cmp(&b.node.name))
            .then_with(|| a.node.file_path.cmp(&b.node.file_path))
            .then_with(|| a.node.start_line.cmp(&b.node.start_line))
            .then_with(|| a.node.id.cmp(&b.node.id))
    });
    hits.truncate(limit);
    Ok(hits)
}

// ---------------------------------------------------------------------------
// Node detail
// ---------------------------------------------------------------------------

fn related_edges(conn: &Connection, id: &str, incoming: bool) -> Result<Vec<RelatedEdge>> {
    let edge_cols = prefixed_cols("e", EDGE_COLS);
    let cols = prefixed_cols("n", NODE_REF_COLS);
    let sql = if incoming {
        format!(
            "SELECT {edge_cols}, {cols} FROM edges e JOIN nodes n ON n.id = e.source
             WHERE e.target = ?1
             ORDER BY e.kind, n.file_path, n.start_line, n.name, e.id"
        )
    } else {
        format!(
            "SELECT {edge_cols}, {cols} FROM edges e JOIN nodes n ON n.id = e.target
             WHERE e.source = ?1
             ORDER BY e.kind, n.file_path, n.start_line, n.name, e.id"
        )
    };
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![id], |row| {
        Ok(RelatedEdge {
            edge: read_edge(row, 0)?,
            node: store::read_node_ref(row, 7)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// Full node detail with source slice and all incoming/outgoing edges.
///
/// `incoming` contains every edge pointing at the node (contains, exports,
/// calls, ...) paired with the source node; `outgoing` mirrors that for edges
/// leaving the node. Callers that only want semantic relations should filter
/// out `contains` / `exports` by `edge.kind`.
pub fn get_node(db_path: &Path, root: &Path, id: &str) -> Result<NodeDetail> {
    let conn = open_db(db_path)?;
    let node = fetch_node_info(&conn, id)?.ok_or_else(|| anyhow!("node not found: {id}"))?;
    let file_node_id: Option<String> = conn
        .query_row(
            "SELECT id FROM nodes WHERE file_path = ?1 AND kind = 'file' LIMIT 1",
            params![node.file_path],
            |r| r.get(0),
        )
        .optional()?;
    let code = read_project_text(root, &node.file_path)
        .ok()
        .and_then(|content| slice_source_lines(&content, node.start_line, node.end_line))
        .unwrap_or_default();
    let incoming = related_edges(&conn, id, true)?;
    let outgoing = related_edges(&conn, id, false)?;
    Ok(NodeDetail {
        node,
        code,
        file_node_id,
        incoming,
        outgoing,
    })
}

/// Fetch compact node refs for the given ids (input order preserved, missing ids skipped).
pub fn get_nodes_by_ids(db_path: &Path, ids: &[String]) -> Result<Vec<NodeRef>> {
    let conn = open_db(db_path)?;
    let mut out = Vec::new();
    for id in ids {
        if let Some(node) = fetch_node_ref(&conn, id)? {
            out.push(node);
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Source access
// ---------------------------------------------------------------------------

/// Normalize and validate a project-relative path (no absolute paths, no `..`).
fn sanitize_rel_path(rel_path: &str) -> Result<String> {
    if rel_path.trim().is_empty() {
        bail!("empty path");
    }
    if rel_path.contains('\0') {
        bail!("invalid path");
    }
    let unified = rel_path.replace('\\', "/");
    if unified.starts_with('/') {
        bail!("absolute paths are not allowed: {rel_path}");
    }
    let mut parts: Vec<&str> = Vec::new();
    for seg in unified.split('/') {
        match seg {
            "" | "." => {}
            ".." => bail!("path traversal is not allowed: {rel_path}"),
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        bail!("invalid path: {rel_path}");
    }
    // Reject Windows-style drive prefixes just in case.
    if parts[0].contains(':') {
        bail!("absolute paths are not allowed: {rel_path}");
    }
    Ok(parts.join("/"))
}

fn canonical_file_in_root(root: &Path, rel_path: &str) -> Result<(String, std::path::PathBuf)> {
    let safe = sanitize_rel_path(rel_path)?;
    let root_canon = fs::canonicalize(root)
        .with_context(|| format!("cannot resolve project root {}", root.display()))?;
    let candidate = root.join(&safe);
    let canon = fs::canonicalize(&candidate)
        .with_context(|| format!("file not found: {rel_path}"))?;
    if !canon.starts_with(&root_canon) {
        bail!("path escapes project root: {rel_path}");
    }
    if !canon.is_file() {
        bail!("not a file: {rel_path}");
    }
    Ok((safe, canon))
}

fn read_project_text(root: &Path, rel_path: &str) -> Result<String> {
    let (_, canon) = canonical_file_in_root(root, rel_path)?;
    let bytes = fs::read(&canon).with_context(|| format!("failed to read {}", canon.display()))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Slice lines `start_line..=end_line` (1-based, inclusive) out of `content`.
/// Returns `None` when the content is empty or the range is invalid.
fn slice_source_lines(content: &str, start_line: u32, end_line: u32) -> Option<String> {
    let lines: Vec<&str> = content.lines().collect();
    if lines.is_empty() {
        return Some(String::new());
    }
    let total = lines.len();
    let start = (start_line.max(1) as usize).min(total);
    let end = (end_line.max(start_line.max(1)) as usize).min(total);
    if end < start {
        return Some(String::new());
    }
    Some(lines[start - 1..end].join("\n"))
}

/// Read a source window from disk. Line numbers are 1-based and clamped.
/// Paths are confined to `root` (no absolute paths, `..`, or symlink escapes).
pub fn get_source(
    root: &Path,
    rel_path: &str,
    start: Option<u32>,
    end: Option<u32>,
) -> Result<SourceCode> {
    let (safe, _) = canonical_file_in_root(root, rel_path)?;
    let content = read_project_text(root, rel_path)?;
    let lines: Vec<&str> = if content.is_empty() {
        Vec::new()
    } else {
        content.lines().collect()
    };
    let total = lines.len() as u32;
    let language = walker::language_for_path(&safe).unwrap_or("plaintext").to_string();
    if total == 0 {
        return Ok(SourceCode {
            path: safe,
            content: String::new(),
            language,
            start_line: 1,
            end_line: 0,
            total_lines: 0,
        });
    }
    let s = start.unwrap_or(1).max(1).min(total);
    let mut e = end.unwrap_or(total).min(total);
    if e < s {
        e = s;
    }
    let slice = lines[(s - 1) as usize..e as usize].join("\n");
    Ok(SourceCode {
        path: safe,
        content: slice,
        language,
        start_line: s,
        end_line: e,
        total_lines: total,
    })
}

// ---------------------------------------------------------------------------
// Impact analysis
// ---------------------------------------------------------------------------

/// BFS over incoming or outgoing non-`contains` edges from `id`.
///
/// `depth == 0` falls back to the default depth of 2. `direction` is
/// `"incoming"` (default, who depends on this) or `"outgoing"` (what this
/// depends on). At most 2000 nodes are returned; `truncated` is set when the
/// cap cuts the traversal short.
pub fn get_impact(db_path: &Path, id: &str, depth: usize, direction: &str) -> Result<ImpactResult> {
    let conn = open_db(db_path)?;
    let root = require_node_ref(&conn, id)?;
    let dir = if direction.eq_ignore_ascii_case("outgoing") {
        "outgoing"
    } else {
        "incoming"
    };
    let incoming = dir == "incoming";
    let max_depth = if depth == 0 { 2 } else { depth };

    let in_sql = format!(
        "SELECT e.id, {EDGE_COLS} FROM edges e
         WHERE e.target = ?1 AND e.kind != 'contains'
         ORDER BY e.source, e.kind, IFNULL(e.line, 0), IFNULL(e.col, 0), e.id"
    );
    let out_sql = format!(
        "SELECT e.id, {EDGE_COLS} FROM edges e
         WHERE e.source = ?1 AND e.kind != 'contains'
         ORDER BY e.target, e.kind, IFNULL(e.line, 0), IFNULL(e.col, 0), e.id"
    );
    let mut stmt_in = conn.prepare(&in_sql)?;
    let mut stmt_out = conn.prepare(&out_sql)?;

    let mut visited: HashMap<String, usize> = HashMap::new();
    visited.insert(id.to_string(), 0);
    let mut discovered: Vec<(String, usize)> = Vec::new();
    let mut edges: Vec<(i64, EdgeInfo)> = Vec::new();
    let mut seen_edges: HashSet<i64> = HashSet::new();
    let mut truncated = false;
    let mut queue: VecDeque<(String, usize)> = VecDeque::new();
    queue.push_back((id.to_string(), 0));

    while let Some((current, d)) = queue.pop_front() {
        if d >= max_depth {
            continue;
        }
        let adj: Vec<(i64, EdgeInfo, String)> = {
            let stmt = if incoming { &mut stmt_in } else { &mut stmt_out };
            let rows = stmt.query_map(params![current], |row| {
                let eid: i64 = row.get(0)?;
                let edge = read_edge(row, 1)?;
                let neighbor = if incoming {
                    edge.source.clone()
                } else {
                    edge.target.clone()
                };
                Ok((eid, edge, neighbor))
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for (eid, edge, neighbor) in adj {
            if let Some(&nd) = visited.get(&neighbor) {
                if nd <= d + 1 && seen_edges.insert(eid) {
                    edges.push((eid, edge));
                }
                continue;
            }
            if discovered.len() >= IMPACT_MAX_NODES {
                truncated = true;
                continue;
            }
            visited.insert(neighbor.clone(), d + 1);
            discovered.push((neighbor.clone(), d + 1));
            queue.push_back((neighbor, d + 1));
            if seen_edges.insert(eid) {
                edges.push((eid, edge));
            }
        }
    }

    // Resolve node refs.
    let mut nodes: Vec<ImpactNode> = Vec::with_capacity(discovered.len());
    for (nid, d) in discovered {
        if let Some(node) = fetch_node_ref(&conn, &nid)? {
            nodes.push(ImpactNode { node, depth: d });
        }
    }
    nodes.sort_by(|a, b| {
        a.depth
            .cmp(&b.depth)
            .then_with(|| a.node.file_path.cmp(&b.node.file_path))
            .then_with(|| a.node.start_line.cmp(&b.node.start_line))
            .then_with(|| a.node.name.cmp(&b.node.name))
            .then_with(|| a.node.id.cmp(&b.node.id))
    });
    edges.sort_by(|a, b| {
        let ea = &a.1;
        let eb = &b.1;
        ea.kind
            .cmp(&eb.kind)
            .then_with(|| ea.source.cmp(&eb.source))
            .then_with(|| ea.target.cmp(&eb.target))
            .then_with(|| ea.line.cmp(&eb.line))
            .then_with(|| ea.column.cmp(&eb.column))
            .then_with(|| a.0.cmp(&b.0))
    });
    Ok(ImpactResult {
        root,
        direction: dir.to_string(),
        nodes,
        edges: edges.into_iter().map(|(_, e)| e).collect(),
        truncated,
    })
}

// ---------------------------------------------------------------------------
// Shortest path
// ---------------------------------------------------------------------------

/// Shortest directed path over non-`contains` edges (BFS). `max_depth == 0`
/// falls back to 8. Returns `None` when no path exists within `max_depth`.
pub fn find_path(db_path: &Path, from: &str, to: &str, max_depth: usize) -> Result<Option<PathResult>> {
    let conn = open_db(db_path)?;
    let from_ref = require_node_ref(&conn, from)?;
    let to_ref = require_node_ref(&conn, to)?;
    if from == to {
        return Ok(Some(PathResult {
            from: from_ref.clone(),
            to: to_ref,
            nodes: vec![from_ref],
            edges: Vec::new(),
        }));
    }
    let max_depth = if max_depth == 0 { 8 } else { max_depth };

    let sql = format!(
        "SELECT {EDGE_COLS} FROM edges e
         WHERE e.source = ?1 AND e.kind != 'contains'
         ORDER BY e.target, e.confidence DESC, e.kind, IFNULL(e.line, 0), IFNULL(e.col, 0), e.id"
    );
    let mut stmt = conn.prepare(&sql)?;

    let mut visited: HashSet<String> = HashSet::new();
    visited.insert(from.to_string());
    let mut parent: HashMap<String, (String, EdgeInfo)> = HashMap::new();
    let mut queue: VecDeque<(String, usize)> = VecDeque::new();
    queue.push_back((from.to_string(), 0));
    let mut found = false;

    while let Some((current, d)) = queue.pop_front() {
        if d >= max_depth || found {
            continue;
        }
        let neighbors: Vec<(String, EdgeInfo)> = {
            let rows = stmt.query_map(params![current], |row| {
                let edge = read_edge(row, 0)?;
                Ok((edge.target.clone(), edge))
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for (neighbor, edge) in neighbors {
            if visited.contains(&neighbor) {
                continue;
            }
            visited.insert(neighbor.clone());
            parent.insert(neighbor.clone(), (current.clone(), edge));
            if neighbor == to {
                found = true;
                break;
            }
            queue.push_back((neighbor, d + 1));
        }
    }
    if !found {
        return Ok(None);
    }

    let mut node_ids: Vec<String> = vec![to.to_string()];
    let mut edges_rev: Vec<EdgeInfo> = Vec::new();
    let mut cursor = to.to_string();
    while cursor != from {
        let (prev, edge) = parent
            .get(&cursor)
            .cloned()
            .ok_or_else(|| anyhow!("path reconstruction failed"))?;
        edges_rev.push(edge);
        node_ids.push(prev.clone());
        cursor = prev;
    }
    node_ids.reverse();
    edges_rev.reverse();
    let mut nodes: Vec<NodeRef> = Vec::with_capacity(node_ids.len());
    for nid in &node_ids {
        nodes.push(require_node_ref(&conn, nid)?);
    }
    Ok(Some(PathResult {
        from: from_ref,
        to: to_ref,
        nodes,
        edges: edges_rev,
    }))
}

// ---------------------------------------------------------------------------
// Module map
// ---------------------------------------------------------------------------

fn module_id(path: &str) -> String {
    format!("mod:{path}")
}

fn basename(path: &str) -> String {
    path.rsplit('/').next().unwrap_or(path).to_string()
}

/// Module path for a file: first `depth` directory segments, or `"(root)"`
/// for loose root-level files. Root-level `index.*` facades return `None`.
fn module_for_file(path: &str, depth: usize) -> Option<String> {
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    if segments.is_empty() {
        return None;
    }
    if segments.len() == 1 {
        let lower = segments[0].to_ascii_lowercase();
        if lower.starts_with("index.") {
            return None; // root barrel facade
        }
        return Some("(root)".to_string());
    }
    let k = depth.min(segments.len() - 1).max(1);
    Some(segments[..k].join("/"))
}

fn common_root_segment(file_paths: &[String]) -> String {
    let mut iter = file_paths.iter();
    let Some(first) = iter.next() else {
        return String::new();
    };
    let Some((first_seg, _)) = first.split_once('/') else {
        return String::new();
    };
    if first_seg.is_empty() {
        return String::new();
    }
    let all_under = iter.all(|p| matches!(p.split_once('/'), Some((seg, _)) if seg == first_seg));
    if all_under {
        first_seg.to_string()
    } else {
        String::new()
    }
}

#[derive(Default)]
struct LinkAcc {
    count: usize,
    declared: usize,
    kinds: BTreeMap<String, usize>,
    pairs: HashMap<(String, String, String), usize>,
}

/// Architecture map: indexed files grouped into folder modules, with
/// aggregated cross-module links.
///
/// Links aggregate cross-module edges of kinds `calls`, `imports`,
/// `references`, `instantiates`, `extends`, `implements` that are declared
/// (`imports` or confidence >= 0.9). Uncertain edges (other kinds with
/// confidence < 0.9) are excluded from links and counted in
/// `excluded_uncertain`.
pub fn get_map(db_path: &Path, depth: usize) -> Result<MapPayload> {
    let conn = open_db(db_path)?;
    let d = if depth == 0 { 2 } else { depth.min(8) };

    let file_paths: Vec<String> = {
        let mut stmt = conn.prepare("SELECT path FROM files ORDER BY path")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let total_files = file_paths.len();
    let root = common_root_segment(&file_paths);

    // Symbol counts (nodes excluding file nodes) per file.
    let mut symbol_counts: HashMap<String, usize> = HashMap::new();
    {
        let mut stmt = conn.prepare("SELECT file_path, COUNT(*) FROM nodes WHERE kind != 'file' GROUP BY file_path")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
        for row in rows {
            let (path, count) = row?;
            symbol_counts.insert(path, count.max(0) as usize);
        }
    }

    // Group files into modules.
    let mut module_files: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut file_to_module: HashMap<String, String> = HashMap::new();
    for path in &file_paths {
        if let Some(m) = module_for_file(path, d) {
            file_to_module.insert(path.clone(), m.clone());
            module_files.entry(m).or_default().push(path.clone());
        }
    }

    // Aggregate cross-module edges.
    let mut links_acc: HashMap<(String, String), LinkAcc> = HashMap::new();
    let mut excluded_uncertain = 0usize;
    {
        let mut stmt = conn.prepare(
            "SELECT s.file_path, t.file_path, e.kind, e.confidence, s.name, t.name
             FROM edges e
             JOIN nodes s ON s.id = e.source
             JOIN nodes t ON t.id = e.target
             WHERE e.kind IN ('calls', 'imports', 'references', 'instantiates', 'extends', 'implements')
             ORDER BY s.file_path, t.file_path, e.kind, s.name, t.name, e.id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, f64>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
            ))
        })?;
        for row in rows {
            let (sfile, tfile, kind, confidence, sname, tname) = row?;
            let (Some(sm), Some(tm)) = (file_to_module.get(&sfile), file_to_module.get(&tfile)) else {
                continue;
            };
            if sm == tm {
                continue;
            }
            let declared = kind == "imports" || confidence >= 0.9;
            if !declared {
                excluded_uncertain += 1;
                continue;
            }
            let acc = links_acc.entry((sm.clone(), tm.clone())).or_default();
            acc.count += 1;
            acc.declared += 1;
            *acc.kinds.entry(kind.clone()).or_insert(0) += 1;
            *acc.pairs.entry((sname, tname, kind)).or_insert(0) += 1;
        }
    }

    let mut links: Vec<ModuleLink> = Vec::with_capacity(links_acc.len());
    let mut dependents: HashMap<String, usize> = HashMap::new();
    for ((sm, tm), acc) in links_acc {
        *dependents.entry(tm.clone()).or_insert(0) += 1;
        let mut pair_counts: Vec<((String, String, String), usize)> = acc.pairs.into_iter().collect();
        pair_counts.sort_by(|a, b| {
            b.1.cmp(&a.1)
                .then_with(|| a.0 .0.cmp(&b.0 .0))
                .then_with(|| a.0 .1.cmp(&b.0 .1))
                .then_with(|| a.0 .2.cmp(&b.0 .2))
        });
        let pairs = pair_counts
            .into_iter()
            .take(MAP_MAX_PAIRS)
            .map(|((from, to, kind), _)| ModulePair { from, to, kind })
            .collect();
        links.push(ModuleLink {
            source: module_id(&sm),
            target: module_id(&tm),
            count: acc.count,
            declared: acc.declared,
            kinds: acc.kinds,
            pairs,
        });
    }
    links.sort_by(|a, b| a.source.cmp(&b.source).then_with(|| a.target.cmp(&b.target)));

    let modules: Vec<ModuleNode> = module_files
        .into_iter()
        .map(|(path, files)| {
            let file_count = files.len();
            let symbol_count: usize = files.iter().map(|f| symbol_counts.get(f).copied().unwrap_or(0)).sum();
            let label = if path == "(root)" {
                "(root)".to_string()
            } else {
                basename(&path)
            };
            let listed = files
                .iter()
                .take(MAP_MAX_FILES_PER_MODULE)
                .map(|f| FileRef {
                    path: f.clone(),
                    name: basename(f),
                })
                .collect();
            let id = module_id(&path);
            let deps = dependents.get(&path).copied().unwrap_or(0);
            ModuleNode {
                id,
                label,
                path,
                file_count,
                symbol_count,
                dependents: deps,
                files: listed,
            }
        })
        .collect();

    Ok(MapPayload {
        root,
        depth: d,
        modules,
        links,
        total_files,
        excluded_uncertain,
    })
}

// ---------------------------------------------------------------------------
// File tree
// ---------------------------------------------------------------------------

/// Nested tree of indexed files and directories with node counts.
pub fn get_file_tree(db_path: &Path) -> Result<Vec<FileTreeNode>> {
    let conn = open_db(db_path)?;
    let entries: Vec<(String, usize)> = {
        let mut stmt = conn.prepare("SELECT path, node_count FROM files ORDER BY path")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
        let mut out = Vec::new();
        for row in rows {
            let (path, count) = row?;
            out.push((path, count.max(0) as usize));
        }
        out
    };

    // Collect every directory path.
    let mut dir_paths: BTreeSet<String> = BTreeSet::new();
    for (path, _) in &entries {
        let parts: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
        let mut current = String::new();
        for part in parts.iter().take(parts.len().saturating_sub(1)) {
            if !current.is_empty() {
                current.push('/');
            }
            current.push_str(part);
            dir_paths.insert(current.clone());
        }
    }

    // parent path -> children tuples: (name, path, is_dir, node_count)
    let mut children_map: HashMap<String, Vec<(String, String, bool, usize)>> = HashMap::new();
    for dir in &dir_paths {
        let (parent, name) = match dir.rsplit_once('/') {
            Some((p, n)) => (p.to_string(), n.to_string()),
            None => (String::new(), dir.clone()),
        };
        children_map
            .entry(parent)
            .or_default()
            .push((name, dir.clone(), true, 0));
    }
    for (path, count) in &entries {
        let (parent, name) = match path.rsplit_once('/') {
            Some((p, n)) => (p.to_string(), n.to_string()),
            None => (String::new(), path.clone()),
        };
        children_map
            .entry(parent)
            .or_default()
            .push((name, path.clone(), false, *count));
    }

    fn sort_children(list: &mut [(String, String, bool, usize)]) {
        list.sort_by(|a, b| {
            b.2.cmp(&a.2) // directories first
                .then_with(|| a.0.to_lowercase().cmp(&b.0.to_lowercase()))
                .then_with(|| a.0.cmp(&b.0))
        });
    }

    fn build(
        path: &str,
        name: String,
        is_dir: bool,
        node_count: usize,
        children_map: &HashMap<String, Vec<(String, String, bool, usize)>>,
    ) -> FileTreeNode {
        if !is_dir {
            return FileTreeNode {
                path: path.to_string(),
                name,
                is_dir: false,
                children: Vec::new(),
                node_count,
            };
        }
        let mut kids = children_map.get(path).cloned().unwrap_or_default();
        sort_children(&mut kids);
        let mut total = 0usize;
        let mut children = Vec::with_capacity(kids.len());
        for (cname, cpath, cdir, ccount) in kids {
            let built = build(&cpath, cname, cdir, ccount, children_map);
            total += built.node_count;
            children.push(built);
        }
        FileTreeNode {
            path: path.to_string(),
            name,
            is_dir: true,
            children,
            node_count: total,
        }
    }

    let mut top = children_map.get("").cloned().unwrap_or_default();
    sort_children(&mut top);
    Ok(top
        .into_iter()
        .map(|(name, path, is_dir, count)| build(&path, name, is_dir, count, &children_map))
        .collect())
}

// ---------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------

/// SHA-256 hex of the node's source slice: lines `start_line..=end_line`
/// (1-based, inclusive) joined with `\n`.
///
/// Graceful on missing files: if the file cannot be read, the hash of the
/// empty string is returned (matching `wecode-explain`'s freshness check, so
/// previously stored annotations become stale rather than erroring).
pub fn node_content_hash(db_path: &Path, root: &Path, id: &str) -> Result<String> {
    let conn = open_db(db_path)?;
    let node = fetch_node_info(&conn, id)?.ok_or_else(|| anyhow!("node not found: {id}"))?;
    let Ok(content) = read_project_text(root, &node.file_path) else {
        return Ok(sha256_hex(b""));
    };
    let slice = slice_source_lines(&content, node.start_line, node.end_line).unwrap_or_default();
    Ok(sha256_hex(slice.as_bytes()))
}

fn normalize_folder(folder: &str) -> String {
    let unified = folder.trim().replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for seg in unified.split('/') {
        match seg {
            "" | "." => {}
            other => parts.push(other),
        }
    }
    parts.join("/")
}

fn folder_rows(conn: &Connection, folder: &str) -> Result<Vec<(String, String)>> {
    let norm = normalize_folder(folder);
    if norm.is_empty() || norm == "." {
        let mut stmt = conn.prepare("SELECT path, content_hash FROM files ORDER BY path")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    } else {
        let prefix = format!("{}/%", escape_like(&norm));
        let mut stmt = conn.prepare(
            "SELECT path, content_hash FROM files
             WHERE path = ?1 OR path LIKE ?2 ESCAPE '\\'
             ORDER BY path",
        )?;
        let rows = stmt.query_map(params![norm, prefix], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }
}

/// Indexed files inside `folder` (sorted by path). `"."` or `""` returns all files.
pub fn folder_files(db_path: &Path, folder: &str) -> Result<Vec<String>> {
    let conn = open_db(db_path)?;
    let rows = folder_rows(&conn, folder)?;
    Ok(rows.into_iter().map(|(p, _)| p).collect())
}

/// SHA-256 hex over sorted `(path, content_hash)` rows of the folder.
///
/// Serialization (shared with `wecode-explain`): for each row in ascending
/// path order, `"{path}\0{content_hash}\n"`. `"."` (or `""`) hashes all
/// indexed files.
pub fn folder_content_hash(db_path: &Path, folder: &str) -> Result<String> {
    let conn = open_db(db_path)?;
    let rows = folder_rows(&conn, folder)?;
    let mut buf: Vec<u8> = Vec::new();
    for (path, hash) in rows {
        buf.extend_from_slice(path.as_bytes());
        buf.push(0);
        buf.extend_from_slice(hash.as_bytes());
        buf.push(b'\n');
    }
    Ok(sha256_hex(&buf))
}

// ---------------------------------------------------------------------------
// Entry points & entry paths
// ---------------------------------------------------------------------------

/// Maximum BFS depth when counting symbols reachable from a file node.
const ENTRY_REACH_DEPTH: usize = 4;
/// Maximum number of nodes visited (including the starting file) per reach BFS.
const ENTRY_REACH_CAP: usize = 800;
/// Maximum number of candidate files whose reach count is computed.
const ENTRY_MAX_CANDIDATE_FILES: usize = 400;
/// Maximum depth of an entry path (edges).
const ENTRY_PATH_MAX_DEPTH: usize = 12;
/// Maximum number of nodes visited in the reverse BFS from the target.
const ENTRY_PATH_VISITED_CAP: usize = 4000;
/// Edge kinds followed when counting what a file reaches.
const ENTRY_REACH_KINDS_SQL: &str = "'calls', 'references', 'instantiates', 'imports'";
/// Edge kinds followed when walking backwards from a target symbol.
const ENTRY_PATH_KINDS_SQL: &str = "'calls', 'references', 'instantiates'";

fn normalize_lookup_path(file_path: &str) -> String {
    let unified = file_path.trim().replace('\\', "/");
    let mut rest = unified.as_str();
    while let Some(stripped) = rest.strip_prefix("./") {
        rest = stripped;
    }
    rest.to_string()
}

/// True when `file_path` looks like a test file: basename matches
/// `*.test.*` / `*.spec.*`, or the path lives in a `__tests__` directory.
fn is_test_path(file_path: &str) -> bool {
    let normalized = file_path.replace('\\', "/").to_lowercase();
    if normalized.starts_with("__tests__/") || normalized.contains("/__tests__/") {
        return true;
    }
    let base = normalized.rsplit('/').next().unwrap_or(normalized.as_str());
    base.contains(".test.") || base.contains(".spec.")
}

/// Exact lookup of the `file` node for a project-relative path.
///
/// Normalizes `\` to `/` and strips leading `./`. Returns `None` when no file
/// node exists for the path.
pub fn get_file_node(db_path: &Path, file_path: &str) -> Result<Option<NodeRef>> {
    let conn = open_db(db_path)?;
    let normalized = normalize_lookup_path(file_path);
    if normalized.is_empty() {
        return Ok(None);
    }
    let sql = format!("SELECT {NODE_REF_COLS} FROM nodes WHERE kind = 'file' AND file_path = ?1 LIMIT 1");
    let node = conn
        .query_row(&sql, params![normalized], |row| store::read_node_ref(row, 0))
        .optional()?;
    Ok(node)
}

/// Count distinct non-file nodes reachable from `start_id` via outgoing edges
/// of kinds `calls`, `references`, `instantiates`, `imports`, up to depth 4,
/// capping the total visited set at 800 nodes.
fn count_reachable_symbols(conn: &Connection, start_id: &str) -> Result<usize> {
    let sql = format!(
        "SELECT e.target, t.kind FROM edges e
         JOIN nodes t ON t.id = e.target
         WHERE e.source = ?1 AND e.kind IN ({ENTRY_REACH_KINDS_SQL})
         ORDER BY e.id"
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    let mut visited: HashSet<String> = HashSet::new();
    visited.insert(start_id.to_string());
    let mut reachable = 0usize;
    let mut queue: VecDeque<(String, usize)> = VecDeque::new();
    queue.push_back((start_id.to_string(), 0));

    while let Some((current, depth)) = queue.pop_front() {
        if depth >= ENTRY_REACH_DEPTH || visited.len() >= ENTRY_REACH_CAP {
            continue;
        }
        let neighbors: Vec<(String, String)> = {
            let rows = stmt.query_map(params![current], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for (target, kind) in neighbors {
            if visited.len() >= ENTRY_REACH_CAP {
                break;
            }
            if !visited.insert(target.clone()) {
                continue;
            }
            if kind != "file" {
                reachable += 1;
            }
            queue.push_back((target, depth + 1));
        }
    }
    Ok(reachable)
}

fn sort_entry_files(list: &mut [EntryPointFile]) {
    list.sort_by(|a, b| {
        b.reaches
            .cmp(&a.reaches)
            .then_with(|| b.call_count.cmp(&a.call_count))
            .then_with(|| a.node.name.cmp(&b.node.name))
            .then_with(|| a.node.file_path.cmp(&b.node.file_path))
            .then_with(|| a.node.id.cmp(&b.node.id))
    });
}

/// Entry-point overview: top-level entry files (module-level calls), test
/// files, and the most-depended-on symbols.
///
/// - `top_level`: `file` nodes with at least one outgoing `calls` edge; sorted
///   by `reaches` desc, `call_count` desc, name asc; at most `limit`.
/// - `tests`: `file` nodes whose path matches the test pattern (including
///   files without calls); same sorting/limit.
/// - `hubs`: non-file nodes ranked by distinct incoming sources over `calls`,
///   `references`, `instantiates` (ignoring self-loops), by dependents desc,
///   name asc; at most `limit`.
pub fn get_entry_points(db_path: &Path, limit: usize) -> Result<EntryPointsPayload> {
    let conn = open_db(db_path)?;
    if limit == 0 {
        return Ok(EntryPointsPayload {
            top_level: Vec::new(),
            tests: Vec::new(),
            hubs: Vec::new(),
        });
    }
    let ref_cols = prefixed_cols("n", NODE_REF_COLS);

    // --- top-level files (file nodes with outgoing calls) ---
    let top_sql = format!(
        "SELECT {ref_cols}, c.call_count
         FROM (
             SELECT e.source AS id, COUNT(*) AS call_count
             FROM edges e
             JOIN nodes sn ON sn.id = e.source AND sn.kind = 'file'
             WHERE e.kind = 'calls'
             GROUP BY e.source
         ) c
         JOIN nodes n ON n.id = c.id
         ORDER BY c.call_count DESC, n.name ASC, n.file_path ASC, n.id ASC
         LIMIT ?1"
    );
    let mut top_candidates: Vec<(NodeRef, usize)> = {
        let mut stmt = conn.prepare(&top_sql)?;
        let rows = stmt.query_map(params![ENTRY_MAX_CANDIDATE_FILES as i64], |row| {
            Ok((
                store::read_node_ref(row, 0)?,
                row.get::<_, i64>(9)?.max(0) as usize,
            ))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut top_level: Vec<EntryPointFile> = Vec::with_capacity(top_candidates.len());
    for (node, call_count) in top_candidates.drain(..) {
        let reaches = count_reachable_symbols(&conn, &node.id)?;
        top_level.push(EntryPointFile {
            node,
            call_count,
            reaches,
        });
    }
    sort_entry_files(&mut top_level);
    top_level.truncate(limit);

    // --- test files (all test file nodes, even with zero calls) ---
    let call_counts: HashMap<String, usize> = {
        let mut stmt = conn.prepare(
            "SELECT e.source, COUNT(*) FROM edges e
             JOIN nodes sn ON sn.id = e.source AND sn.kind = 'file'
             WHERE e.kind = 'calls'
             GROUP BY e.source",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?.max(0) as usize,
            ))
        })?;
        let mut map = HashMap::new();
        for row in rows {
            let (id, count) = row?;
            map.insert(id, count);
        }
        map
    };
    let mut test_candidates: Vec<(NodeRef, usize)> = {
        let sql = format!(
            "SELECT {NODE_REF_COLS} FROM nodes WHERE kind = 'file' ORDER BY file_path ASC, id ASC"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([], |row| store::read_node_ref(row, 0))?;
        let mut out = Vec::new();
        for node in rows {
            let node = node?;
            if is_test_path(&node.file_path) {
                let call_count = call_counts.get(&node.id).copied().unwrap_or(0);
                out.push((node, call_count));
            }
        }
        out
    };
    test_candidates.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| a.0.name.cmp(&b.0.name))
            .then_with(|| a.0.file_path.cmp(&b.0.file_path))
            .then_with(|| a.0.id.cmp(&b.0.id))
    });
    test_candidates.truncate(ENTRY_MAX_CANDIDATE_FILES);
    let mut tests: Vec<EntryPointFile> = Vec::with_capacity(test_candidates.len());
    for (node, call_count) in test_candidates {
        let reaches = count_reachable_symbols(&conn, &node.id)?;
        tests.push(EntryPointFile {
            node,
            call_count,
            reaches,
        });
    }
    sort_entry_files(&mut tests);
    tests.truncate(limit);

    // --- hubs (non-file nodes by distinct incoming sources) ---
    let hubs_sql = format!(
        "SELECT {ref_cols}, d.dependents
         FROM (
             SELECT e.target AS id, COUNT(DISTINCT e.source) AS dependents
             FROM edges e
             WHERE e.kind IN ('calls', 'references', 'instantiates')
               AND e.source != e.target
             GROUP BY e.target
         ) d
         JOIN nodes n ON n.id = d.id
         WHERE n.kind != 'file'
         ORDER BY d.dependents DESC, n.name ASC, n.file_path ASC, n.id ASC
         LIMIT ?1"
    );
    let hubs: Vec<EntryHub> = {
        let mut stmt = conn.prepare(&hubs_sql)?;
        let rows = stmt.query_map(params![limit as i64], |row| {
            Ok(EntryHub {
                node: store::read_node_ref(row, 0)?,
                dependents: row.get::<_, i64>(9)?.max(0) as usize,
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    Ok(EntryPointsPayload {
        top_level,
        tests,
        hubs,
    })
}

/// Upstream entries for a target symbol and the shortest flow path from each.
///
/// Reverse BFS from `target_id` over incoming `calls` / `references` /
/// `instantiates` edges (self-loops ignored), stopping at `file` nodes (a
/// module-level call is an entry). Entries are visited `file` nodes
/// (`"top-level"` / `"test"`) and non-file nodes with no incoming traversal
/// edge (`"test"` when their file matches the test pattern, else `"root"`).
/// `max_paths == 0` defaults to 6; depth is capped at 12 and visited at 4000.
/// Returns an empty list when the target does not exist.
pub fn get_entry_paths(db_path: &Path, target_id: &str, max_paths: usize) -> Result<Vec<EntryPath>> {
    let conn = open_db(db_path)?;
    let Some(target_ref) = fetch_node_ref(&conn, target_id)? else {
        return Ok(Vec::new());
    };
    let max_paths = if max_paths == 0 { 6 } else { max_paths };

    let incoming_sql = format!(
        "SELECT {EDGE_COLS} FROM edges e
         WHERE e.target = ?1 AND e.kind IN ({ENTRY_PATH_KINDS_SQL})
           AND e.source != e.target
         ORDER BY e.source, e.kind, IFNULL(e.line, 0), IFNULL(e.col, 0), e.id"
    );
    let mut stmt = conn.prepare(&incoming_sql)?;

    let mut refs: HashMap<String, NodeRef> = HashMap::new();
    refs.insert(target_ref.id.clone(), target_ref.clone());
    let mut visited: HashSet<String> = HashSet::new();
    visited.insert(target_id.to_string());
    // For each discovered source `s`, the next hop towards the target and the
    // edge `s -> n` used to get there.
    let mut next_hop: HashMap<String, (String, EdgeInfo)> = HashMap::new();
    let mut queue: VecDeque<(String, usize)> = VecDeque::new();
    queue.push_back((target_id.to_string(), 0));

    'bfs: while let Some((current, depth)) = queue.pop_front() {
        if depth >= ENTRY_PATH_MAX_DEPTH {
            continue;
        }
        if refs.get(&current).map(|n| n.kind == "file").unwrap_or(false) {
            continue;
        }
        let sources: Vec<EdgeInfo> = {
            let rows = stmt.query_map(params![current], |row| read_edge(row, 0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for edge in sources {
            if visited.len() >= ENTRY_PATH_VISITED_CAP {
                break 'bfs;
            }
            let source = edge.source.clone();
            if visited.contains(&source) {
                continue;
            }
            let Some(source_ref) = fetch_node_ref(&conn, &source)? else {
                continue;
            };
            visited.insert(source.clone());
            let is_file = source_ref.kind == "file";
            refs.insert(source.clone(), source_ref);
            next_hop.insert(source.clone(), (current.clone(), edge));
            if !is_file {
                queue.push_back((source, depth + 1));
            }
        }
    }

    let incoming_check_sql = format!(
        "SELECT 1 FROM edges
         WHERE target = ?1 AND kind IN ({ENTRY_PATH_KINDS_SQL}) AND source != target
         LIMIT 1"
    );
    let mut incoming_check = conn.prepare_cached(&incoming_check_sql)?;

    let mut visited_ids: Vec<String> = visited.into_iter().collect();
    visited_ids.sort();
    let mut entries: Vec<(u8, usize, EntryPath)> = Vec::new();
    for nid in visited_ids {
        let Some(node) = refs.get(&nid).cloned() else {
            continue;
        };
        let root_kind: Option<&'static str> = if node.kind == "file" {
            Some(if is_test_path(&node.file_path) { "test" } else { "top-level" })
        } else {
            let has_incoming = incoming_check
                .query_row(params![nid], |row| row.get::<_, i64>(0))
                .optional()?
                .is_some();
            if has_incoming {
                None
            } else if is_test_path(&node.file_path) {
                Some("test")
            } else {
                Some("root")
            }
        };
        let Some(root_kind) = root_kind else {
            continue;
        };

        let mut nodes: Vec<NodeRef> = vec![node.clone()];
        let mut edges: Vec<EdgeInfo> = Vec::new();
        let mut cursor = nid.clone();
        let mut reached_target = cursor == target_id;
        while cursor != target_id {
            let Some((next, edge)) = next_hop.get(&cursor) else {
                break;
            };
            let Some(next_ref) = refs.get(next) else {
                break;
            };
            edges.push(edge.clone());
            nodes.push(next_ref.clone());
            cursor = next.clone();
            if cursor == target_id {
                reached_target = true;
            }
        }
        if !reached_target {
            continue;
        }
        let kind_rank = match root_kind {
            "test" => 0u8,
            "top-level" => 1u8,
            _ => 2u8,
        };
        let len = edges.len();
        let path = PathResult {
            from: node.clone(),
            to: target_ref.clone(),
            nodes,
            edges,
        };
        entries.push((
            kind_rank,
            len,
            EntryPath {
                entry: node,
                root_kind: root_kind.to_string(),
                path,
            },
        ));
    }

    entries.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.entry.name.cmp(&b.2.entry.name))
            .then_with(|| a.2.entry.file_path.cmp(&b.2.entry.file_path))
            .then_with(|| a.2.entry.id.cmp(&b.2.entry.id))
    });
    Ok(entries
        .into_iter()
        .take(max_paths)
        .map(|(_, _, entry)| entry)
        .collect())
}

// ---------------------------------------------------------------------------
// Call flow
// ---------------------------------------------------------------------------

/// Default depth for `get_call_flow`.
const CALL_FLOW_DEFAULT_DEPTH: usize = 3;
/// Maximum depth for `get_call_flow`.
const CALL_FLOW_MAX_DEPTH: usize = 6;
/// Default node budget for `get_call_flow`.
const CALL_FLOW_DEFAULT_MAX_NODES: usize = 150;
/// Maximum node budget for `get_call_flow`.
const CALL_FLOW_MAX_NODES_CAP: usize = 500;
/// Safety cap on the number of edges returned by `get_call_flow`.
const CALL_FLOW_MAX_EDGES: usize = 3000;
/// Edge kinds followed by `get_call_flow`.
const CALL_FLOW_KINDS_SQL: &str = "'calls', 'instantiates'";

/// Branching outgoing call flow from `start_id` over `calls` and
/// `instantiates` edges (self-loops ignored; imports/references/other edge
/// kinds are never followed).
///
/// `depth == 0` defaults to 3; otherwise clamped to `1..=6`. `max_nodes == 0`
/// defaults to 150; otherwise clamped to `1..=500` (the root always counts
/// and is included). Each node gets its minimum hop distance from the root
/// via BFS. `edges` contains every traversable edge whose source and target
/// are both in the visited set (cycles and cross edges included), deduplicated
/// by identity and sorted deterministically by source name/id, target
/// name/id, kind, line, column (capped at 3000). `truncated` is true when the
/// depth limit leaves outgoing edges to unvisited nodes, or when the node cap
/// prevented adding a reachable node. Errors when `start_id` does not exist.
pub fn get_call_flow(
    db_path: &Path,
    start_id: &str,
    depth: usize,
    max_nodes: usize,
) -> Result<CallFlowPayload> {
    let conn = open_db(db_path)?;
    let root = require_node_ref(&conn, start_id)?;
    let max_depth = if depth == 0 {
        CALL_FLOW_DEFAULT_DEPTH
    } else {
        depth.clamp(1, CALL_FLOW_MAX_DEPTH)
    };
    let node_cap = if max_nodes == 0 {
        CALL_FLOW_DEFAULT_MAX_NODES
    } else {
        max_nodes.clamp(1, CALL_FLOW_MAX_NODES_CAP)
    };

    let outgoing_sql = format!(
        "SELECT {EDGE_COLS} FROM edges e
         WHERE e.source = ?1 AND e.kind IN ({CALL_FLOW_KINDS_SQL})
           AND e.source != e.target
         ORDER BY e.target, e.kind, IFNULL(e.line, 0), IFNULL(e.col, 0), e.id"
    );
    let mut outgoing = conn.prepare(&outgoing_sql)?;

    let mut depths: HashMap<String, usize> = HashMap::new();
    depths.insert(start_id.to_string(), 0);
    let mut order: Vec<(String, usize)> = vec![(start_id.to_string(), 0)];
    let mut queue: VecDeque<(String, usize)> = VecDeque::new();
    queue.push_back((start_id.to_string(), 0));
    let mut truncated = false;

    while let Some((current, d)) = queue.pop_front() {
        let neighbors: Vec<EdgeInfo> = {
            let rows = outgoing.query_map(params![current], |row| read_edge(row, 0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        if d >= max_depth {
            // At the depth limit, any edge to an unvisited node was cut off.
            for edge in &neighbors {
                if !depths.contains_key(&edge.target) {
                    truncated = true;
                }
            }
            continue;
        }
        for edge in neighbors {
            if depths.contains_key(&edge.target) {
                continue;
            }
            if order.len() >= node_cap {
                truncated = true;
                continue;
            }
            let next_depth = d + 1;
            depths.insert(edge.target.clone(), next_depth);
            order.push((edge.target.clone(), next_depth));
            queue.push_back((edge.target.clone(), next_depth));
        }
    }

    // Resolve the visited node refs once.
    let mut refs: HashMap<String, NodeRef> = HashMap::with_capacity(order.len());
    for (nid, _) in &order {
        if let Some(node) = fetch_node_ref(&conn, nid)? {
            refs.insert(nid.clone(), node);
        }
    }

    // All traversable edges with both endpoints in the visited set.
    let mut edges: Vec<EdgeInfo> = Vec::new();
    let mut seen_edges: HashSet<(String, String, String, Option<u32>, Option<u32>)> = HashSet::new();
    for (nid, _) in &order {
        let rows: Vec<EdgeInfo> = {
            let rows = outgoing.query_map(params![nid], |row| read_edge(row, 0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for edge in rows {
            if !depths.contains_key(&edge.target) {
                continue;
            }
            let key = (
                edge.source.clone(),
                edge.target.clone(),
                edge.kind.clone(),
                edge.line,
                edge.column,
            );
            if seen_edges.insert(key) {
                edges.push(edge);
            }
        }
    }

    let lower_name = |id: &str| refs.get(id).map(|n| n.name.to_lowercase()).unwrap_or_default();
    let exact_name = |id: &str| refs.get(id).map(|n| n.name.clone()).unwrap_or_default();
    edges.sort_by(|a, b| {
        lower_name(&a.source)
            .cmp(&lower_name(&b.source))
            .then_with(|| exact_name(&a.source).cmp(&exact_name(&b.source)))
            .then_with(|| a.source.cmp(&b.source))
            .then_with(|| lower_name(&a.target).cmp(&lower_name(&b.target)))
            .then_with(|| exact_name(&a.target).cmp(&exact_name(&b.target)))
            .then_with(|| a.target.cmp(&b.target))
            .then_with(|| a.kind.cmp(&b.kind))
            .then_with(|| a.line.cmp(&b.line))
            .then_with(|| a.column.cmp(&b.column))
            .then_with(|| {
                a.confidence
                    .partial_cmp(&b.confidence)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| a.provenance.cmp(&b.provenance))
    });
    edges.truncate(CALL_FLOW_MAX_EDGES);

    let mut nodes: Vec<ImpactNode> = Vec::with_capacity(order.len());
    for (nid, d) in order {
        if let Some(node) = refs.remove(&nid) {
            nodes.push(ImpactNode { node, depth: d });
        }
    }
    nodes.sort_by(|a, b| {
        a.depth
            .cmp(&b.depth)
            .then_with(|| a.node.name.to_lowercase().cmp(&b.node.name.to_lowercase()))
            .then_with(|| a.node.id.cmp(&b.node.id))
    });

    Ok(CallFlowPayload {
        root,
        depth: max_depth,
        nodes,
        edges,
        truncated,
    })
}

// ---------------------------------------------------------------------------
// Learn view: compact live graph slice
// ---------------------------------------------------------------------------

/// Compact connected slice of the live code graph for the Learn view.
///
/// Picks a real symbol that both is called and calls others (or the highest-degree
/// symbol), grows a small connected neighbourhood over `calls` edges, and returns
/// those nodes plus the real edges between them (calls first, then up to a few
/// non-call edges so learners can tell edge kinds apart).
pub fn get_learn_graph(db_path: &Path, max_nodes: usize) -> Result<LearnGraphPayload> {
    let conn = open_db(db_path)?;
    let limit = max_nodes.clamp(2, 10);
    let empty = || LearnGraphPayload {
        nodes: Vec::new(),
        edges: Vec::new(),
    };

    let mut stmt = conn.prepare(
        "SELECT e.source, e.target FROM edges e
         JOIN nodes s ON s.id = e.source
         JOIN nodes t ON t.id = e.target
         WHERE e.kind = 'calls'
           AND s.kind IN ('function', 'method')
           AND t.kind IN ('function', 'method')
           AND e.source != e.target",
    )?;
    let pairs: Vec<(String, String)> = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if pairs.is_empty() {
        return Ok(empty());
    }

    let mut outgoing: HashMap<String, BTreeSet<String>> = HashMap::new();
    let mut incoming: HashMap<String, BTreeSet<String>> = HashMap::new();
    for (source, target) in pairs {
        outgoing.entry(source.clone()).or_default().insert(target.clone());
        incoming.entry(target).or_default().insert(source);
    }

    let degree = |id: &str| -> (usize, usize) {
        (
            incoming.get(id).map_or(0, |set| set.len()),
            outgoing.get(id).map_or(0, |set| set.len()),
        )
    };
    let mut candidates: BTreeSet<String> = BTreeSet::new();
    candidates.extend(outgoing.keys().cloned());
    candidates.extend(incoming.keys().cloned());
    let mut ranked: Vec<(String, (usize, usize))> = candidates
        .into_iter()
        .map(|id| {
            let d = degree(&id);
            (id, d)
        })
        .collect();
    ranked.sort_by(|(a_id, a), (b_id, b)| {
        let a_both = a.0 > 0 && a.1 > 0;
        let b_both = b.0 > 0 && b.1 > 0;
        b_both
            .cmp(&a_both)
            .then_with(|| b.0.min(b.1).cmp(&a.0.min(a.1)))
            .then_with(|| (b.0 + b.1).cmp(&(a.0 + a.1)))
            .then_with(|| a_id.cmp(b_id))
    });
    let Some(seed) = ranked.first().map(|(id, _)| id.clone()) else {
        return Ok(empty());
    };

    let mut selected_ids: Vec<String> = Vec::new();
    let mut selected_nodes: HashMap<String, NodeRef> = HashMap::new();
    let mut used_names: HashSet<String> = HashSet::new();
    let mut queue: VecDeque<String> = VecDeque::new();
    let mut queued: HashSet<String> = HashSet::new();
    queue.push_back(seed.clone());
    queued.insert(seed);

    while selected_ids.len() < limit {
        let Some(current) = queue.pop_front() else {
            break;
        };
        let Some(node) = fetch_node_ref(&conn, &current)? else {
            continue;
        };
        let name = node.name.trim().to_string();
        if name.is_empty() || used_names.contains(&name) {
            continue;
        }
        used_names.insert(name);
        selected_ids.push(current.clone());
        selected_nodes.insert(current.clone(), node);

        let mut neighbors: Vec<(String, (usize, usize))> = Vec::new();
        for set in [outgoing.get(&current), incoming.get(&current)]
            .into_iter()
            .flatten()
        {
            for neighbor in set {
                if !queued.contains(neighbor) {
                    neighbors.push((neighbor.clone(), degree(neighbor)));
                }
            }
        }
        neighbors.sort_by(|(a_id, a), (b_id, b)| {
            (b.0 + b.1)
                .cmp(&(a.0 + a.1))
                .then_with(|| a_id.cmp(b_id))
        });
        for (neighbor, _) in neighbors {
            if queued.insert(neighbor.clone()) {
                queue.push_back(neighbor);
            }
        }
    }

    if selected_ids.len() < 2 {
        return Ok(empty());
    }

    let selected_set: HashSet<String> = selected_ids.iter().cloned().collect();
    let mut edge_stmt = conn.prepare(
        "SELECT source, target, kind FROM edges
         WHERE kind IN ('calls', 'instantiates', 'imports', 'references', 'exports')
           AND source != target",
    )?;
    let mut seen: HashSet<(String, String, String)> = HashSet::new();
    let mut all_edges: Vec<LearnGraphEdge> = Vec::new();
    let rows = edge_stmt.query_map([], |row| {
        Ok(LearnGraphEdge {
            source: row.get(0)?,
            target: row.get(1)?,
            kind: row.get(2)?,
        })
    })?;
    for row in rows {
        let edge = row?;
        if !selected_set.contains(&edge.source) || !selected_set.contains(&edge.target) {
            continue;
        }
        if seen.insert((edge.source.clone(), edge.target.clone(), edge.kind.clone())) {
            all_edges.push(edge);
        }
    }
    let kind_rank = |kind: &str| match kind {
        "calls" => 0,
        "instantiates" => 1,
        "imports" => 2,
        "references" => 3,
        _ => 4,
    };
    all_edges.sort_by(|a, b| {
        kind_rank(&a.kind)
            .cmp(&kind_rank(&b.kind))
            .then_with(|| a.source.cmp(&b.source))
            .then_with(|| a.target.cmp(&b.target))
    });
    let mut calls = 0usize;
    let mut others = 0usize;
    let mut edges: Vec<LearnGraphEdge> = Vec::new();
    for edge in all_edges {
        if edge.kind == "calls" {
            if calls < 16 {
                calls += 1;
                edges.push(edge);
            }
        } else if others < 3 {
            others += 1;
            edges.push(edge);
        }
    }
    if !edges.iter().any(|edge| edge.kind == "calls") {
        return Ok(empty());
    }

    let nodes: Vec<NodeRef> = selected_ids
        .into_iter()
        .filter_map(|id| selected_nodes.remove(&id))
        .collect();
    Ok(LearnGraphPayload { nodes, edges })
}
