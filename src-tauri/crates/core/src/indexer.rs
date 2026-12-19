//! Full-project indexing pipeline: scan -> extract -> resolve -> finalize.

use std::fs;
use std::path::Path;
use std::time::Instant;

use anyhow::{Context, Result};
use rusqlite::{Connection, OpenFlags};
use sha2::{Digest, Sha256};

use crate::extract;
use crate::resolve;
use crate::store;
use crate::walker;

pub use crate::model::{IndexOptions, IndexProgress, IndexSummary};

/// SHA-256 hex digest of arbitrary bytes.
pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

fn emit(
    on_progress: &(dyn Fn(IndexProgress) + Send + Sync),
    phase: &str,
    current: usize,
    total: usize,
    current_file: Option<String>,
    message: Option<String>,
) {
    on_progress(IndexProgress {
        phase: phase.to_string(),
        current,
        total,
        current_file,
        message,
    });
}

/// Full rebuild of the graph with default [`IndexOptions`].
pub fn index_project(
    root: &Path,
    db_path: &Path,
    on_progress: &(dyn Fn(IndexProgress) + Send + Sync),
) -> Result<IndexSummary> {
    index_project_with_options(root, db_path, &IndexOptions::default(), on_progress)
}

/// Full rebuild of the graph: drops and recreates graph tables, scans files,
/// extracts symbols/references, resolves edges and stores metadata.
pub fn index_project_with_options(
    root: &Path,
    db_path: &Path,
    options: &IndexOptions,
    on_progress: &(dyn Fn(IndexProgress) + Send + Sync),
) -> Result<IndexSummary> {
    let started = Instant::now();

    if let Some(parent) = db_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .with_context(|| format!("failed to create database directory {}", parent.display()))?;
        }
    }

    let mut conn = store::open(db_path)?;
    store::reset_schema(&conn)?;

    // ---- scanning ---------------------------------------------------------
    emit(on_progress, "scanning", 0, 0, None, Some("Scanning project files".to_string()));
    let walk = walker::walk_project(root, options)?;
    let files = walk.files;
    let total = files.len();
    let mut errors = walk.errors;
    emit(
        on_progress,
        "scanning",
        total,
        total,
        None,
        Some(format!(
            "Found {} source file(s), skipped {}",
            total, walk.skipped
        )),
    );

    // ---- extracting -------------------------------------------------------
    let indexed_at = store::now_ms();
    let mut files_indexed = 0usize;
    {
        let tx = conn.transaction()?;
        if total == 0 {
            emit(on_progress, "extracting", 0, 0, None, None);
        }
        for (i, file) in files.iter().enumerate() {
            emit(
                on_progress,
                "extracting",
                i,
                total,
                Some(file.path.clone()),
                None,
            );
            let bytes = match fs::read(&file.abs_path) {
                Ok(b) => b,
                Err(e) => {
                    errors.push(format!("{}: {e}", file.path));
                    continue;
                }
            };
            let content_hash = sha256_hex(&bytes);
            let content = match String::from_utf8(bytes) {
                Ok(s) => s,
                Err(_) => {
                    errors.push(format!("{}: file is not valid UTF-8", file.path));
                    continue;
                }
            };
            let result = match extract::extract_file(&file.path, &file.language, &content) {
                Ok(r) => r,
                Err(e) => {
                    errors.push(format!("{}: {e}", file.path));
                    continue;
                }
            };

            // `files.node_count` counts symbols (nodes excluding the file node itself).
            let symbol_count = result.nodes.iter().filter(|n| n.kind != "file").count() as i64;
            store::insert_file(
                &tx,
                &file.path,
                &content_hash,
                &file.language,
                file.size as i64,
                file.mtime,
                indexed_at,
                symbol_count,
            )?;
            for node in &result.nodes {
                store::insert_node(&tx, &file.path, &file.language, node, indexed_at)?;
            }
            for edge in &result.edges {
                store::insert_extracted_edge(&tx, edge)?;
            }
            for r in &result.refs {
                store::insert_ref(&tx, &file.path, r)?;
            }
            for b in &result.bindings {
                store::insert_binding(&tx, &file.path, b)?;
            }
            for a in &result.export_aliases {
                store::insert_export_alias(&tx, &file.path, a)?;
            }
            files_indexed += 1;
        }
        emit(
            on_progress,
            "extracting",
            total,
            total,
            None,
            Some(format!("Extracted {files_indexed} file(s)")),
        );
        tx.commit()?;
    }

    // ---- resolving --------------------------------------------------------
    emit(
        on_progress,
        "resolving",
        0,
        files_indexed,
        None,
        Some("Resolving imports and references".to_string()),
    );
    {
        let tx = conn.transaction()?;
        let stats = resolve::resolve_all(&tx, root)?;
        let finished_at = store::now_ms();
        store::set_meta(&tx, "last_indexed_at", &finished_at.to_string())?;
        store::set_meta(&tx, "extractor_version", store::EXTRACTOR_VERSION)?;
        store::set_meta(&tx, "schema_version", store::SCHEMA_VERSION)?;
        tx.commit()?;
        let _ = stats;
    }
    emit(
        on_progress,
        "resolving",
        files_indexed,
        files_indexed,
        None,
        None,
    );

    // ---- finalize ---------------------------------------------------------
    let nodes: i64 = conn.query_row("SELECT COUNT(*) FROM nodes", [], |r| r.get(0))?;
    let edges: i64 = conn.query_row("SELECT COUNT(*) FROM edges", [], |r| r.get(0))?;
    let unresolved: i64 = conn.query_row(
        "SELECT COUNT(*) FROM unresolved_refs WHERE status = 'failed'",
        [],
        |r| r.get(0),
    )?;
    let duration_ms = started.elapsed().as_millis() as u64;
    emit(
        on_progress,
        "done",
        files_indexed,
        total,
        None,
        Some(format!(
            "Indexed {files_indexed} file(s): {nodes} nodes, {edges} edges, {unresolved} unresolved"
        )),
    );
    Ok(IndexSummary {
        files_indexed,
        files_skipped: walk.skipped,
        nodes: nodes.max(0) as usize,
        edges: edges.max(0) as usize,
        unresolved: unresolved.max(0) as usize,
        duration_ms,
        errors,
    })
}

/// True when `db_path` points to a completed index (has `meta.last_indexed_at`).
pub fn has_index(db_path: &Path) -> bool {
    if !db_path.exists() {
        return false;
    }
    let Ok(conn) = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return false;
    };
    let found: rusqlite::Result<String> = conn.query_row(
        "SELECT value FROM meta WHERE key = 'last_indexed_at'",
        [],
        |r| r.get(0),
    );
    found.is_ok()
}
