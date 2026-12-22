//! Project indexing pipeline: scan -> extract (in parallel) -> resolve -> finalize.
//!
//! [`index_project`] performs a deterministic full rebuild. [`index_project_incremental`]
//! keeps the existing graph and only re-parses added/changed files, then rebuilds
//! resolution edges from the persistent extracted-reference snapshot.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::time::Instant;

use anyhow::{Context, Result};
use rayon::prelude::*;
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

fn ensure_db_parent(db_path: &Path) -> Result<()> {
    if let Some(parent) = db_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).with_context(|| {
                format!("failed to create database directory {}", parent.display())
            })?;
        }
    }
    Ok(())
}

/// Result of reading + parsing one candidate source file (always owned, so it
/// can cross rayon worker threads safely).
struct ParsedFile {
    file: walker::SourceFile,
    content_hash: Option<String>,
    result: Option<extract::ExtractionResult>,
    error: Option<String>,
    /// True when incremental stat-check triggered a read but the content hash
    /// and language still match the stored row (no re-extraction needed).
    content_unchanged: bool,
}

fn parse_one(
    file: &walker::SourceFile,
    existing: Option<&HashMap<String, store::FileRow>>,
) -> ParsedFile {
    let mut out = ParsedFile {
        file: file.clone(),
        content_hash: None,
        result: None,
        error: None,
        content_unchanged: false,
    };
    let bytes = match fs::read(&file.abs_path) {
        Ok(b) => b,
        Err(e) => {
            out.error = Some(format!("{}: {e}", file.path));
            return out;
        }
    };
    let content_hash = sha256_hex(&bytes);
    out.content_hash = Some(content_hash.clone());

    if let Some(rows) = existing {
        if let Some(row) = rows.get(&file.path) {
            if row.content_hash == content_hash && row.language == file.language {
                out.content_unchanged = true;
                return out;
            }
        }
    }

    let content = match String::from_utf8(bytes) {
        Ok(s) => s,
        Err(_) => {
            out.error = Some(format!("{}: file is not valid UTF-8", file.path));
            return out;
        }
    };
    match extract::extract_file(&file.path, &file.language, &content) {
        Ok(result) => out.result = Some(result),
        Err(e) => out.error = Some(format!("{}: {e}", file.path)),
    }
    out
}

fn parse_parallel(
    files: &[walker::SourceFile],
    existing: Option<&HashMap<String, store::FileRow>>,
) -> Vec<ParsedFile> {
    files
        .par_iter()
        .map(|file| parse_one(file, existing))
        .collect()
}

