//! Wire-model structs for WeCode.
//!
//! Every struct in this module serializes to the exact camelCase JSON shapes
//! declared in `src/types/wire.ts`. Optional fields are always serialized
//! (as `null` when absent).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Aggregate graph statistics (`GraphStats` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GraphStats {
    pub files: usize,
    pub nodes: usize,
    pub edges: usize,
    pub nodes_by_kind: BTreeMap<String, usize>,
    pub edges_by_kind: BTreeMap<String, usize>,
    pub last_indexed_at: Option<i64>,
    pub db_size_bytes: u64,
}

/// Progress event payload (`IndexProgress` in wire.ts).
///
/// `phase` is one of `"scanning"`, `"extracting"`, `"resolving"`, `"done"`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IndexProgress {
    pub phase: String,
    pub current: usize,
    pub total: usize,
    pub current_file: Option<String>,
    pub message: Option<String>,
}

/// Result of a full index run (`IndexSummary` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IndexSummary {
    pub files_indexed: usize,
    pub files_skipped: usize,
    pub nodes: usize,
    pub edges: usize,
    pub unresolved: usize,
    pub duration_ms: u64,
    pub errors: Vec<String>,
}

/// Options controlling indexing. Defaults: max file size 1 MB.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IndexOptions {
    /// Files larger than this many bytes are skipped.
    pub max_file_size: u64,
}

impl Default for IndexOptions {
    fn default() -> Self {
        Self {
            max_file_size: 1024 * 1024,
        }
    }
}

/// Compact node reference (`NodeRef` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NodeRef {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub qualified_name: String,
    pub file_path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub signature: Option<String>,
    pub is_exported: bool,
}

/// Full node record (`NodeInfo` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NodeInfo {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub qualified_name: String,
    pub file_path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub signature: Option<String>,
    pub is_exported: bool,
    pub language: String,
    pub docstring: Option<String>,
    pub start_column: u32,
    pub end_column: u32,
    pub is_async: bool,
    pub updated_at: i64,
}

impl NodeInfo {
    /// Project the full node into its compact `NodeRef` shape.
    pub fn to_ref(&self) -> NodeRef {
        NodeRef {
            id: self.id.clone(),
            kind: self.kind.clone(),
            name: self.name.clone(),
            qualified_name: self.qualified_name.clone(),
            file_path: self.file_path.clone(),
            start_line: self.start_line,
            end_line: self.end_line,
            signature: self.signature.clone(),
            is_exported: self.is_exported,
        }
    }
}

/// Directed edge (`EdgeInfo` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EdgeInfo {
    pub source: String,
    pub target: String,
    pub kind: String,
    pub line: Option<u32>,
    pub column: Option<u32>,
    pub confidence: f64,
    pub provenance: String,
}

/// An edge paired with the node at its other endpoint (`RelatedEdge` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RelatedEdge {
    pub edge: EdgeInfo,
    pub node: NodeRef,
}

/// Full node detail (`NodeDetail` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NodeDetail {
    pub node: NodeInfo,
    pub code: String,
    pub file_node_id: Option<String>,
    pub incoming: Vec<RelatedEdge>,
    pub outgoing: Vec<RelatedEdge>,
}

/// One real call-graph edge in the compact Learn slice (`LearnGraphEdge` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LearnGraphEdge {
    pub source: String,
    pub target: String,
    pub kind: String,
}

/// Compact live subgraph used by the Learn view's demos and labs (`LearnGraphPayload` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LearnGraphPayload {
    pub nodes: Vec<NodeRef>,
    pub edges: Vec<LearnGraphEdge>,
}

/// A search result (`SearchHit` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub node: NodeRef,
    pub score: f64,
}

/// A node reached during impact analysis (`ImpactNode` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImpactNode {
    pub node: NodeRef,
    pub depth: usize,
}

/// Result of `get_impact` (`ImpactResult` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImpactResult {
    pub root: NodeRef,
    /// `"incoming"` or `"outgoing"`.
    pub direction: String,
    pub nodes: Vec<ImpactNode>,
    pub edges: Vec<EdgeInfo>,
    pub truncated: bool,
}

