//! Graph-level diff between a base index and a head (worktree) index: changed symbols with
//! condensed source diffs, plus the local neighborhood (direct edges/callers/callees) of those
//! changed symbols across both graphs.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;
use std::path::{Component, Path};

use anyhow::Result;
use rusqlite::Connection;

use crate::model::{DiffLine, EdgeInfo, NodeRef, ReviewGraphPayload, SymbolChange};
use crate::store::{self, NODE_REF_COLS};

const MAX_SYMBOLS: usize = 400;
const MAX_NEIGHBORS: usize = 300;
const MAX_EDGES: usize = 3000;
const MAX_DIFF_LINES: usize = 160;
const MAX_DP_LINES: usize = 800;
const MAX_DP_CELLS: usize = 400_000;

const NEIGHBOR_EDGE_KINDS: [&str; 7] = [
    "calls",
    "references",
    "instantiates",
    "extends",
    "implements",
    "imports",
    "exports",
];

fn table_exists(conn: &Connection, name: &str) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?1",
        [name],
        |_| Ok(()),
    )
    .is_ok()
}

/// Load every node row (including `file` nodes) from a graph DB. A missing DB or missing
/// `nodes` table is treated as an empty graph.
fn load_nodes(db_path: &Path) -> Result<BTreeMap<String, NodeRef>> {
    let mut out = BTreeMap::new();
    if !db_path.exists() {
        return Ok(out);
    }
    let conn = store::open(db_path)?;
    if !table_exists(&conn, "nodes") {
        return Ok(out);
    }
    let sql = format!("SELECT {NODE_REF_COLS} FROM nodes");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], |row| store::read_node_ref(row, 0))?;
    for row in rows {
        let node = row?;
        out.insert(node.id.clone(), node);
    }
    Ok(out)
}

/// Load edges from a graph DB. A missing DB or missing `edges` table is treated as empty.
fn load_edges(db_path: &Path) -> Result<Vec<EdgeInfo>> {
    let mut out = Vec::new();
    if !db_path.exists() {
        return Ok(out);
    }
    let conn = store::open(db_path)?;
    if !table_exists(&conn, "edges") {
        return Ok(out);
    }
    let mut stmt = conn.prepare(
        "SELECT source, target, kind, line, col, confidence, provenance FROM edges",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(EdgeInfo {
            source: row.get(0)?,
            target: row.get(1)?,
            kind: row.get(2)?,
            line: row.get::<_, Option<i64>>(3)?.map(|v| v.max(0) as u32),
            column: row.get::<_, Option<i64>>(4)?.map(|v| v.max(0) as u32),
            confidence: row.get(5)?,
            provenance: row.get(6)?,
        })
    })?;
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// Read a project file's lines (CRLF → LF); missing/unsafe paths yield an empty list.
fn read_file_lines(root: &Path, rel_path: &str) -> Vec<String> {
    if rel_path.is_empty() {
        return Vec::new();
    }
    let rel = Path::new(rel_path);
    if rel.is_absolute() {
        return Vec::new();
    }
    for comp in rel.components() {
        match comp {
            Component::Normal(_) | Component::CurDir => {}
            _ => return Vec::new(),
        }
    }
    let Ok(bytes) = fs::read(root.join(rel)) else {
        return Vec::new();
    };
    let text = String::from_utf8_lossy(&bytes).replace("\r\n", "\n");
    text.lines().map(|line| line.to_string()).collect()
}

/// Source lines covered by a node (1-based inclusive, clamped to the file).
fn source_slice(root: &Path, node: &NodeRef) -> Vec<String> {
    let lines = read_file_lines(root, &node.file_path);
    if lines.is_empty() {
        return Vec::new();
    }
    let start = node.start_line.max(1) as usize;
    if start > lines.len() {
        return Vec::new();
    }
    let end = (node.end_line.max(node.start_line) as usize)
        .min(lines.len())
        .max(start);
    lines[start - 1..end].to_vec()
}

