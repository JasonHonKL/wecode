//! SQLite persistence layer for the code graph.

use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use rusqlite::{params, Connection, Row};

use crate::extract::{ExtractedBinding, ExtractedEdge, ExtractedExportAlias, ExtractedNode, ExtractedRef};
use crate::model::{NodeInfo, NodeRef};

/// Version of the on-disk graph schema.
pub const SCHEMA_VERSION: &str = "1";
/// Shared SQLite database schema generation (`PRAGMA user_version`).
///
/// `wecode-core` and `wecode-explain` share one database file, so both crates
/// use the same generation number. Generation 2 added the internal
/// `extracted_refs` table used for incremental re-resolution.
pub const DB_USER_VERSION: i64 = 2;
/// Version tag of the extractor, stored in `meta.extractor_version`.
pub const EXTRACTOR_VERSION: &str = concat!("wecode-core-", env!("CARGO_PKG_VERSION"));

/// Column list matching [`read_node_ref`] (9 columns, starting at `offset`).
pub const NODE_REF_COLS: &str =
    "id, kind, name, qualified_name, file_path, start_line, end_line, signature, is_exported";

/// Column list matching [`read_node_info`] (15 columns, starting at `offset`).
pub const NODE_INFO_COLS: &str = "id, kind, name, qualified_name, file_path, start_line, end_line, \
    signature, language, docstring, start_col, end_col, is_exported, is_async, updated_at";

/// Current unix time in milliseconds.
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Open (creating if needed) the SQLite database in WAL mode.
pub fn open(db_path: &Path) -> Result<Connection> {
    if let Some(parent) = db_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("failed to create db directory {}", parent.display()))?;
        }
    }
    let conn = Connection::open(db_path)
        .with_context(|| format!("failed to open database {}", db_path.display()))?;
    conn.busy_timeout(Duration::from_secs(10))?;
    // WAL + relaxed sync for fast rebuilds; ignore failures for in-memory DBs.
    let _ = conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA foreign_keys = OFF;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -20000;",
    );
    Ok(conn)
}

/// Read the shared SQLite schema generation.
pub fn user_version(conn: &Connection) -> i64 {
    conn.query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap_or(0)
}

/// Return true when an ordinary table exists in the database.
pub fn table_exists(conn: &Connection, name: &str) -> Result<bool> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
        params![name],
        |r| r.get(0),
    )?;
    Ok(count > 0)
}

/// Idempotently upgrade an existing database to [`DB_USER_VERSION`].
///
/// Every step is `CREATE ... IF NOT EXISTS` so existing graph rows and tables
/// owned by `wecode-explain` (annotations, threads, messages) are preserved.
/// Returns the generation observed before migration.
pub fn migrate_schema(conn: &Connection) -> Result<i64> {
    let previous = user_version(conn);
    if previous < DB_USER_VERSION || !table_exists(conn, "extracted_refs")? {
        init_schema(conn)?;
    }
    Ok(previous)
}