/// Persist one extracted file and its symbols, structural edges, refs and
/// binding metadata. The caller owns the surrounding transaction.
fn insert_extraction(
    conn: &Connection,
    file: &walker::SourceFile,
    content_hash: &str,
    result: &extract::ExtractionResult,
    indexed_at: i64,
) -> Result<()> {
    // `files.node_count` counts symbols (nodes excluding the file node itself).
    let symbol_count = result.nodes.iter().filter(|n| n.kind != "file").count() as i64;
    store::insert_file(
        conn,
        &file.path,
        content_hash,
        &file.language,
        file.size as i64,
        file.mtime,
        indexed_at,
        symbol_count,
    )?;
    for node in &result.nodes {
        store::insert_node(conn, &file.path, &file.language, node, indexed_at)?;
    }
    for edge in &result.edges {
        store::insert_extracted_edge(conn, edge)?;
    }
    for r in &result.refs {
        store::insert_ref(conn, &file.path, r)?;
    }
    for b in &result.bindings {
        store::insert_binding(conn, &file.path, b)?;
    }
    for a in &result.export_aliases {
        store::insert_export_alias(conn, &file.path, a)?;
    }
    Ok(())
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
/// extracts symbols/references in parallel, resolves edges and stores metadata.
pub fn index_project_with_options(
    root: &Path,
    db_path: &Path,
    options: &IndexOptions,
    on_progress: &(dyn Fn(IndexProgress) + Send + Sync),
) -> Result<IndexSummary> {
    let started = Instant::now();
    ensure_db_parent(db_path)?;

    let mut conn = store::open(db_path)?;
    store::reset_schema(&conn)?;

    // ---- scanning ---------------------------------------------------------
    emit(
        on_progress,
        "scanning",
        0,
        0,
        None,
        Some("Scanning project files".to_string()),
    );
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

    // ---- extracting (parallel parse, deterministic insert order) ----------
    let indexed_at = store::now_ms();
    let parsed = parse_parallel(&files, None);
    let mut files_indexed = 0usize;
    {
        let tx = conn.transaction()?;
        if total == 0 {
            emit(on_progress, "extracting", 0, 0, None, None);
        }
        for (i, item) in parsed.iter().enumerate() {
            emit(
                on_progress,
                "extracting",
                i,
                total,
                Some(item.file.path.clone()),
                None,
            );
            if let Some(err) = &item.error {
                errors.push(err.clone());
                continue;
            }
            let Some(result) = &item.result else {
                continue;
            };
            let content_hash = item.content_hash.as_deref().unwrap_or("");
            insert_extraction(&tx, &item.file, content_hash, result, indexed_at)?;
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
        let _stats = resolve::resolve_all(&tx, root)?;
        let finished_at = store::now_ms();
        store::set_meta(&tx, "last_indexed_at", &finished_at.to_string())?;
        store::set_meta(&tx, "extractor_version", store::EXTRACTOR_VERSION)?;
        store::set_meta(&tx, "schema_version", store::SCHEMA_VERSION)?;
        tx.commit()?;
    }
    emit(
        on_progress,
        "resolving",
        files_indexed,
        files_indexed,
        None,
        None,
    );

    finalize_summary(
        &conn,
        started,
        files_indexed,
        walk.skipped,
        errors,
        on_progress,
    )
}

/// Incremental rebuild with default [`IndexOptions`].
pub fn index_project_incremental(
    root: &Path,
    db_path: &Path,
    on_progress: &(dyn Fn(IndexProgress) + Send + Sync),
) -> Result<IndexSummary> {
    index_project_incremental_with_options(root, db_path, &IndexOptions::default(), on_progress)
}

/// Incremental re-index: unchanged files keep their nodes and extraction
/// metadata; only added/changed files are parsed (in parallel), removed files
/// are deleted, and resolution edges are rebuilt from `extracted_refs`.
///
/// Falls back to a full rebuild for new databases, schema/extractor upgrades,
/// or databases created before persistent extracted refs existed.
pub fn index_project_incremental_with_options(
    root: &Path,
    db_path: &Path,
    options: &IndexOptions,
    on_progress: &(dyn Fn(IndexProgress) + Send + Sync),
) -> Result<IndexSummary> {
    let started = Instant::now();
    ensure_db_parent(db_path)?;

    let mut conn = store::open(db_path)?;
    let previous_user_version = store::user_version(&conn);
    let has_last_index = store::get_meta(&conn, "last_indexed_at")?.is_some();
    let same_extractor =
        store::get_meta(&conn, "extractor_version")?.as_deref() == Some(store::EXTRACTOR_VERSION);
    let same_schema =
        store::get_meta(&conn, "schema_version")?.as_deref() == Some(store::SCHEMA_VERSION);
    let has_files_table = store::table_exists(&conn, "files")?;
    let has_extracted_refs = store::table_exists(&conn, "extracted_refs")?;
    let legacy_db =
        has_files_table && (previous_user_version < store::DB_USER_VERSION || !has_extracted_refs);

    if !has_last_index || !same_extractor || !same_schema || legacy_db {
        drop(conn);
        return index_project_with_options(root, db_path, options, on_progress);
    }
    store::migrate_schema(&conn)?;

    // ---- scanning ---------------------------------------------------------
    emit(
        on_progress,
        "scanning",
        0,
        0,
        None,
        Some("Scanning project files".to_string()),
    );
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

    let existing = store::load_files(&conn)?;
    let walked: HashSet<&str> = files.iter().map(|f| f.path.as_str()).collect();
    let mut deleted: Vec<String> = existing
        .keys()
        .filter(|path| !walked.contains(path.as_str()))
        .cloned()
        .collect();
    deleted.sort();

    // Stat check avoids reading unchanged files; touched files are hashed and
    // only re-parsed when their content actually changed.
    let candidates: Vec<walker::SourceFile> = files
        .iter()
        .filter(|file| match existing.get(&file.path) {
            Some(row) => {
                row.language != file.language
                    || row.size != file.size as i64
                    || row.modified_at != file.mtime
            }
            None => true,
        })
        .cloned()
        .collect();

    let extracted = parse_parallel(&candidates, Some(&existing));
    if extracted.is_empty() {
        emit(
            on_progress,
            "extracting",
            0,
            0,
            None,
            Some("No changed files".to_string()),
        );
    }
    for (i, item) in extracted.iter().enumerate() {
        emit(
            on_progress,
            "extracting",
            i,
            extracted.len(),
            Some(item.file.path.clone()),
            None,
        );
    }
    if !extracted.is_empty() {
        emit(
            on_progress,
            "extracting",
            extracted.len(),
            extracted.len(),
            None,
            None,
        );
    }

    let indexed_at = store::now_ms();
    let mut to_delete = deleted;
    let mut to_insert: Vec<&ParsedFile> = Vec::new();
    let mut stat_updates: Vec<(String, i64, i64)> = Vec::new();
    for item in &extracted {
        if item.content_unchanged {
            stat_updates.push((
                item.file.path.clone(),
                item.file.size as i64,
                item.file.mtime,
            ));
            continue;
        }
        if existing.contains_key(&item.file.path) {
            to_delete.push(item.file.path.clone());
        }
        if let Some(err) = &item.error {
            errors.push(err.clone());
            continue;
        }
        if item.result.is_some() {
            to_insert.push(item);
        }
    }
    if !extracted.is_empty() {
        emit(
            on_progress,
            "extracting",
            extracted.len(),
            extracted.len(),
            None,
            Some(format!("Parsed {} changed file(s)", extracted.len())),
        );
    }

    let changed = !to_delete.is_empty() || !to_insert.is_empty();
    if !changed {
        if !stat_updates.is_empty() {
            let tx = conn.transaction()?;
            for (path, size, mtime) in &stat_updates {
                store::update_file_stat(&tx, path, *size, *mtime)?;
            }
            tx.commit()?;
        }
        let files_indexed: i64 = conn.query_row("SELECT COUNT(*) FROM files", [], |r| r.get(0))?;
        let files_indexed = files_indexed.max(0) as usize;
        emit(on_progress, "resolving", 0, 0, None, None);
        return finalize_summary(
            &conn,
            started,
            files_indexed,
            walk.skipped,
            errors,
            on_progress,
        );
    }

    // ---- updating + resolving --------------------------------------------
    emit(
        on_progress,
        "resolving",
        0,
        0,
        None,
        Some("Resolving imports and references".to_string()),
    );
    {
        let tx = conn.transaction()?;
        for path in &to_delete {
            store::delete_file_data(&tx, path)?;
        }
        for item in &to_insert {
            let Some(result) = &item.result else {
                continue;
            };
            let content_hash = item.content_hash.as_deref().unwrap_or("");
            insert_extraction(&tx, &item.file, content_hash, result, indexed_at)?;
        }
        for (path, size, mtime) in &stat_updates {
            store::update_file_stat(&tx, path, *size, *mtime)?;
        }
        // Resolution edges depend on the symbol tables of every file, so
        // rebuild them globally from the persistent extracted-refs snapshot
        // without re-parsing unchanged files.
        store::delete_resolution_edges(&tx)?;
        store::restore_refs_from_extracted(&tx)?;
        let _stats = resolve::resolve_all(&tx, root)?;
        let finished_at = store::now_ms();
        store::set_meta(&tx, "last_indexed_at", &finished_at.to_string())?;
        store::set_meta(&tx, "extractor_version", store::EXTRACTOR_VERSION)?;
        store::set_meta(&tx, "schema_version", store::SCHEMA_VERSION)?;
        tx.commit()?;
    }

    let files_indexed: i64 = conn.query_row("SELECT COUNT(*) FROM files", [], |r| r.get(0))?;
    let files_indexed = files_indexed.max(0) as usize;
    emit(
        on_progress,
        "resolving",
        files_indexed,
        files_indexed,
        None,
        None,
    );
    finalize_summary(
        &conn,
        started,
        files_indexed,
        walk.skipped,
        errors,
        on_progress,
    )
}

fn finalize_summary(
    conn: &Connection,
    started: Instant,
    files_indexed: usize,
    files_skipped: usize,
    errors: Vec<String>,
    on_progress: &(dyn Fn(IndexProgress) + Send + Sync),
) -> Result<IndexSummary> {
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
        files_indexed,
        None,
        Some(format!(
            "Indexed {files_indexed} file(s): {nodes} nodes, {edges} edges, {unresolved} unresolved"
        )),
    );
    Ok(IndexSummary {
        files_indexed,
        files_skipped,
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
