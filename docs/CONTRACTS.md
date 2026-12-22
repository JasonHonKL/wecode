# Contracts (source of truth for parallel work)

Wire shapes live in `src/types/wire.ts` (camelCase JSON). Rust structs must serialize to exactly
those shapes: `#[serde(rename_all = "camelCase")]`, optional fields as `Option<T>` (serialize as
`null`). Tauri commands live in `src-tauri/src/` (owner: integrator). Frontend calls only through
`src/lib/ipc.ts`.

## Crate `wecode-core` (`src-tauri/crates/core`) — owner: indexer agent

Deterministic graph engine. No LLM, no Tauri types. Deps suggested: `rusqlite` (features
`bundled`), `tree-sitter`, `tree-sitter-typescript`, `tree-sitter-javascript`, `ignore`, `sha2`,
`hex`, `serde`, `serde_json`, `anyhow`.

### Public API (exact names/signatures; re-exported from `lib.rs`)

```rust
pub use model::*;
pub use indexer::{index_project, IndexProgress, IndexSummary, IndexOptions};

pub fn has_index(db_path: &Path) -> bool;
pub fn get_stats(db_path: &Path) -> anyhow::Result<GraphStats>;
pub fn search_nodes(db_path: &Path, query: &str, limit: usize) -> anyhow::Result<Vec<SearchHit>>;
pub fn get_node(db_path: &Path, root: &Path, id: &str) -> anyhow::Result<NodeDetail>;
pub fn get_nodes_by_ids(db_path: &Path, ids: &[String]) -> anyhow::Result<Vec<NodeRef>>;
pub fn get_source(root: &Path, rel_path: &str, start: Option<u32>, end: Option<u32>) -> anyhow::Result<SourceCode>;
pub fn get_impact(db_path: &Path, id: &str, depth: usize, direction: &str) -> anyhow::Result<ImpactResult>; // direction: "incoming" (default) | "outgoing"
pub fn find_path(db_path: &Path, from: &str, to: &str, max_depth: usize) -> anyhow::Result<Option<PathResult>>;
pub fn get_map(db_path: &Path, depth: usize) -> anyhow::Result<MapPayload>;
pub fn get_file_tree(db_path: &Path) -> anyhow::Result<Vec<FileTreeNode>>;
pub fn node_content_hash(db_path: &Path, root: &Path, id: &str) -> anyhow::Result<String>; // sha256 hex of node source slice
pub fn folder_files(db_path: &Path, folder: &str) -> anyhow::Result<Vec<String>>; // folder "." = all files
pub fn folder_content_hash(db_path: &Path, folder: &str) -> anyhow::Result<String>; // sha256 over sorted (path, content_hash)
```

`index_project(root: &Path, db_path: &Path, on_progress: &(dyn Fn(IndexProgress) + Send + Sync)) -> anyhow::Result<IndexSummary>`
does a full rebuild (drops/recreates graph tables, creates parent dirs, WAL). `IndexOptions`
defaults: max file size 1 MB. `IndexProgress.phase` ∈ `"scanning" | "extracting" | "resolving" | "done"`.
`IndexProgress { phase: String, current: usize, total: usize, current_file: Option<String>, message: Option<String> }`.
`IndexSummary { files_indexed, files_skipped, nodes, edges, unresolved, duration_ms, errors }`.

### SQLite schema (db at `db_path`)

- `files(path PK, content_hash, language, size, modified_at, indexed_at, node_count)`
- `nodes(id PK, kind, name, qualified_name, file_path, language, start_line, end_line, start_col, end_col, signature NULL, docstring NULL, visibility NULL, is_exported INT, is_async INT, updated_at INT)`
- `edges(id INTEGER PK AUTOINCREMENT, source, target, kind, line NULL, col NULL, confidence REAL DEFAULT 1.0, provenance TEXT DEFAULT 'tree-sitter', metadata TEXT NULL, UNIQUE(source,target,kind,IFNULL(line,-1),IFNULL(col,-1)))`
- `unresolved_refs(id INTEGER PK AUTOINCREMENT, from_node_id, reference_name, reference_kind, line, col, file_path, status DEFAULT 'pending')`
- `nodes_fts` FTS5 over `name, qualified_name, signature, docstring` (external content `nodes`) + sync triggers
- `meta(key PK, value)` — store `schema_version`, `last_indexed_at`, `extractor_version`
- indexes on `nodes(file_path)`, `nodes(name)`, `nodes(qualified_name)`, `edges(source, kind)`, `edges(target, kind)`

Node kinds v1: `file`, `class`, `interface`, `enum`, `type_alias`, `function`, `method`, `property`, `field`, `constant`, `variable`, `namespace`.
Edge kinds v1: `contains`, `calls`, `imports`, `exports`, `extends`, `implements`, `references`, `instantiates`.
Node IDs: deterministic hash (e.g. sha1 hex, 16 chars) of `file_path + "::" + qualified_name + "::" + kind` (disambiguate duplicates with `#n`).

