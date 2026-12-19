//! Tests for `wecode_explain::brief_coverage` (batch "Explain all" coverage query).

use std::path::Path;

use rusqlite::{params, Connection};
use wecode_explain::brief_coverage;

fn init_graph_tables(db: &Path, with_annotations: bool) {
    let conn = Connection::open(db).unwrap();
    conn.execute_batch(
        r#"
        CREATE TABLE nodes (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            name TEXT NOT NULL,
            qualified_name TEXT NOT NULL,
            file_path TEXT NOT NULL,
            start_line INTEGER NOT NULL,
            end_line INTEGER NOT NULL,
            signature TEXT,
            is_exported INTEGER NOT NULL DEFAULT 0
        );
        "#,
    )
    .unwrap();
    if with_annotations {
        conn.execute_batch(
            r#"
            CREATE TABLE annotations (
                id TEXT PRIMARY KEY,
                target_kind TEXT NOT NULL,
                target_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                content_hash TEXT NOT NULL
            );
            "#,
        )
        .unwrap();
    }
}

#[allow(clippy::too_many_arguments)]
fn insert_node(
    conn: &Connection,
    id: &str,
    kind: &str,
    name: &str,
    qualified_name: &str,
    file_path: &str,
    start_line: i64,
    end_line: i64,
    signature: Option<&str>,
    is_exported: bool,
) {
    conn.execute(
        "INSERT INTO nodes (id, kind, name, qualified_name, file_path, start_line, end_line, signature, is_exported)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            id,
            kind,
            name,
            qualified_name,
            file_path,
            start_line,
            end_line,
            signature,
            if is_exported { 1i64 } else { 0i64 }
        ],
    )
    .unwrap();
}

#[test]
fn coverage_counts_and_orders_unexplained_candidates() {
    let tmp = tempfile::tempdir().unwrap();
    let db = tmp.path().join("graph.db");
    init_graph_tables(&db, true);
    {
        let conn = Connection::open(&db).unwrap();
        insert_node(&conn, "a", "function", "a", "a", "src/a.ts", 10, 12, Some("function a(): void"), true);
        insert_node(&conn, "b", "method", "b", "Cls.b", "src/a.ts", 30, 33, None, false);
        insert_node(&conn, "C", "class", "C", "C", "src/b.ts", 5, 9, Some("class C"), true);
        insert_node(&conn, "I", "interface", "I", "I", "src/b.ts", 20, 24, None, false);
        // Non-explainable kinds must be excluded from totals and candidates.
        insert_node(&conn, "v", "variable", "v", "v", "src/z.ts", 1, 1, None, false);
        insert_node(&conn, "f", "file", "file.ts", "src/z.ts", "src/z.ts", 1, 99, None, false);

        // a is explained (plain hash), C is explained (zh-suffixed hash) -> both count.
        conn.execute(
            "INSERT INTO annotations (id, target_kind, target_id, kind, content_hash) VALUES ('ann1', 'node', 'a', 'brief', 'x')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO annotations (id, target_kind, target_id, kind, content_hash) VALUES ('ann2', 'node', 'C', 'brief', 'x:zh')",
            [],
        )
        .unwrap();
        // Irrelevant rows: change target and a non-brief annotation for b must not explain anything.
        conn.execute(
            "INSERT INTO annotations (id, target_kind, target_id, kind, content_hash) VALUES ('ann3', 'change', 'a', 'change_brief', 'x')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO annotations (id, target_kind, target_id, kind, content_hash) VALUES ('ann4', 'node', 'b', 'change_brief', 'x')",
            [],
        )
        .unwrap();
    }

    let coverage = brief_coverage(&db, 200).unwrap();
    assert_eq!(coverage.total, 4);
    assert_eq!(coverage.explained, 2);
    let ids: Vec<&str> = coverage.candidates.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(ids, vec!["b", "I"]);

    let b = &coverage.candidates[0];
    assert_eq!(b.kind, "method");
    assert_eq!(b.name, "b");
    assert_eq!(b.qualified_name, "Cls.b");
    assert_eq!(b.file_path, "src/a.ts");
    assert_eq!((b.start_line, b.end_line), (30, 33));
    assert_eq!(b.signature, None);
    assert!(!b.is_exported);
    let i = &coverage.candidates[1];
    assert_eq!(i.kind, "interface");
    assert_eq!(i.qualified_name, "I");
    assert_eq!(i.file_path, "src/b.ts");
    assert_eq!((i.start_line, i.end_line), (20, 24));
    assert!(!i.is_exported);

    // Limit only truncates candidates; total/explained still describe the whole graph.
    let limited = brief_coverage(&db, 1).unwrap();
    assert_eq!(limited.total, 4);
    assert_eq!(limited.explained, 2);
    assert_eq!(limited.candidates.len(), 1);
    assert_eq!(limited.candidates[0].id, "b");
    // limit 0 defaults (200), returning all available unexplained nodes.
    let defaulted = brief_coverage(&db, 0).unwrap();
    assert_eq!(defaulted.total, 4);
    assert_eq!(defaulted.explained, 2);
    assert_eq!(defaulted.candidates, coverage.candidates);

    // CamelCase wire shape, Option -> null.
    let json = serde_json::to_value(&coverage).unwrap();
    assert_eq!(json["total"], 4);
    assert_eq!(json["explained"], 2);
    assert_eq!(json["candidates"][0]["id"], "b");
    assert_eq!(json["candidates"][0]["qualifiedName"], "Cls.b");
    assert_eq!(json["candidates"][0]["filePath"], "src/a.ts");
    assert_eq!(json["candidates"][0]["startLine"], 30);
    assert_eq!(json["candidates"][0]["endLine"], 33);
    assert_eq!(json["candidates"][0]["signature"], serde_json::Value::Null);
    assert_eq!(json["candidates"][0]["isExported"], false);
    assert!(json.get("total").is_some() && json.get("candidates").is_some());
}