/// Create all graph tables, indexes, FTS table and triggers if they do not exist.
pub fn init_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS files (
            path TEXT PRIMARY KEY,
            content_hash TEXT NOT NULL,
            language TEXT NOT NULL,
            size INTEGER NOT NULL,
            modified_at INTEGER NOT NULL,
            indexed_at INTEGER NOT NULL,
            node_count INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS nodes (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            name TEXT NOT NULL,
            qualified_name TEXT NOT NULL,
            file_path TEXT NOT NULL,
            language TEXT NOT NULL,
            start_line INTEGER NOT NULL,
            end_line INTEGER NOT NULL,
            start_col INTEGER NOT NULL,
            end_col INTEGER NOT NULL,
            signature TEXT,
            docstring TEXT,
            visibility TEXT,
            is_exported INTEGER NOT NULL DEFAULT 0,
            is_async INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS edges (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            source TEXT NOT NULL,
            target TEXT NOT NULL,
            kind TEXT NOT NULL,
            line INTEGER,
            col INTEGER,
            confidence REAL NOT NULL DEFAULT 1.0,
            provenance TEXT NOT NULL DEFAULT 'tree-sitter',
            metadata TEXT
        );

        -- Edge identity: SQLite does not allow expressions inside a table-level
        -- UNIQUE constraint, so the contract's identity rule is a unique index.
        CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_identity
            ON edges(source, target, kind, IFNULL(line, -1), IFNULL(col, -1));

        CREATE TABLE IF NOT EXISTS unresolved_refs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            from_node_id TEXT NOT NULL,
            reference_name TEXT NOT NULL,
            reference_kind TEXT NOT NULL,
            line INTEGER NOT NULL,
            col INTEGER NOT NULL,
            file_path TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending'
        );

        CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
            name,
            qualified_name,
            signature,
            docstring,
            content='nodes',
            content_rowid='rowid'
        );

        CREATE TRIGGER IF NOT EXISTS nodes_ai AFTER INSERT ON nodes BEGIN
            INSERT INTO nodes_fts(rowid, name, qualified_name, signature, docstring)
            VALUES (new.rowid, new.name, new.qualified_name, new.signature, new.docstring);
        END;

        CREATE TRIGGER IF NOT EXISTS nodes_ad AFTER DELETE ON nodes BEGIN
            INSERT INTO nodes_fts(nodes_fts, rowid, name, qualified_name, signature, docstring)
            VALUES ('delete', old.rowid, old.name, old.qualified_name, old.signature, old.docstring);
        END;

        CREATE TRIGGER IF NOT EXISTS nodes_au AFTER UPDATE ON nodes BEGIN
            INSERT INTO nodes_fts(nodes_fts, rowid, name, qualified_name, signature, docstring)
            VALUES ('delete', old.rowid, old.name, old.qualified_name, old.signature, old.docstring);
            INSERT INTO nodes_fts(rowid, name, qualified_name, signature, docstring)
            VALUES (new.rowid, new.name, new.qualified_name, new.signature, new.docstring);
        END;

        CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        -- Internal helper tables (not part of the public wire contract).
        CREATE TABLE IF NOT EXISTS ref_meta (
            ref_id INTEGER PRIMARY KEY,
            is_member INTEGER NOT NULL DEFAULT 0,
            receiver TEXT,
            enclosing_class TEXT
        );

        CREATE TABLE IF NOT EXISTS import_bindings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            file_path TEXT NOT NULL,
            module_specifier TEXT NOT NULL,
            local_name TEXT NOT NULL,
            imported_name TEXT NOT NULL,
            kind TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS export_aliases (
            file_path TEXT NOT NULL,
            exported_name TEXT NOT NULL,
            local_name TEXT NOT NULL,
            PRIMARY KEY (file_path, exported_name, local_name)
        );

        -- Persistent snapshot of every extracted reference (including ones
        -- already resolved into edges) so incremental re-indexing can rebuild
        -- resolution edges without re-parsing unchanged files.
        CREATE TABLE IF NOT EXISTS extracted_refs (
            id INTEGER PRIMARY KEY,
            from_node_id TEXT NOT NULL,
            reference_name TEXT NOT NULL,
            reference_kind TEXT NOT NULL,
            line INTEGER NOT NULL,
            col INTEGER NOT NULL,
            file_path TEXT NOT NULL,
            is_member INTEGER NOT NULL DEFAULT 0,
            receiver TEXT,
            enclosing_class TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_nodes_file_path ON nodes(file_path);
        CREATE INDEX IF NOT EXISTS idx_nodes_name ON nodes(name);
        CREATE INDEX IF NOT EXISTS idx_nodes_qualified_name ON nodes(qualified_name);
        CREATE INDEX IF NOT EXISTS idx_edges_source_kind ON edges(source, kind);
        CREATE INDEX IF NOT EXISTS idx_edges_target_kind ON edges(target, kind);
        CREATE INDEX IF NOT EXISTS idx_edges_kind ON edges(kind);
        CREATE INDEX IF NOT EXISTS idx_unresolved_status_kind ON unresolved_refs(status, reference_kind);
        CREATE INDEX IF NOT EXISTS idx_unresolved_from ON unresolved_refs(from_node_id);
        CREATE INDEX IF NOT EXISTS idx_import_bindings_file ON import_bindings(file_path);
        CREATE INDEX IF NOT EXISTS idx_extracted_refs_file ON extracted_refs(file_path);
        "#,
    )
    .context("failed to initialize graph schema")?;
    conn.execute(
        "INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', ?1)",
        params![SCHEMA_VERSION],
    )?;
    conn.execute(
        "INSERT OR IGNORE INTO meta(key, value) VALUES ('extractor_version', ?1)",
        params![EXTRACTOR_VERSION],
    )?;
    if user_version(conn) < DB_USER_VERSION {
        conn.execute_batch(&format!("PRAGMA user_version = {DB_USER_VERSION};"))?;
    }
    Ok(())
}