### Extraction expectations (TS/TSX/JS/JSX/MJS/CJS; skip `*.d.ts`)

- Walk with `ignore::WalkBuilder` (respects `.gitignore`), always skip `node_modules`, `dist`,
  `build`, `target`, `.git`, `.next`, `coverage`, hidden dirs like `.codegraph`; cap file size 1 MB.
- Per file: `file` node; top-level functions (declarations, arrow/function expressions bound to
  const/let/var), classes (+ methods, properties), interfaces, type aliases, enums, exported vars
  as `constant`/`variable`. `is_exported` set for `export` declarations / `export {}` lists.
- `contains` edges: file → top-level symbols, class → methods/properties.
- `exports` edges: file → exported symbols.
- `unresolved_refs` emitted during extraction (resolved later in the same `index_project` run):
  - calls: every call expression inside a function/method body → `reference_kind='calls'`,
    `reference_name` = callee identifier or member property name (e.g. `obj.foo()` → `foo`).
  - `new Foo()` → `instantiates` ref `Foo`.
  - `extends X` / `implements Y` on classes/interfaces → refs of that kind.
  - `import ... from './mod'` → `imports` ref with the raw module specifier.
  - type references (optional v1): simple `type_identifier` in annotations → `references`.
- Resolution pass: imports first (relative paths, extensions `.ts/.tsx/.js/.jsx/.mjs/.cjs`, `/index.*`;
  tsconfig `compilerOptions.paths`/`baseUrl` if present; unresolved imports left failed). Then:
  calls/references prefer (1) same-file symbol, (2) symbol exported by an imported file,
  (3) unique global symbol by name. Member calls prefer same-file class methods, then imported
  class methods, then unique global. Confidence: same-file/imported = 0.9, unique global = 0.6.
  Resolved refs insert edges (with `line`, `col`, `provenance='tree-sitter'`), delete/mark the ref row;
  unmatched refs marked `status='failed'`. Never emit self-edges for `calls`.

### Tests

`cargo test -p wecode-core` from `src-tauri/`: create temp fixture project (2–3 TS files with
imports, call, class extends/implements), index into temp DB, assert nodes/edges/queries/map/
impact/path/search/file tree/FTS, plus a test on this repo's own `src/` (at least smoke).

### Incremental sync additions

```rust
pub fn index_project_incremental(
    root: &Path,
    db_path: &Path,
    on_progress: &(dyn Fn(IndexProgress) + Send + Sync),
) -> anyhow::Result<IndexSummary>;
pub fn index_project_incremental_with_options(
    root: &Path,
    db_path: &Path,
    options: &IndexOptions,
    on_progress: &(dyn Fn(IndexProgress) + Send + Sync),
) -> anyhow::Result<IndexSummary>;
```

- `index_project` remains a deterministic full rebuild. `index_project_incremental` reuses
  unchanged files (stat check + content hash), parses changed/added files in parallel with rayon,
  removes deleted files, and rebuilds resolution edges from the internal `extracted_refs` snapshot.
- Databases opened with an older schema/extractor fall back to a full rebuild. `PRAGMA user_version`
  tracks the shared SQLite schema generation across `wecode-core` and `wecode-explain`.
- Tauri watcher: a debounced `notify` watcher runs incremental sync after workspace edits and emits
  `index:synced` (`{ root, summary }`). Manual indexing and watcher syncs share one sync lock.

### Entry-point & flow additions (round 2)

```rust
pub fn get_file_node(db_path: &Path, file_path: &str) -> anyhow::Result<Option<NodeRef>>;
pub fn get_entry_points(db_path: &Path, limit: usize) -> anyhow::Result<EntryPointsPayload>; // topLevel, tests, hubs
pub fn get_entry_paths(db_path: &Path, target_id: &str, max_paths: usize) -> anyhow::Result<Vec<EntryPath>>;
```

Wire models: `EntryPointFile { node, call_count, reaches }`, `EntryHub { node, dependents }`,
`EntryPointsPayload { top_level, tests, hubs }`, `EntryPath { entry, root_kind: "test"|"top-level"|"root", path: PathResult }`.
Tauri commands: `get_file_node(filePath)`, `get_entry_points(limit?)`, `get_entry_paths(targetId, maxPaths?)`.
`get_entry_paths` walks incoming `calls`/`references`/`instantiates` edges from the target; file nodes and
nodes with no matching incoming edges are roots (`test` if the path matches a test pattern); returns shortest paths.

## Crate `wecode-explain` (`src-tauri/crates/explain`) — owner: explain agent