/// Normalized source text for equality checks: trailing whitespace trimmed per line, `\n` joined.
fn normalized_text(lines: &[String]) -> String {
    let mut out = String::new();
    for (i, line) in lines.iter().enumerate() {
        if i > 0 {
            out.push('\n');
        }
        out.push_str(line.trim_end());
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Op {
    Ctx { old: usize, new: usize },
    Del { old: usize },
    Add { new: usize },
}

/// Line-level diff ops via LCS DP, with a deletes-then-adds fallback for huge symbols.
fn compute_ops(old_lines: &[String], new_lines: &[String]) -> Vec<Op> {
    let old_norm: Vec<&str> = old_lines.iter().map(|l| l.trim_end()).collect();
    let new_norm: Vec<&str> = new_lines.iter().map(|l| l.trim_end()).collect();
    let n = old_norm.len();
    let m = new_norm.len();
    if n == 0 && m == 0 {
        return Vec::new();
    }
    if n > MAX_DP_LINES || m > MAX_DP_LINES || n.saturating_mul(m) > MAX_DP_CELLS {
        let mut ops = Vec::with_capacity(n + m);
        for i in 0..n {
            ops.push(Op::Del { old: i });
        }
        for j in 0..m {
            ops.push(Op::Add { new: j });
        }
        return ops;
    }
    let width = m + 1;
    let mut dp = vec![0u32; (n + 1) * width];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[i * width + j] = if old_norm[i] == new_norm[j] {
                dp[(i + 1) * width + (j + 1)] + 1
            } else {
                dp[(i + 1) * width + j].max(dp[i * width + (j + 1)])
            };
        }
    }
    let mut ops = Vec::with_capacity(n + m);
    let (mut i, mut j) = (0usize, 0usize);
    while i < n && j < m {
        if old_norm[i] == new_norm[j] {
            ops.push(Op::Ctx { old: i, new: j });
            i += 1;
            j += 1;
        } else if dp[(i + 1) * width + j] >= dp[i * width + (j + 1)] {
            ops.push(Op::Del { old: i });
            i += 1;
        } else {
            ops.push(Op::Add { new: j });
            j += 1;
        }
    }
    while i < n {
        ops.push(Op::Del { old: i });
        i += 1;
    }
    while j < m {
        ops.push(Op::Add { new: j });
        j += 1;
    }
    ops
}

/// Build the condensed diff + exact additions/deletions counts for a modified symbol.
fn build_modified_diff(old_lines: &[String], new_lines: &[String]) -> (Vec<DiffLine>, u32, u32) {
    let ops = compute_ops(old_lines, new_lines);
    let mut additions = 0u32;
    let mut deletions = 0u32;
    for op in &ops {
        match op {
            Op::Add { .. } => additions = additions.saturating_add(1),
            Op::Del { .. } => deletions = deletions.saturating_add(1),
            Op::Ctx { .. } => {}
        }
    }
    let is_change: Vec<bool> = ops
        .iter()
        .map(|op| matches!(op, Op::Add { .. } | Op::Del { .. }))
        .collect();
    let mut out: Vec<DiffLine> = Vec::new();
    for (idx, op) in ops.iter().enumerate() {
        match *op {
            Op::Ctx { old, new } => {
                let near = (idx > 0 && idx - 1 < ops.len() && is_change[idx - 1])
                    || (idx + 1 < ops.len() && is_change[idx + 1]);
                if !near {
                    continue;
                }
                out.push(DiffLine {
                    kind: "ctx".to_string(),
                    text: new_lines[new].clone(),
                    old_line: Some((old + 1) as u32),
                    new_line: Some((new + 1) as u32),
                });
            }
            Op::Del { old } => out.push(DiffLine {
                kind: "del".to_string(),
                text: old_lines[old].clone(),
                old_line: Some((old + 1) as u32),
                new_line: None,
            }),
            Op::Add { new } => out.push(DiffLine {
                kind: "add".to_string(),
                text: new_lines[new].clone(),
                old_line: None,
                new_line: Some((new + 1) as u32),
            }),
        }
        if out.len() >= MAX_DIFF_LINES {
            break;
        }
    }
    (out, additions, deletions)
}

fn added_diff(lines: &[String]) -> Vec<DiffLine> {
    lines
        .iter()
        .take(MAX_DIFF_LINES)
        .enumerate()
        .map(|(i, text)| DiffLine {
            kind: "add".to_string(),
            text: text.clone(),
            old_line: None,
            new_line: Some((i + 1) as u32),
        })
        .collect()
}

