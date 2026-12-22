//! SQLite persistence for annotations, threads and messages.
//!
//! The DB file is shared with the graph engine (`wecode-core`), so every connection uses WAL +
//! a busy timeout and only ever creates its own tables with `CREATE TABLE IF NOT EXISTS`.

use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result};
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::brief::parse_brief;
use crate::model::{
    kind_for_target, AnnotationRecord, Brief, Citation, ThreadInfo, ThreadMessage,
};
use crate::util::{new_id, now_ms};

const BUSY_TIMEOUT_MS: u64 = 5_000;
/// Shared SQLite database schema generation (`PRAGMA user_version`). Kept in
/// sync with `wecode-core::store::DB_USER_VERSION` because both crates share
/// one database file.
pub const DB_USER_VERSION: i64 = 2;

/// Open the shared SQLite file, configure WAL/busy timeout and ensure explain tables exist.
pub fn open_db(db_path: &Path) -> Result<Connection> {
    if let Some(parent) = db_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("creating database directory {}", parent.display()))?;
        }
    }
    let conn = Connection::open(db_path)
        .with_context(|| format!("opening sqlite database {}", db_path.display()))?;
    conn.busy_timeout(Duration::from_millis(BUSY_TIMEOUT_MS))?;
    // `PRAGMA journal_mode` returns a row, so query it instead of `execute`.
    let _: String = conn
        .query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))
        .with_context(|| format!("enabling WAL on {}", db_path.display()))?;
    conn.execute_batch("PRAGMA synchronous=NORMAL;")?;
    ensure_tables(&conn)?;
    Ok(conn)
}