Local coding-agent CLI runner + annotations/threads store (same SQLite file as core; create its
tables with `CREATE TABLE IF NOT EXISTS` on open). **Independent crate** — no dependency on
`wecode-core`: read the graph tables directly via `rusqlite` using the schema above. Hashing:
`node_content_hash` = sha256 hex of the node's source slice (lines `start_line..=end_line` of
`file_path`); `folder_content_hash` = sha256 hex over sorted `(path, content_hash)` rows from
`files` whose path is the folder or under it (`"."` = all files).

### Public API (re-exported from `lib.rs`)

```rust
pub fn detect_agents() -> Vec<AgentInfo>;
pub fn get_annotation(db_path: &Path, root: &Path, target_kind: &str, target_id: &str) -> anyhow::Result<Option<AnnotationRecord>>; // latest + `fresh`
pub fn explain_target(db_path: &Path, root: &Path, target_kind: &str, target_id: &str, agent_id: &str, force: bool, request_id: &str, on_event: &(dyn Fn(ExplainEvent) + Send + Sync)) -> anyhow::Result<AnnotationRecord>;
pub fn list_threads(db_path: &Path, target_kind: &str, target_id: &str) -> anyhow::Result<Vec<ThreadInfo>>;
pub fn get_thread(db_path: &Path, thread_id: &str) -> anyhow::Result<(ThreadInfo, Vec<ThreadMessage>)>;
pub fn ask_question(db_path: &Path, root: &Path, thread_id: Option<&str>, target_kind: &str, target_id: &str, question: &str, agent_id: &str, request_id: &str, on_event: &(dyn Fn(AskEvent) + Send + Sync)) -> anyhow::Result<AskResult>;
pub fn delete_thread(db_path: &Path, thread_id: &str) -> anyhow::Result<()>;
pub fn cancel_request(request_id: &str); // best effort kill of running child
```

Events: every run emits `status` then zero+ `chunk` (`delta` text) then `done` (payload) or `error`.
`ExplainEvent { request_id, #[serde(rename="type")] event_type: String, delta: Option<String>, message: Option<String>, record: Option<AnnotationRecord> }`.
`AskEvent { request_id, #[serde(rename="type")] event_type, delta, message, thread: Option<ThreadInfo>, reply: Option<ThreadMessage> }`.

### Tables

- `annotations(id PK, target_kind, target_id, kind, content_hash, payload TEXT(JSON Brief), agent, model NULL, created_at)`
  - `target_kind` ∈ `node | folder`; `kind` ∈ `brief` (node) | `folder_summary` (folder).
  - Freshness: content hash computed as described above (node source slice / folder file hashes).
    `get_annotation` returns latest row with `fresh = row.content_hash == current_hash` (no row → `None`).
  - `explain_target`: if cached fresh and `!force` → emit done immediately. Else build context, run CLI,
    parse Brief, validate citations (`file` exists under root, lines clamped; optional `nodeId` must
    exist in DB), save row, emit done. On CLI failure emit error event and return Err.
  - Folder target ids are folder paths relative to root (`"."` = root, e.g. `"src/lib"`).
- `threads(id PK, target_kind, target_id, title, agent, session_id NULL, created_at, updated_at)`
- `messages(id PK, thread_id, role ('user'|'assistant'), content, citations TEXT(JSON array), created_at)`

### Agent CLIs (`claude`, `codex`, `opencode`)

- Detect via PATH (`which`/`where` or crate) + `--version`. `AgentInfo { id, name, installed, version, path }`.
- One adapter per CLI in `agents/`: build headless read-only invocation in `root` cwd, e.g.
  `claude -p [--resume id] [--output-format stream-json --verbose] <prompt>`, `codex exec --json --sandbox read-only ...`,
  `opencode run ...`. Check the installed CLIs' `--help` if present; keep args isolated in adapters,
  no shell interpolation (`std::process::Command`), pass prompt via stdin when supported to avoid argv limits.
- Parse line-delimited JSON events when available, else raw stdout chunks. Capture stderr for error
  messages. Timeout (e.g. 180s) + cancel via `cancel_request`. Track session id when the CLI reports one.
- Structured Brief prompt: context + "reply with ONLY JSON matching this schema"; parse first `{`..last `}`;
  fallback to `purpose = raw text` with low confidence if JSON is unrecoverable.
- Follow-up `ask_question`: load/create thread (store user message), pass target context + thread
  history (or resume session id if the adapter supports it), stream answer, extract citations if
  present, save assistant message, return `AskResult`.
- Tests: unit-test JSON/brief parsing, citation validation, cache freshness + table roundtrips using a
  fake agent shell script (temp executable) — no network/real model calls in tests.

## Tauri commands (`src-tauri/src/`, owner: integrator)

### Swarm C2 & risk triage additions