/// Drop all graph tables (and internal helper tables) and recreate them.
///
/// Tables owned by other crates (annotations, threads, ...) are left untouched.
pub fn reset_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        r#"
        DROP TRIGGER IF EXISTS nodes_ai;
        DROP TRIGGER IF EXISTS nodes_ad;
        DROP TRIGGER IF EXISTS nodes_au;
        DROP TABLE IF EXISTS nodes_fts;
        DROP TABLE IF EXISTS extracted_refs;
        DROP TABLE IF EXISTS ref_meta;
        DROP TABLE IF EXISTS import_bindings;
        DROP TABLE IF EXISTS export_aliases;
        DROP TABLE IF EXISTS unresolved_refs;
        DROP TABLE IF EXISTS edges;
        DROP TABLE IF EXISTS nodes;
        DROP TABLE IF EXISTS files;
        DROP TABLE IF EXISTS meta;
        "#,
    )
    .context("failed to reset graph schema")?;
    init_schema(conn)
}

/// Read a meta value.
pub fn get_meta(conn: &Connection, key: &str) -> Result<Option<String>> {
    use rusqlite::OptionalExtension;
    let value = conn
        .query_row("SELECT value FROM meta WHERE key = ?1", params![key], |r| r.get::<_, String>(0))
        .optional()?;
    Ok(value)
}

/// Write a meta value.
pub fn set_meta(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO meta(key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

/// Insert a row into `files`.
#[allow(clippy::too_many_arguments)]
pub fn insert_file(
    conn: &Connection,
    path: &str,
    content_hash: &str,
    language: &str,
    size: i64,
    modified_at: i64,
    indexed_at: i64,
    node_count: i64,
) -> Result<()> {
    let mut stmt = conn.prepare_cached(
        "INSERT INTO files(path, content_hash, language, size, modified_at, indexed_at, node_count)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    )?;
    stmt.execute(params![
        path,
        content_hash,
        language,
        size,
        modified_at,
        indexed_at,
        node_count
    ])?;
    Ok(())
}

/// Update file metadata when only the modification time / size changed but the
/// content hash is identical, without touching extracted symbols.
pub fn update_file_stat(
    conn: &Connection,
    path: &str,
    size: i64,
    modified_at: i64,
) -> Result<()> {
    let mut stmt =
        conn.prepare_cached("UPDATE files SET size = ?2, modified_at = ?3 WHERE path = ?1")?;
    stmt.execute(params![path, size, modified_at])?;
    Ok(())
}

/// Stored metadata for one indexed file (used by incremental re-indexing).
#[derive(Debug, Clone)]
pub struct FileRow {
    pub path: String,
    pub content_hash: String,
    pub language: String,
    pub size: i64,
    pub modified_at: i64,
    pub node_count: i64,
}

/// Load all rows from `files`, keyed by path.
pub fn load_files(conn: &Connection) -> Result<std::collections::HashMap<String, FileRow>> {
    let mut stmt = conn.prepare(
        "SELECT path, content_hash, language, size, modified_at, node_count FROM files",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(FileRow {
            path: row.get(0)?,
            content_hash: row.get(1)?,
            language: row.get(2)?,
            size: row.get(3)?,
            modified_at: row.get(4)?,
            node_count: row.get(5)?,
        })
    })?;
    let mut out = std::collections::HashMap::new();
    for row in rows {
        let row = row?;
        out.insert(row.path.clone(), row);
    }
    Ok(out)
}

/// Remove every graph/extraction row owned by `file_path`.
///
/// Edges touching nodes in the file are removed as well; resolution edges are
/// rebuilt globally by the incremental pipeline afterwards.
pub fn delete_file_data(conn: &Connection, file_path: &str) -> Result<()> {
    conn.prepare_cached(
        "DELETE FROM ref_meta WHERE ref_id IN
            (SELECT id FROM unresolved_refs WHERE file_path = ?1)",
    )?
    .execute(params![file_path])?;
    conn.prepare_cached("DELETE FROM unresolved_refs WHERE file_path = ?1")?
        .execute(params![file_path])?;
    conn.prepare_cached(
        "DELETE FROM edges WHERE source IN (SELECT id FROM nodes WHERE file_path = ?1)
            OR target IN (SELECT id FROM nodes WHERE file_path = ?1)",
    )?
    .execute(params![file_path])?;
    conn.prepare_cached("DELETE FROM nodes WHERE file_path = ?1")?
        .execute(params![file_path])?;
    conn.prepare_cached("DELETE FROM extracted_refs WHERE file_path = ?1")?
        .execute(params![file_path])?;
    conn.prepare_cached("DELETE FROM import_bindings WHERE file_path = ?1")?
        .execute(params![file_path])?;
    conn.prepare_cached("DELETE FROM export_aliases WHERE file_path = ?1")?
        .execute(params![file_path])?;
    conn.prepare_cached("DELETE FROM files WHERE path = ?1")?
        .execute(params![file_path])?;
    Ok(())
}

/// Delete all edges produced by the resolution pass so they can be rebuilt
/// from [`extracted_refs`]. Structural `contains` / `exports` edges are kept.
pub fn delete_resolution_edges(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "DELETE FROM edges WHERE kind IN
            ('imports', 'calls', 'instantiates', 'extends', 'implements', 'references');",
    )?;
    Ok(())
}

/// Rebuild `unresolved_refs` + `ref_meta` from the complete extracted reference
/// snapshot. The resolver consumes pending rows and leaves only failures, so
/// this preserves the public/query behavior while enabling incremental sync.
pub fn restore_refs_from_extracted(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "DELETE FROM ref_meta;
         DELETE FROM unresolved_refs;
         INSERT INTO unresolved_refs
            (id, from_node_id, reference_name, reference_kind, line, col, file_path, status)
         SELECT id, from_node_id, reference_name, reference_kind, line, col, file_path, 'pending'
         FROM extracted_refs ORDER BY id;
         INSERT INTO ref_meta(ref_id, is_member, receiver, enclosing_class)
         SELECT id, is_member, receiver, enclosing_class FROM extracted_refs
         WHERE is_member != 0 OR receiver IS NOT NULL OR enclosing_class IS NOT NULL;",
    )?;
    Ok(())
}

