//! `wecode-explain` — local coding-agent CLI runner + annotations/threads store for WeCode.
//!
//! Independent of `wecode-core`: the graph tables (`nodes`, `edges`, `files`) are read directly
//! from the shared SQLite file via rusqlite, and explain-owned tables (`annotations`, `threads`,
//! `messages`) are created with `CREATE TABLE IF NOT EXISTS` on open.

pub mod agents;
pub mod brief;
pub mod brief_service;
pub mod graph_context;
pub mod model;
pub mod store;
pub mod util;

// Public API pinned by docs/CONTRACTS.md ("Crate `wecode-explain`").
pub use agents::{cancel_request, detect_agents, list_agent_models};
pub use brief_service::{
    ask_question, ask_question_localized, ask_question_with_model, brief_coverage, delete_thread,
    explain_change, explain_change_set, explain_target, explain_target_localized,
    explain_target_with_model, get_annotation, get_annotation_localized, get_change_annotation,
    get_change_set_annotation, get_thread, list_threads, run_agent_rule_check,
};
pub use model::*;