fn deleted_diff(lines: &[String]) -> Vec<DiffLine> {
    lines
        .iter()
        .take(MAX_DIFF_LINES)
        .enumerate()
        .map(|(i, text)| DiffLine {
            kind: "del".to_string(),
            text: text.clone(),
            old_line: Some((i + 1) as u32),
            new_line: None,
        })
        .collect()
}

type EdgeKey = (String, String, String, Option<u32>, Option<u32>);

/// Diff two graph DBs and return changed non-file symbols plus their local neighborhood.
pub fn diff_graphs(
    base_db: &Path,
    base_root: &Path,
    head_db: &Path,
    head_root: &Path,
) -> Result<ReviewGraphPayload> {
    let base_all = load_nodes(base_db)?;
    let head_all = load_nodes(head_db)?;

    // Symbols only (file nodes are never reported as symbol changes).
    let base_symbols: BTreeMap<&str, &NodeRef> = base_all
        .iter()
        .filter(|(_, n)| n.kind != "file")
        .map(|(id, n)| (id.as_str(), n))
        .collect();
    let head_symbols: BTreeMap<&str, &NodeRef> = head_all
        .iter()
        .filter(|(_, n)| n.kind != "file")
        .map(|(id, n)| (id.as_str(), n))
        .collect();

    let all_ids: BTreeSet<&str> = base_symbols
        .keys()
        .chain(head_symbols.keys())
        .copied()
        .collect();

    let mut symbols: Vec<SymbolChange> = Vec::new();
    for id in all_ids {
        match (base_symbols.get(id), head_symbols.get(id)) {
            (None, Some(head_node)) => {
                let new_lines = source_slice(head_root, head_node);
                let additions = new_lines.len() as u32;
                let diff = added_diff(&new_lines);
                symbols.push(SymbolChange {
                    node: (*head_node).clone(),
                    change: "added".to_string(),
                    additions,
                    deletions: 0,
                    diff,
                });
            }
            (Some(base_node), None) => {
                let old_lines = source_slice(base_root, base_node);
                let deletions = old_lines.len() as u32;
                let diff = deleted_diff(&old_lines);
                symbols.push(SymbolChange {
                    node: (*base_node).clone(),
                    change: "deleted".to_string(),
                    additions: 0,
                    deletions,
                    diff,
                });
            }
            (Some(base_node), Some(head_node)) => {
                let old_lines = source_slice(base_root, base_node);
                let new_lines = source_slice(head_root, head_node);
                let source_changed = normalized_text(&old_lines) != normalized_text(&new_lines);
                let signature_changed = base_node.signature != head_node.signature;
                if !source_changed && !signature_changed {
                    continue;
                }
                let (diff, additions, deletions) = build_modified_diff(&old_lines, &new_lines);
                symbols.push(SymbolChange {
                    node: (*head_node).clone(),
                    change: "modified".to_string(),
                    additions,
                    deletions,
                    diff,
                });
            }
            (None, None) => {}
        }
    }

    symbols.sort_by(|a, b| {
        (
            a.node.file_path.as_str(),
            a.node.start_line,
            a.node.name.as_str(),
            a.node.id.as_str(),
        )
            .cmp(&(
                b.node.file_path.as_str(),
                b.node.start_line,
                b.node.name.as_str(),
                b.node.id.as_str(),
            ))
    });
    symbols.truncate(MAX_SYMBOLS);

    // ---- Neighborhood across both graphs ----
    let changed_ids: HashSet<String> = symbols.iter().map(|s| s.node.id.clone()).collect();
    let mut edge_map: BTreeMap<EdgeKey, EdgeInfo> = BTreeMap::new();
    for db in [base_db, head_db] {
        for edge in load_edges(db)? {
            if !NEIGHBOR_EDGE_KINDS.contains(&edge.kind.as_str()) {
                continue;
            }
            if !changed_ids.contains(&edge.source) && !changed_ids.contains(&edge.target) {
                continue;
            }
            let key = (
                edge.source.clone(),
                edge.target.clone(),
                edge.kind.clone(),
                edge.line,
                edge.column,
            );
            edge_map.insert(key, edge);
        }
    }
    let edges_all: Vec<EdgeInfo> = edge_map.into_values().collect();

    // Connection counts from each non-changed endpoint to changed nodes.
    let mut neighbor_counts: BTreeMap<String, usize> = BTreeMap::new();
    for edge in &edges_all {
        if changed_ids.contains(&edge.source) && !changed_ids.contains(&edge.target) {
            *neighbor_counts.entry(edge.target.clone()).or_insert(0) += 1;
        }
        if changed_ids.contains(&edge.target) && !changed_ids.contains(&edge.source) {
            *neighbor_counts.entry(edge.source.clone()).or_insert(0) += 1;
        }
    }

    let mut neighbor_refs: Vec<(String, NodeRef, usize)> = Vec::new();
    for (id, count) in neighbor_counts {
        let node = head_all
            .get(&id)
            .or_else(|| base_all.get(&id))
            .cloned();
        if let Some(node) = node {
            neighbor_refs.push((id, node, count));
        }
    }
    neighbor_refs.sort_by(|a, b| {
        b.2.cmp(&a.2)
            .then_with(|| a.1.name.cmp(&b.1.name))
            .then_with(|| a.1.qualified_name.cmp(&b.1.qualified_name))
            .then_with(|| a.0.cmp(&b.0))
    });
    neighbor_refs.truncate(MAX_NEIGHBORS);
    let neighbor_ids: HashSet<String> = neighbor_refs.iter().map(|(id, _, _)| id.clone()).collect();
    let neighbors: Vec<NodeRef> = neighbor_refs.into_iter().map(|(_, node, _)| node).collect();

    let mut allowed: HashSet<String> = changed_ids;
    allowed.extend(neighbor_ids);
    let mut edges: Vec<EdgeInfo> = edges_all
        .into_iter()
        .filter(|e| allowed.contains(&e.source) && allowed.contains(&e.target))
        .collect();
    edges.truncate(MAX_EDGES);

    Ok(ReviewGraphPayload {
        symbols,
        neighbors,
        edges,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(s: &[&str]) -> Vec<String> {
        s.iter().map(|l| l.to_string()).collect()
    }

    #[test]
    fn lcs_condenses_context_and_counts_full_changes() {
        let old = lines(&["a", "b", "c", "d", "e"]);
        let new = lines(&["a", "x", "c", "d", "y"]);
        let (diff, adds, dels) = build_modified_diff(&old, &new);
        assert_eq!((adds, dels), (2, 2));
        // Context lines are kept only when adjacent to a change.
        let kinds: Vec<&str> = diff.iter().map(|d| d.kind.as_str()).collect();
        assert_eq!(kinds, vec!["ctx", "del", "add", "ctx", "ctx", "del", "add"]);
        assert_eq!(diff[0].old_line, Some(1));
        assert_eq!(diff[0].new_line, Some(1));
        assert_eq!(diff[1].old_line, Some(2));
        assert_eq!(diff[1].new_line, None);
        assert_eq!(diff[2].old_line, None);
        assert_eq!(diff[2].new_line, Some(2));
        assert_eq!(diff[3].old_line, Some(3));
        assert_eq!(diff[3].new_line, Some(3));
        assert_eq!(diff[4].old_line, Some(4));
        assert_eq!(diff[4].new_line, Some(4));
        assert_eq!(diff[5].old_line, Some(5));
        assert_eq!(diff[6].new_line, Some(5));
        assert_eq!(diff[6].old_line, None);
    }

    #[test]
    fn large_symbols_fall_back_and_diffs_are_capped() {
        let old: Vec<String> = (0..900).map(|i| format!("old {i}")).collect();
        let new: Vec<String> = (0..900).map(|i| format!("new {i}")).collect();
        let (diff, adds, dels) = build_modified_diff(&old, &new);
        assert_eq!((adds, dels), (900, 900), "counts are exact before the cap");
        assert_eq!(diff.len(), MAX_DIFF_LINES);
        assert!(diff.iter().all(|d| d.kind == "del"));
    }

    #[test]
    fn trailing_whitespace_and_crlf_are_normalized_for_comparison() {
        let old = lines(&["fn x() {", "  return 1;", "}"]);
        let new = lines(&["fn x() {  ", "  return 1;\t", "}"]);
        assert_eq!(normalized_text(&old), normalized_text(&new));
    }
}