/// Insert an extracted node into `nodes` (FTS is kept in sync by triggers).
pub fn insert_node(
    conn: &Connection,
    file_path: &str,
    language: &str,
    node: &ExtractedNode,
    updated_at: i64,
) -> Result<()> {
    let mut stmt = conn.prepare_cached(
        "INSERT INTO nodes(
            id, kind, name, qualified_name, file_path, language,
            start_line, end_line, start_col, end_col, signature, docstring,
            visibility, is_exported, is_async, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
    )?;
    stmt.execute(params![
        node.id,
        node.kind,
        node.name,
        node.qualified_name,
        file_path,
        language,
        node.start_line as i64,
        node.end_line as i64,
        node.start_col as i64,
        node.end_col as i64,
        node.signature,
        node.docstring,
        node.visibility,
        if node.is_exported { 1i64 } else { 0i64 },
        if node.is_async { 1i64 } else { 0i64 },
        updated_at,
    ])?;
    Ok(())
}

/// Insert an edge, ignoring duplicates on the unique identity index.
///
/// Returns `true` when a new row was inserted.
pub fn insert_edge(
    conn: &Connection,
    source: &str,
    target: &str,
    kind: &str,
    line: Option<u32>,
    col: Option<u32>,
    confidence: f64,
    provenance: &str,
    metadata: Option<&str>,
) -> Result<bool> {
    let mut stmt = conn.prepare_cached(
        "INSERT OR IGNORE INTO edges(source, target, kind, line, col, confidence, provenance, metadata)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
    )?;
    let changed = stmt.execute(params![
        source,
        target,
        kind,
        line.map(|v| v as i64),
        col.map(|v| v as i64),
        confidence,
        provenance,
        metadata
    ])?;
    Ok(changed > 0)
}

/// Insert an extracted edge with the default `tree-sitter` provenance.
pub fn insert_extracted_edge(conn: &Connection, edge: &ExtractedEdge) -> Result<bool> {
    insert_edge(
        conn,
        &edge.source,
        &edge.target,
        &edge.kind,
        edge.line,
        edge.col,
        edge.confidence,
        "tree-sitter",
        None,
    )
}