/// Create the explain-owned tables and indexes if they do not exist yet.
pub fn ensure_tables(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS annotations (
            id TEXT PRIMARY KEY,
            target_kind TEXT NOT NULL,
            target_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            payload TEXT NOT NULL,
            agent TEXT NOT NULL,
            model TEXT,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_annotations_target
            ON annotations(target_kind, target_id, created_at);

        CREATE TABLE IF NOT EXISTS threads (
            id TEXT PRIMARY KEY,
            target_kind TEXT NOT NULL,
            target_id TEXT NOT NULL,
            title TEXT NOT NULL,
            agent TEXT NOT NULL,
            session_id TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_threads_target
            ON threads(target_kind, target_id, updated_at);

        CREATE TABLE IF NOT EXISTS messages (
            id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            citations TEXT NOT NULL DEFAULT '[]',
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_messages_thread
            ON messages(thread_id, created_at);
        "#,
    )
    .context("creating explain tables")?;
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap_or(0);
    if version < DB_USER_VERSION {
        conn.execute_batch(&format!("PRAGMA user_version = {DB_USER_VERSION};"))?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Annotations
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct AnnotationRow {
    pub id: String,
    pub target_kind: String,
    pub target_id: String,
    pub kind: String,
    pub content_hash: String,
    pub payload: String,
    pub agent: String,
    pub model: Option<String>,
    pub created_at: i64,
}

impl AnnotationRow {
    /// Convert to the wire record, parsing the stored Brief payload (falling back to tolerant
    /// parsing if the stored JSON is somehow malformed).
    pub fn into_record(self, fresh: bool) -> AnnotationRecord {
        let payload: Brief = serde_json::from_str(&self.payload)
            .unwrap_or_else(|_| parse_brief(&self.payload));
        let kind = if self.kind.is_empty() {
            kind_for_target(&self.target_kind).unwrap_or("brief").to_string()
        } else {
            self.kind
        };
        AnnotationRecord {
            id: self.id,
            target_kind: self.target_kind,
            target_id: self.target_id,
            kind,
            content_hash: self.content_hash,
            payload,
            agent: self.agent,
            model: self.model,
            created_at: self.created_at,
            fresh,
        }
    }
}

/// Insert a new annotation row and return the full wire record (`fresh = true`).
#[allow(clippy::too_many_arguments)]
pub fn insert_annotation(
    conn: &Connection,
    target_kind: &str,
    target_id: &str,
    kind: &str,
    content_hash: &str,
    brief: &Brief,
    agent: &str,
    model: Option<String>,
) -> Result<AnnotationRecord> {
    let id = new_id("ann");
    let created_at = now_ms();
    let payload = serde_json::to_string(brief).context("serializing brief payload")?;
    conn.execute(
        "INSERT INTO annotations
            (id, target_kind, target_id, kind, content_hash, payload, agent, model, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            id,
            target_kind,
            target_id,
            kind,
            content_hash,
            payload,
            agent,
            model,
            created_at
        ],
    )
    .context("inserting annotation")?;
    Ok(AnnotationRecord {
        id,
        target_kind: target_kind.to_string(),
        target_id: target_id.to_string(),
        kind: kind.to_string(),
        content_hash: content_hash.to_string(),
        payload: brief.clone(),
        agent: agent.to_string(),
        model,
        created_at,
        fresh: true,
    })
}

/// Latest annotation row for a target (most recent `created_at`, rowid as tie-breaker).
pub fn latest_annotation(
    conn: &Connection,
    target_kind: &str,
    target_id: &str,
) -> Result<Option<AnnotationRow>> {
    let row = conn
        .query_row(
            "SELECT id, target_kind, target_id, kind, content_hash, payload, agent, model, created_at
             FROM annotations
             WHERE target_kind = ?1 AND target_id = ?2
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1",
            params![target_kind, target_id],
            |row| {
                Ok(AnnotationRow {
                    id: row.get(0)?,
                    target_kind: row.get(1)?,
                    target_id: row.get(2)?,
                    kind: row.get(3)?,
                    content_hash: row.get(4)?,
                    payload: row.get(5)?,
                    agent: row.get(6)?,
                    model: row.get(7)?,
                    created_at: row.get(8)?,
                })
            },
        )
        .optional()
        .context("reading latest annotation")?;
    Ok(row)
}

// ---------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------

const THREAD_COLUMNS: &str =
    "id, target_kind, target_id, title, agent, session_id, created_at, updated_at";

fn row_to_thread(row: &Row<'_>) -> rusqlite::Result<ThreadInfo> {
    Ok(ThreadInfo {
        id: row.get(0)?,
        target_kind: row.get(1)?,
        target_id: row.get(2)?,
        title: row.get(3)?,
        agent: row.get(4)?,
        session_id: row.get(5)?,
        created_at: row.get(6)?,
        updated_at: row.get(7)?,
    })
}

pub fn insert_thread(
    conn: &Connection,
    target_kind: &str,
    target_id: &str,
    title: &str,
    agent: &str,
) -> Result<ThreadInfo> {
    let id = new_id("thr");
    let now = now_ms();
    conn.execute(
        "INSERT INTO threads (id, target_kind, target_id, title, agent, session_id, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6, ?6)",
        params![id, target_kind, target_id, title, agent, now],
    )
    .context("inserting thread")?;
    Ok(ThreadInfo {
        id,
        target_kind: target_kind.to_string(),
        target_id: target_id.to_string(),
        title: title.to_string(),
        agent: agent.to_string(),
        session_id: None,
        created_at: now,
        updated_at: now,
    })
}

pub fn get_thread(conn: &Connection, thread_id: &str) -> Result<Option<ThreadInfo>> {
    let sql = format!("SELECT {THREAD_COLUMNS} FROM threads WHERE id = ?1");
    let row = conn
        .query_row(&sql, params![thread_id], row_to_thread)
        .optional()
        .context("reading thread")?;
    Ok(row)
}

/// Threads for a target, most recently updated first.
pub fn list_threads(conn: &Connection, target_kind: &str, target_id: &str) -> Result<Vec<ThreadInfo>> {
    let sql = format!(
        "SELECT {THREAD_COLUMNS} FROM threads
         WHERE target_kind = ?1 AND target_id = ?2
         ORDER BY updated_at DESC, rowid DESC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params![target_kind, target_id], row_to_thread)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .context("listing threads")?;
    Ok(rows)
}

/// Record the outcome of an ask: bump `updated_at` and `agent`, and store the session id when
/// the CLI reported one (keeping the previous session id otherwise).
pub fn update_thread_after_ask(
    conn: &Connection,
    thread_id: &str,
    agent: &str,
    session_id: Option<&str>,
    updated_at: i64,
) -> Result<()> {
    conn.execute(
        "UPDATE threads
         SET updated_at = ?1, agent = ?2, session_id = COALESCE(?3, session_id)
         WHERE id = ?4",
        params![updated_at, agent, session_id, thread_id],
    )
    .context("updating thread")?;
    Ok(())
}

/// Bump `updated_at` (used when an ask fails after the user message was already stored).
pub fn touch_thread(conn: &Connection, thread_id: &str, updated_at: i64) -> Result<()> {
    conn.execute(
        "UPDATE threads SET updated_at = ?1 WHERE id = ?2",
        params![updated_at, thread_id],
    )
    .context("touching thread")?;
    Ok(())
}

/// Delete a thread and all its messages. Idempotent: deleting a missing thread is not an error.
pub fn delete_thread(conn: &Connection, thread_id: &str) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM messages WHERE thread_id = ?1", params![thread_id])?;
    tx.execute("DELETE FROM threads WHERE id = ?1", params![thread_id])?;
    tx.commit()?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

const MESSAGE_COLUMNS: &str = "id, thread_id, role, content, citations, created_at";

fn row_to_message(row: &Row<'_>) -> rusqlite::Result<ThreadMessage> {
    let citations_json: String = row.get(4)?;
    let citations: Vec<Citation> =
        serde_json::from_str(&citations_json).unwrap_or_default();
    Ok(ThreadMessage {
        id: row.get(0)?,
        thread_id: row.get(1)?,
        role: row.get(2)?,
        content: row.get(3)?,
        citations,
        created_at: row.get(5)?,
    })
}

pub fn insert_message(
    conn: &Connection,
    thread_id: &str,
    role: &str,
    content: &str,
    citations: &[Citation],
) -> Result<ThreadMessage> {
    let id = new_id("msg");
    let created_at = now_ms();
    let citations_json = serde_json::to_string(citations).unwrap_or_else(|_| "[]".to_string());
    conn.execute(
        "INSERT INTO messages (id, thread_id, role, content, citations, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![id, thread_id, role, content, citations_json, created_at],
    )
    .context("inserting message")?;
    Ok(ThreadMessage {
        id,
        thread_id: thread_id.to_string(),
        role: role.to_string(),
        content: content.to_string(),
        citations: citations.to_vec(),
        created_at,
    })
}

/// Messages of a thread in chronological order.
pub fn list_messages(conn: &Connection, thread_id: &str) -> Result<Vec<ThreadMessage>> {
    let sql = format!(
        "SELECT {MESSAGE_COLUMNS} FROM messages
         WHERE thread_id = ?1
         ORDER BY created_at ASC, rowid ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params![thread_id], row_to_message)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .context("listing messages")?;
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Brief, BriefInput};

    fn sample_brief(purpose: &str) -> Brief {
        Brief {
            purpose: purpose.to_string(),
            inputs: vec![BriefInput {
                name: "x".into(),
                meaning: "the input".into(),
                source: Some("param: number".into()),
            }],
            outputs: "returns x".into(),
            side_effects: vec!["logs".into()],
            steps: vec!["step 1".into()],
            caveats: vec![],
            citations: vec![Citation::file("src/a.ts", Some(1), Some(3), Some("main"))],
            confidence: "high".into(),
        }
    }

    #[test]
    fn opens_with_wal_and_creates_tables() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("nested").join("proj.db");
        let conn = open_db(&db).unwrap();
        let mode: String = conn.query_row("PRAGMA journal_mode", [], |r| r.get(0)).unwrap();
        assert_eq!(mode.to_lowercase(), "wal");
        // Opening a second time is fine (tables already exist).
        let conn2 = open_db(&db).unwrap();
        for table in ["annotations", "threads", "messages"] {
            let n: i64 = conn2
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type='table' AND name=?1",
                    params![table],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(n, 1, "missing table {table}");
        }
        let version: i64 = conn2
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, DB_USER_VERSION);
    }

    #[test]
    fn reopening_legacy_db_migrates_version_and_keeps_rows() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("legacy.db");
        {
            let conn = open_db(&db).unwrap();
            insert_annotation(
                &conn,
                "node",
                "n1",
                "brief",
                "hash1",
                &sample_brief("kept"),
                "claude",
                None,
            )
            .unwrap();
        }
        // Simulate a pre-versioning database created by an older build.
        {
            let conn = Connection::open(&db).unwrap();
            conn.execute_batch("PRAGMA user_version = 0;").unwrap();
        }
        let conn = open_db(&db).unwrap();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, DB_USER_VERSION);
        let latest = latest_annotation(&conn, "node", "n1").unwrap().unwrap();
        let rec = latest.into_record(false);
        assert_eq!(rec.payload.purpose, "kept");
    }

    #[test]
    fn annotation_roundtrip_and_latest_wins() {
        let dir = tempfile::tempdir().unwrap();
        let conn = open_db(&dir.path().join("t.db")).unwrap();
        assert!(latest_annotation(&conn, "node", "n1").unwrap().is_none());

        let first = insert_annotation(
            &conn,
            "node",
            "n1",
            "brief",
            "hash1",
            &sample_brief("first"),
            "claude",
            None,
        )
        .unwrap();
        assert!(first.fresh);
        // Same millisecond: rowid tie-breaker must return the newer row.
        let second = insert_annotation(
            &conn,
            "node",
            "n1",
            "brief",
            "hash2",
            &sample_brief("second"),
            "codex",
            Some("gpt-5".into()),
        )
        .unwrap();
        insert_annotation(
            &conn,
            "node",
            "other",
            "brief",
            "hashX",
            &sample_brief("other"),
            "codex",
            None,
        )
        .unwrap();

        let latest = latest_annotation(&conn, "node", "n1").unwrap().unwrap();
        assert_eq!(latest.id, second.id);
        assert_ne!(latest.id, first.id);
        assert_eq!(latest.content_hash, "hash2");
        let rec = latest.into_record(false);
        assert_eq!(rec.payload.purpose, "second");
        assert_eq!(rec.model.as_deref(), Some("gpt-5"));
        assert!(!rec.fresh);
        assert_eq!(rec.target_kind, "node");
        assert_eq!(rec.kind, "brief");
        assert_eq!(rec.agent, "codex");
    }

    #[test]
    fn thread_and_message_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let conn = open_db(&dir.path().join("t.db")).unwrap();

        let t1 = insert_thread(&conn, "node", "n1", "First question", "claude").unwrap();
        let t2 = insert_thread(&conn, "node", "n1", "Second question", "codex").unwrap();
        let _other = insert_thread(&conn, "node", "n2", "Other target", "codex").unwrap();

        assert!(t1.session_id.is_none());
        let m1 = insert_message(&conn, &t1.id, "user", "What does this do?", &[]).unwrap();
        let cites = vec![Citation::file("src/a.ts", Some(2), Some(4), Some("here"))];
        let m2 = insert_message(&conn, &t1.id, "assistant", "It does X.", &cites).unwrap();
        assert_eq!(m1.role, "user");
        assert!(m1.citations.is_empty());
        assert_eq!(m2.citations, cites);

        let msgs = list_messages(&conn, &t1.id).unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].id, m1.id);
        assert_eq!(msgs[1].id, m2.id);
        assert_eq!(msgs[1].citations[0].file.as_deref(), Some("src/a.ts"));

        let future = now_ms() + 10_000;
        update_thread_after_ask(&conn, &t2.id, "claude", Some("sess-9"), future).unwrap();
        let t2b = get_thread(&conn, &t2.id).unwrap().unwrap();
        assert_eq!(t2b.session_id.as_deref(), Some("sess-9"));
        assert_eq!(t2b.agent, "claude");
        assert_eq!(t2b.updated_at, future);

        // COALESCE keeps the session id when None is passed.
        update_thread_after_ask(&conn, &t2.id, "claude", None, future + 1).unwrap();
        let t2c = get_thread(&conn, &t2.id).unwrap().unwrap();
        assert_eq!(t2c.session_id.as_deref(), Some("sess-9"));
        assert_eq!(t2c.updated_at, future + 1);

        let listed = list_threads(&conn, "node", "n1").unwrap();
        assert_eq!(listed.len(), 2);
        // Most recently updated first.
        assert_eq!(listed[0].id, t2.id);
        assert_eq!(listed[1].id, t1.id);
        assert!(list_threads(&conn, "node", "missing").unwrap().is_empty());

        delete_thread(&conn, &t1.id).unwrap();
        assert!(get_thread(&conn, &t1.id).unwrap().is_none());
        assert!(list_messages(&conn, &t1.id).unwrap().is_empty());
        // Idempotent.
        delete_thread(&conn, &t1.id).unwrap();
        // Other thread untouched.
        assert_eq!(list_messages(&conn, &t2.id).unwrap().len(), 0);
        assert!(get_thread(&conn, &t2.id).unwrap().is_some());
    }
}
