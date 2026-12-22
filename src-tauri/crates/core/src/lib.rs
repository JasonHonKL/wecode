//! # wecode-core
//!
//! Deterministic code-graph engine for WeCode: walks a TS/JS project with
//! tree-sitter, stores symbols and edges in SQLite (WAL + FTS5), resolves
//! cross-file references and answers graph queries. No LLM and no Tauri types.

pub mod diff;
pub mod extract;
pub mod indexer;
pub mod model;
pub mod query;
pub mod resolve;
pub mod store;
pub mod walker;

pub use model::*;

pub use diff::diff_graphs;
pub use indexer::{
    has_index, index_project, index_project_incremental, IndexOptions, IndexProgress, IndexSummary,
};
pub use query::{
    find_path, folder_content_hash, folder_files, get_call_flow, get_entry_paths, get_entry_points,
    get_file_node, get_file_tree, get_impact, get_learn_graph, get_map, get_node, get_nodes_by_ids,
    get_source, get_stats, node_content_hash, search_nodes,
};

#[cfg(test)]
mod tests;