/// Insert an unresolved reference, its optional metadata row and the persistent
/// snapshot row used for incremental re-resolution.
pub fn insert_ref(conn: &Connection, file_path: &str, r: &ExtractedRef) -> Result<i64> {
    conn.prepare_cached(
        "INSERT INTO unresolved_refs(from_node_id, reference_name, reference_kind, line, col, file_path, status)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending')",
    )?
    .execute(params![
        r.from_node_id,
        r.reference_name,
        r.reference_kind,
        r.line as i64,
        r.col as i64,
        file_path
    ])?;
    let id = conn.last_insert_rowid();
    if r.is_member || r.receiver.is_some() || r.enclosing_class.is_some() {
        conn.prepare_cached(
            "INSERT OR REPLACE INTO ref_meta(ref_id, is_member, receiver, enclosing_class)
             VALUES (?1, ?2, ?3, ?4)",
        )?
        .execute(params![
            id,
            if r.is_member { 1i64 } else { 0i64 },
            r.receiver,
            r.enclosing_class
        ])?;
    }
    conn.prepare_cached(
        "INSERT OR REPLACE INTO extracted_refs
            (id, from_node_id, reference_name, reference_kind, line, col, file_path,
             is_member, receiver, enclosing_class)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
    )?
    .execute(params![
        id,
        r.from_node_id,
        r.reference_name,
        r.reference_kind,
        r.line as i64,
        r.col as i64,
        file_path,
        if r.is_member { 1i64 } else { 0i64 },
        r.receiver,
        r.enclosing_class
    ])?;
    Ok(id)
}

/// Insert an import binding for later symbol resolution.
pub fn insert_binding(conn: &Connection, file_path: &str, b: &ExtractedBinding) -> Result<()> {
    conn.prepare_cached(
        "INSERT INTO import_bindings(file_path, module_specifier, local_name, imported_name, kind)
         VALUES (?1, ?2, ?3, ?4, ?5)",
    )?
    .execute(params![
        file_path,
        b.module_specifier,
        b.local_name,
        b.imported_name,
        b.kind
    ])?;
    Ok(())
}

/// Insert an export alias (`export { local as exported }`, default exports, ...).
pub fn insert_export_alias(conn: &Connection, file_path: &str, a: &ExtractedExportAlias) -> Result<()> {
    conn.prepare_cached(
        "INSERT OR IGNORE INTO export_aliases(file_path, exported_name, local_name)
         VALUES (?1, ?2, ?3)",
    )?
    .execute(params![file_path, a.exported_name, a.local_name])?;
    Ok(())
}

/// Decode a `NodeRef` from a row whose columns start at `offset` following [`NODE_REF_COLS`].
pub fn read_node_ref(row: &Row, offset: usize) -> rusqlite::Result<NodeRef> {
    Ok(NodeRef {
        id: row.get(offset)?,
        kind: row.get(offset + 1)?,
        name: row.get(offset + 2)?,
        qualified_name: row.get(offset + 3)?,
        file_path: row.get(offset + 4)?,
        start_line: row.get::<_, i64>(offset + 5)? as u32,
        end_line: row.get::<_, i64>(offset + 6)? as u32,
        signature: row.get(offset + 7)?,
        is_exported: row.get::<_, i64>(offset + 8)? != 0,
    })
}

/// Decode a `NodeInfo` from a row whose columns start at `offset` following [`NODE_INFO_COLS`].
pub fn read_node_info(row: &Row, offset: usize) -> rusqlite::Result<NodeInfo> {
    Ok(NodeInfo {
        id: row.get(offset)?,
        kind: row.get(offset + 1)?,
        name: row.get(offset + 2)?,
        qualified_name: row.get(offset + 3)?,
        file_path: row.get(offset + 4)?,
        start_line: row.get::<_, i64>(offset + 5)? as u32,
        end_line: row.get::<_, i64>(offset + 6)? as u32,
        signature: row.get(offset + 7)?,
        language: row.get(offset + 8)?,
        docstring: row.get(offset + 9)?,
        start_column: row.get::<_, i64>(offset + 10)? as u32,
        end_column: row.get::<_, i64>(offset + 11)? as u32,
        is_exported: row.get::<_, i64>(offset + 12)? != 0,
        is_async: row.get::<_, i64>(offset + 13)? != 0,
        updated_at: row.get(offset + 14)?,
    })
}