/// Shortest path between two nodes (`PathResult` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PathResult {
    pub from: NodeRef,
    pub to: NodeRef,
    pub nodes: Vec<NodeRef>,
    pub edges: Vec<EdgeInfo>,
}

/// Branching outgoing call flow from a starting symbol (`CallFlowPayload` in
/// wire.ts). Nodes are reachable via `calls` / `instantiates` edges within
/// `depth` hops of the root.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CallFlowPayload {
    pub root: NodeRef,
    /// Effective depth limit after defaults/clamping.
    pub depth: usize,
    /// Reachable nodes with their minimum depth from root (root has depth 0).
    pub nodes: Vec<ImpactNode>,
    pub edges: Vec<EdgeInfo>,
    /// True when deeper calls or additional symbols were cut off by the depth
    /// or node limit.
    pub truncated: bool,
}

/// File reference used inside module map payloads (`FileRef` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileRef {
    pub path: String,
    pub name: String,
}

/// A module box in the architecture map (`ModuleNode` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModuleNode {
    pub id: String,
    pub label: String,
    pub path: String,
    pub file_count: usize,
    pub symbol_count: usize,
    pub dependents: usize,
    pub files: Vec<FileRef>,
}

/// A representative symbol pair behind a module link (`ModulePair` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModulePair {
    pub from: String,
    pub to: String,
    pub kind: String,
}

/// Aggregated dependency between two modules (`ModuleLink` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModuleLink {
    pub source: String,
    pub target: String,
    pub count: usize,
    pub declared: usize,
    pub kinds: BTreeMap<String, usize>,
    pub pairs: Vec<ModulePair>,
}

/// Payload for the module map view (`MapPayload` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MapPayload {
    pub root: String,
    pub depth: usize,
    pub modules: Vec<ModuleNode>,
    pub links: Vec<ModuleLink>,
    pub total_files: usize,
    pub excluded_uncertain: usize,
}

/// Node in the indexed file tree (`FileTreeNode` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileTreeNode {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub children: Vec<FileTreeNode>,
    pub node_count: usize,
}

/// Source window returned by `get_source` (`SourceCode` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SourceCode {
    pub path: String,
    pub content: String,
    pub language: String,
    pub start_line: u32,
    pub end_line: u32,
    pub total_lines: u32,
}

/// A file-level entry point (`EntryPointFile` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EntryPointFile {
    pub node: NodeRef,
    /// Outgoing `calls` edges from the file node (module-level calls).
    pub call_count: usize,
    /// Distinct non-file symbols reachable from this file within a few hops.
    pub reaches: usize,
}

/// A most-depended-on symbol (`EntryHub` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EntryHub {
    pub node: NodeRef,
    /// Distinct incoming callers/referrers.
    pub dependents: usize,
}

/// Payload for the entry-points overview (`EntryPointsPayload` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EntryPointsPayload {
    pub top_level: Vec<EntryPointFile>,
    pub tests: Vec<EntryPointFile>,
    pub hubs: Vec<EntryHub>,
}

/// One line of a condensed source diff (`DiffLine` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    /// `"ctx"` | `"add"` | `"del"`.
    pub kind: String,
    pub text: String,
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
}

/// One changed symbol between a base and head graph (`SymbolChange` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SymbolChange {
    /// Head version when it exists, otherwise the deleted base version.
    pub node: NodeRef,
    /// `"added"` | `"modified"` | `"deleted"`.
    pub change: String,
    pub additions: u32,
    pub deletions: u32,
    /// Condensed diff of the symbol's source (context lines within 1 line of a change).
    pub diff: Vec<DiffLine>,
}

/// Graph-level diff between a base index and a worktree index (`ReviewGraphPayload` in wire.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewGraphPayload {
    pub symbols: Vec<SymbolChange>,
    pub neighbors: Vec<NodeRef>,
    pub edges: Vec<EdgeInfo>,
}

/// One upstream entry and the shortest call-flow path from it to the target
/// symbol (`EntryPath` in wire.ts). `root_kind` is `"test"`, `"top-level"` or
/// `"root"`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EntryPath {
    pub entry: NodeRef,
    pub root_kind: String,
    pub path: PathResult,
}
