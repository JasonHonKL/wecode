//! Integration tests against the public `wecode-core` API surface:
//! contract signature checks plus a smoke test on WeCode's own `src/`.

use std::path::{Path, PathBuf};

use wecode_core::*;

/// Compile-time proof that the exact contract signatures are exported from the crate root.
#[test]
fn public_api_signatures_match_contract() {
    let _: fn(&Path) -> bool = wecode_core::has_index;
    let _: fn(&Path) -> anyhow::Result<GraphStats> = wecode_core::get_stats;
    let _: fn(&Path, &str, usize) -> anyhow::Result<Vec<SearchHit>> = wecode_core::search_nodes;
    let _: fn(&Path, &Path, &str) -> anyhow::Result<NodeDetail> = wecode_core::get_node;
    let _: fn(&Path, &[String]) -> anyhow::Result<Vec<NodeRef>> = wecode_core::get_nodes_by_ids;
    let _: fn(&Path, &str, Option<u32>, Option<u32>) -> anyhow::Result<SourceCode> =
        wecode_core::get_source;
    let _: fn(&Path, &str, usize, &str) -> anyhow::Result<ImpactResult> = wecode_core::get_impact;
    let _: fn(&Path, &str, usize, usize) -> anyhow::Result<CallFlowPayload> =
        wecode_core::get_call_flow;
    let _: fn(&Path, &str, &str, usize) -> anyhow::Result<Option<PathResult>> = wecode_core::find_path;
    let _: fn(&Path, usize) -> anyhow::Result<MapPayload> = wecode_core::get_map;
    let _: fn(&Path) -> anyhow::Result<Vec<FileTreeNode>> = wecode_core::get_file_tree;
    let _: fn(&Path, &Path, &str) -> anyhow::Result<String> = wecode_core::node_content_hash;
    let _: fn(&Path, &str) -> anyhow::Result<Vec<String>> = wecode_core::folder_files;
    let _: fn(&Path, &str) -> anyhow::Result<String> = wecode_core::folder_content_hash;
    let _: fn(
        &Path,
        &Path,
        &(dyn Fn(IndexProgress) + Send + Sync),
    ) -> anyhow::Result<IndexSummary> = wecode_core::index_project;

    // Glob re-exports of wire model + indexer types.
    let options: IndexOptions = IndexOptions::default();
    assert_eq!(options.max_file_size, 1024 * 1024);
    let _: fn() -> GraphStats = || GraphStats {
        files: 0,
        nodes: 0,
        edges: 0,
        nodes_by_kind: Default::default(),
        edges_by_kind: Default::default(),
        last_indexed_at: None,
        db_size_bytes: 0,
    };
    let progress = IndexProgress {
        phase: "done".to_string(),
        current: 0,
        total: 0,
        current_file: None,
        message: None,
    };
    assert_eq!(serde_json::to_value(&progress).unwrap()["currentFile"], serde_json::Value::Null);
}

fn repo_src_dir() -> PathBuf {
    // CARGO_MANIFEST_DIR = <repo>/src-tauri/crates/core
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let repo_root = manifest
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .expect("repo root");
    repo_root.join("src")
}

/// Smoke test: index WeCode's own frontend `src/` into a temp DB and exercise the query API.
#[test]
fn smoke_index_wecode_repo_src() {
    let src_dir = repo_src_dir();
    assert!(src_dir.is_dir(), "expected repo src directory at {}", src_dir.display());

    let tmp = tempfile::tempdir().unwrap();
    let db = tmp.path().join("projects").join("wecode-src.db");
    assert!(!has_index(&db));

    let phases = std::sync::Mutex::new(Vec::<String>::new());
    let summary = index_project(&src_dir, &db, &|p| {
        phases.lock().unwrap().push(p.phase);
    })
    .expect("indexing repo src must not fail");
    eprintln!(
        "smoke index: files={} skipped={} nodes={} edges={} unresolved={} duration={}ms errors={:?}",
        summary.files_indexed, summary.files_skipped, summary.nodes, summary.edges,
        summary.unresolved, summary.duration_ms, summary.errors
    );
    assert!(summary.files_indexed > 0, "expected files to be indexed");
    assert!(summary.nodes > 0, "expected nodes");
    assert!(summary.edges > 0, "expected edges");
    assert!(summary.errors.is_empty(), "unexpected indexing errors: {:?}", summary.errors);
    assert!(has_index(&db));

    let phases = phases.into_inner().unwrap();
    assert_eq!(phases.first().map(String::as_str), Some("scanning"));
    assert_eq!(phases.last().map(String::as_str), Some("done"));
    assert!(phases.iter().any(|p| p == "extracting"));
    assert!(phases.iter().any(|p| p == "resolving"));

    // Stats.
    let stats = get_stats(&db).unwrap();
    assert_eq!(stats.files, summary.files_indexed);
    assert_eq!(stats.nodes, summary.nodes);
    assert_eq!(stats.edges, summary.edges);
    assert!(stats.last_indexed_at.is_some());
    assert!(stats.edges_by_kind.get("calls").copied().unwrap_or(0) > 0, "expected some calls edges");
    assert!(stats.edges_by_kind.get("contains").copied().unwrap_or(0) > 0);
    assert!(stats.edges_by_kind.get("imports").copied().unwrap_or(0) > 0);
    assert!(stats.db_size_bytes > 0);

    // Search works against real code.
    let hits = search_nodes(&db, "App", 10).unwrap();
    assert!(!hits.is_empty(), "expected search hits for 'App'");
    let first = &hits[0];
    let detail = get_node(&db, &src_dir, &first.node.id).unwrap();
    assert!(!detail.node.name.is_empty());
    assert!(detail.file_node_id.is_some());
    assert!(!detail.code.is_empty(), "expected source slice for {}", first.node.qualified_name);

    // Impact and map are sane.
    let impact = get_impact(&db, &first.node.id, 1, "incoming").unwrap();
    assert_eq!(impact.root.id, first.node.id);
    assert!(impact.edges.iter().all(|e| e.kind != "contains"));

    let map = get_map(&db, 2).unwrap();
    assert!(map.total_files > 0);
    assert!(!map.modules.is_empty());
    assert!(map.modules.iter().all(|m| m.file_count > 0));

    let tree = get_file_tree(&db).unwrap();
    assert!(!tree.is_empty());

    // Folders & hashing.
    let files = folder_files(&db, ".").unwrap();
    assert_eq!(files.len(), summary.files_indexed);
    let hash_all = folder_content_hash(&db, ".").unwrap();
    assert_eq!(hash_all.len(), 64);
    assert_eq!(hash_all, folder_content_hash(&db, ".").unwrap());
    let node_hash = node_content_hash(&db, &src_dir, &first.node.id).unwrap();
    assert_eq!(node_hash.len(), 64);

    // Source access works for indexed file paths.
    let source = get_source(&src_dir, &first.node.file_path, Some(1), Some(5)).unwrap();
    assert_eq!(source.start_line, 1);
    assert!(source.total_lines >= source.end_line);

    // Re-indexing is deterministic.
    let again = index_project(&src_dir, &db, &|_| {}).unwrap();
    assert_eq!(again.files_indexed, summary.files_indexed);
    assert_eq!(again.nodes, summary.nodes);
    assert_eq!(again.edges, summary.edges);
    assert_eq!(again.unresolved, summary.unresolved);
}