#[test]
fn coverage_orders_by_kind_priority_then_file_line_id() {
    let tmp = tempfile::tempdir().unwrap();
    let db = tmp.path().join("graph.db");
    init_graph_tables(&db, true);
    {
        let conn = Connection::open(&db).unwrap();
        // Interfaces, classes, methods, functions in deliberately scrambled order.
        insert_node(&conn, "I1", "interface", "I1", "I1", "src/a.ts", 1, 1, None, false);
        insert_node(&conn, "C1", "class", "C1", "C1", "src/a.ts", 2, 2, None, false);
        insert_node(&conn, "C2", "class", "C2", "C2", "src/0.ts", 5, 5, None, false);
        insert_node(&conn, "m3", "method", "m3", "X.m3", "src/b.ts", 1, 1, None, false);
        insert_node(&conn, "m_b", "method", "m_b", "X.m_b", "src/a.ts", 20, 20, None, false);
        insert_node(&conn, "m_a", "method", "m_a", "X.m_a", "src/a.ts", 20, 20, None, false);
        insert_node(&conn, "m1", "method", "m1", "X.m1", "src/a.ts", 10, 10, None, false);
        insert_node(&conn, "f2", "function", "f2", "f2", "src/z.ts", 1, 1, None, false);
        insert_node(&conn, "f1", "function", "f1", "f1", "src/a.ts", 5, 5, None, false);
        insert_node(&conn, "t1", "type_alias", "t1", "t1", "src/a.ts", 1, 1, None, false);
    }
    let coverage = brief_coverage(&db, 100).unwrap();
    assert_eq!(coverage.total, 9);
    assert_eq!(coverage.explained, 0);
    let ids: Vec<&str> = coverage.candidates.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(
        ids,
        vec!["f1", "f2", "m1", "m_a", "m_b", "m3", "C2", "C1", "I1"],
        "functions, methods, classes, interfaces; then file_path, start_line, id"
    );
}

#[test]
fn coverage_default_limit_and_clamp() {
    let tmp = tempfile::tempdir().unwrap();
    let db = tmp.path().join("many.db");
    init_graph_tables(&db, true);
    {
        let mut conn = Connection::open(&db).unwrap();
        let tx = conn.transaction().unwrap();
        for i in 0..1005 {
            let id = format!("n{i:04}");
            tx.execute(
                "INSERT INTO nodes (id, kind, name, qualified_name, file_path, start_line, end_line, signature, is_exported)
                 VALUES (?1, 'function', ?1, ?1, 'src/f.ts', ?2, ?2, NULL, 1)",
                params![id, (i as i64) + 1],
            )
            .unwrap();
        }
        tx.commit().unwrap();
    }
    assert_eq!(brief_coverage(&db, 0).unwrap().candidates.len(), 200);
    assert_eq!(brief_coverage(&db, 1).unwrap().candidates.len(), 1);
    let clamped = brief_coverage(&db, 5000).unwrap();
    assert_eq!(clamped.candidates.len(), 1000);
    assert_eq!(clamped.total, 1005);
    assert_eq!(clamped.explained, 0);
}

#[test]
fn coverage_tolerates_missing_databases_and_tables() {
    let tmp = tempfile::tempdir().unwrap();

    // Missing DB file.
    let missing = tmp.path().join("missing.db");
    let cov = brief_coverage(&missing, 10).unwrap();
    assert_eq!((cov.total, cov.explained), (0, 0));
    assert!(cov.candidates.is_empty());

    // Existing empty DB file with no tables.
    let empty = tmp.path().join("empty.db");
    Connection::open(&empty).unwrap();
    let cov = brief_coverage(&empty, 10).unwrap();
    assert_eq!((cov.total, cov.explained), (0, 0));
    assert!(cov.candidates.is_empty());

    // Nodes table exists but annotations table is absent: all explainable nodes are candidates.
    let nodes_only = tmp.path().join("nodes_only.db");
    init_graph_tables(&nodes_only, false);
    {
        let conn = Connection::open(&nodes_only).unwrap();
        insert_node(&conn, "x", "function", "x", "x", "src/x.ts", 1, 2, None, false);
        insert_node(&conn, "y", "variable", "y", "y", "src/x.ts", 3, 3, None, false);
    }
    let cov = brief_coverage(&nodes_only, 5).unwrap();
    assert_eq!((cov.total, cov.explained), (1, 0));
    assert_eq!(cov.candidates.len(), 1);
    assert_eq!(cov.candidates[0].id, "x");

    // Annotations table exists but nodes table is absent: zeros, no error.
    let ann_only = tmp.path().join("ann_only.db");
    {
        let conn = Connection::open(&ann_only).unwrap();
        conn.execute_batch(
            "CREATE TABLE annotations (id TEXT PRIMARY KEY, target_kind TEXT, target_id TEXT, kind TEXT, content_hash TEXT);",
        )
        .unwrap();
    }
    let cov = brief_coverage(&ann_only, 10).unwrap();
    assert_eq!((cov.total, cov.explained), (0, 0));
    assert!(cov.candidates.is_empty());
}