- Review overview (`get_review_overview`) includes `risk: ReviewRiskAssessment[]` computed deterministically in
  `worktree::assess_review_risk_with_validation` from graph fan-in/fan-out, exported API changes, security/IPC boundaries,
  test/docs/leaf helpers, and failed deterministic/agent rule results (`failedRules` escalates affected symbols to High Risk).
- `swarm.rs` owns C2 mission state persisted at `<project_db>.swarm.json` alongside `.agents.json`:
  `SwarmMission { units, conflicts, events, alertLevel }`, `SwarmUnit { role, callsign, sectorPaths, changedFiles, changedSymbols, gate, phase }`,
  RoE gates `green | amber | red`, conflict detection (file/sector/symbol overlap + cross-unit call-coupled/mutual calls),
  mission phase timeline and ALL STOP. Persisted replay checkpoints (`SwarmCheckpoint`) capture changed files, symbol diffs,
  risk assessments, deterministic validation results and conflicts; `get_swarm_checkpoint(missionId, checkpointId)` serves them
  to the Tactical Ops replay inspector.
- `start_agent_run` accepts optional `missionId`, `role`, `callsign`, `sectorPaths`; spawned workers register as swarm units and
  agent lifecycle events update unit phase/gates + emit `swarm:event` (`SwarmEventPayload { mission, event }`).
- Commands: `get_swarm_store`, `get_swarm_checkpoint(missionId, checkpointId)`, `create_swarm_mission(objective, title?)`,
  `set_swarm_mission_status(missionId, status)`, `refresh_swarm_mission(missionId)` (patrol: updates files/symbols/gates/conflicts
  and captures replay checkpoints), `set_swarm_unit_sector(missionId, unitId, sectorPaths)`, `all_stop_swarm(missionId)`.
  Events: `swarm:event`.
- Review UI: Executive Sitrep (intent / what changed / verification proof), 3-tier risk triage queue, semantic cross-file
  feature/flow grouping (`IPC Contract`, `Rust Handler`, `UI Component`, ...), keyboard shortcuts `J/K/V/C/R/A`, and
  "Send fix to agent" which dispatches a targeted fix order into the same worktree, then refreshes review data when the
  fix worker settles. Agents tab gains Operations / Tactical Ops (TOC) modes with HUD, sector map, unit tokens,
  comms vectors, conflict alerts, radio feed, Direct Order box, sector reassignment, ALL STOP and checkpoint replay inspector.

Command names and payloads are pinned in `src/lib/ipc.ts` (e.g. `invoke("search_nodes", { query, limit })`).
Events: `index:progress` (`IndexProgress`), `index:synced` (`{ root, summary }`), `swarm:event` (`SwarmEventPayload`), `explain:event` (`ExplainEvent`), `ask:event` (`AskEvent`).
`open_in_editor(filePath, line?, column?)` launches a detected editor CLI (`WECODE_EDITOR` or `code`/`cursor`/`windsurf`/`zed`/`subl`/`idea`) without shell interpolation and confines paths to the active project root.
DB path: `<app_data_dir>/projects/<hash-of-root>.db`; settings JSON `<app_data_dir>/settings.json`.

## Frontend (`src/`, owner: frontend agent)

Only touch `src/**` except `src/types/wire.ts` and `src/lib/ipc.ts` (contract files). Read
`docs/PLAN.md`, `docs/CONTRACTS.md`, `src/types/wire.ts`, `src/lib/ipc.ts`.

- Stack: React 19 + TS + Vite, `@xyflow/react`, `lucide-react`, plain CSS (no Tailwind).
- Screens/features:
  - Empty state: pick a project folder (`pickProjectFolder()` from ipc); show open project + Index/Reindex button with progress bar from `onIndexProgress`; stats.
  - Shell: top bar (project name, stats, search input/⌘K palette), left sidebar (file tree, module list/search), main area, right inspector.
  - Views: (a) Graph canvas (React Flow): focus node centered, direct callers left, callees right, click refocuses, expand depth 2 toggle; edge labels/colors by kind; (b) Symbol view: code with line numbers, clickable callers/callees; (c) Map: folder modules with links (can render as React Flow or custom SVG layered layout); (d) Flow: path finder between two selected/entered symbols.
  - Inspector: node header (kind, name, file:line, signature), Brief panel (Explain button, agent picker, streaming text via `onExplainEvent`, structured brief display with clickable citations, stale badge + Regenerate), Ask box (thread, messages, streaming via `onAskEvent`, citations clickable).
  - Folder selection in sidebar shows folder summary brief (targetKind "folder").
  - Selecting a citation jumps to the node/file.
- Must keep `npm run build` (tsc + vite build) green. No direct `invoke` in components — only `ipc.ts`.
- Polish matters: dark theme (warm neutral paper/ink feel), monospace symbol names, responsive layout, empty/loading/error states.
