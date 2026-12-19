// Wire types — must mirror the Rust structs in wecode-core / wecode-explain (camelCase JSON).
// No runtime imports here.

export type NodeKind =
  | "file"
  | "class"
  | "interface"
  | "enum"
  | "type_alias"
  | "function"
  | "method"
  | "property"
  | "field"
  | "constant"
  | "variable"
  | "namespace";

export type EdgeKind =
  | "contains"
  | "calls"
  | "imports"
  | "exports"
  | "extends"
  | "implements"
  | "references"
  | "instantiates";

export interface ProjectInfo {
  root: string;
  name: string;
  indexed: boolean;
}

export interface GraphStats {
  files: number;
  nodes: number;
  edges: number;
  nodesByKind: Record<string, number>;
  edgesByKind: Record<string, number>;
  lastIndexedAt: number | null;
  dbSizeBytes: number;
}

export interface IndexProgress {
  phase: "scanning" | "extracting" | "resolving" | "done" | "error";
  current: number;
  total: number;
  currentFile?: string | null;
  message?: string | null;
}

export interface IndexSummary {
  filesIndexed: number;
  filesSkipped: number;
  nodes: number;
  edges: number;
  unresolved: number;
  durationMs: number;
  errors: string[];
}

export interface NodeRef {
  id: string;
  kind: NodeKind;
  name: string;
  qualifiedName: string;
  filePath: string;
  startLine: number;
  endLine: number;
  signature?: string | null;
  isExported: boolean;
}

export interface NodeInfo extends NodeRef {
  language: string;
  docstring?: string | null;
  startColumn: number;
  endColumn: number;
  isAsync: boolean;
  updatedAt: number;
}

export interface EdgeInfo {
  source: string;
  target: string;
  kind: EdgeKind;
  line?: number | null;
  column?: number | null;
  confidence: number;
  provenance: string;
}

/** incoming: node = source (caller); outgoing: node = target (callee). */
export interface RelatedEdge {
  edge: EdgeInfo;
  node: NodeRef;
}

export interface NodeDetail {
  node: NodeInfo;
  code: string;
  fileNodeId?: string | null;
  incoming: RelatedEdge[];
  outgoing: RelatedEdge[];
}

export interface SearchHit {
  node: NodeRef;
  score: number;
}

export interface ImpactNode {
  node: NodeRef;
  depth: number;
}

export interface ImpactResult {
  root: NodeRef;
  direction: "incoming" | "outgoing";
  nodes: ImpactNode[];
  edges: EdgeInfo[];
  truncated: boolean;
}

export interface PathResult {
  from: NodeRef;
  to: NodeRef;
  nodes: NodeRef[];
  edges: EdgeInfo[];
}

export interface FileRef {
  path: string;
  name: string;
}

export interface ModuleNode {
  id: string;
  label: string;
  path: string;
  fileCount: number;
  symbolCount: number;
  dependents: number;
  files: FileRef[];
}

export interface ModulePair {
  from: string;
  to: string;
  kind: string;
}

export interface ModuleLink {
  source: string;
  target: string;
  count: number;
  declared: number;
  kinds: Record<string, number>;
  pairs: ModulePair[];
}

export interface MapPayload {
  root: string;
  depth: number;
  modules: ModuleNode[];
  links: ModuleLink[];
  totalFiles: number;
  excludedUncertain: number;
}

export interface FileTreeNode {
  path: string;
  name: string;
  isDir: boolean;
  children: FileTreeNode[];
  nodeCount: number;
}

export interface SourceCode {
  path: string;
  content: string;
  language: string;
  startLine: number;
  endLine: number;
  totalLines: number;
}

export interface Citation {
  nodeId?: string | null;
  file?: string | null;
  startLine?: number | null;
  endLine?: number | null;
  label?: string | null;
}

export interface BriefInput {
  name: string;
  meaning: string;
  source?: string | null;
}

export interface Brief {
  purpose: string;
  inputs: BriefInput[];
  outputs: string;
  sideEffects: string[];
  steps: string[];
  caveats: string[];
  citations: Citation[];
  confidence: "high" | "medium" | "low";
}

export type TargetKind = "node" | "folder";
export type AnnotationKind = "brief" | "folder_summary";

export interface AnnotationRecord {
  id: string;
  targetKind: TargetKind;
  targetId: string;
  kind: AnnotationKind;
  contentHash: string;
  payload: Brief;
  agent: string;
  model?: string | null;
  createdAt: number;
  fresh: boolean;
}

export type AgentId = "claude" | "codex" | "opencode";

export interface AgentInfo {
  id: AgentId;
  name: string;
  installed: boolean;
  version?: string | null;
  path?: string | null;
}

export type EventType = "status" | "chunk" | "done" | "error";

export interface ExplainEvent {
  requestId: string;
  type: EventType;
  delta?: string | null;
  message?: string | null;
  record?: AnnotationRecord | null;
}

export interface ThreadInfo {
  id: string;
  targetKind: TargetKind;
  targetId: string;
  title: string;
  agent: string;
  sessionId?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ThreadMessage {
  id: string;
  threadId: string;
  role: "user" | "assistant";
  content: string;
  citations: Citation[];
  createdAt: number;
}

export interface ThreadDetail {
  thread: ThreadInfo;
  messages: ThreadMessage[];
}

export interface AskEvent {
  requestId: string;
  type: EventType;
  delta?: string | null;
  message?: string | null;
  thread?: ThreadInfo | null;
  reply?: ThreadMessage | null;
}

export interface AskResult {
  thread: ThreadInfo;
  reply: ThreadMessage;
}

export type TextSizeSetting = "compact" | "comfortable" | "large";
export type DefaultViewSetting = "graph" | "symbol" | "map" | "flow" | "entries";
export type ThemeSetting = "dark" | "light" | "system";

export interface UiSettings {
  /** Base UI text size preset. */
  textSize?: TextSizeSetting;
  /** Disable non-essential animations/transitions. */
  reduceMotion?: boolean;
  /** View opened when entering a project workspace. */
  defaultView?: DefaultViewSetting;
  /** Color theme: dark (default), light, or follow the OS. */
  theme?: ThemeSetting;
}

export interface Settings {
  defaultAgent?: AgentId | null;
  /** Per-agent model override, e.g. { claude: "sonnet", opencode: "anthropic/claude-sonnet-4-5" }. Empty/absent = CLI default. */
  models?: Partial<Record<AgentId, string>>;
  ui?: UiSettings;
}

export interface ExplainRequest {
  requestId: string;
  targetKind: TargetKind;
  targetId: string;
  agent: AgentId;
  /** Model override passed to the CLI (`--model`); omit/empty = CLI default. */
  model?: string | null;
  force?: boolean;
}

export interface AskRequest {
  requestId: string;
  threadId?: string | null;
  targetKind: TargetKind;
  targetId: string;
  question: string;
  agent: AgentId;
  /** Model override passed to the CLI (`--model`); omit/empty = CLI default. */
  model?: string | null;
}

// ---------------------------------------------------------------------------
// Entry points & call flows
// ---------------------------------------------------------------------------

/** "test" = test file / test function, "top-level" = file node with module-level calls, "root" = any other upstream root. */
export type EntryRootKind = "test" | "top-level" | "root";

/** A file-level entry point (top-level code or a test file). */
export interface EntryPointFile {
  node: NodeRef;
  /** Outgoing `calls` edges from the file node (module-level calls). */
  callCount: number;
  /** Distinct non-file symbols reachable from this file within a few hops. */
  reaches: number;
}

/** A most-depended-on symbol. */
export interface EntryHub {
  node: NodeRef;
  /** Distinct incoming callers/referrers. */
  dependents: number;
}

export interface EntryPointsPayload {
  topLevel: EntryPointFile[];
  tests: EntryPointFile[];
  hubs: EntryHub[];
}

/** One upstream entry and the shortest call-flow path from it to the target symbol. */
export interface EntryPath {
  entry: NodeRef;
  rootKind: EntryRootKind;
  path: PathResult;
}

/** Branching outgoing call flow from a starting symbol (calls + instantiates), depth-limited. */
export interface CallFlowPayload {
  root: NodeRef;
  depth: number;
  /** Reachable nodes with their minimum depth from root (root has depth 0). */
  nodes: ImpactNode[];
  edges: EdgeInfo[];
  /** True when deeper calls or additional symbols were cut off by the depth/node limit. */
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// Multi-Agent Worktrees & Graph Path Prediction
// ---------------------------------------------------------------------------

export interface WorktreeInfo {
  path: string;
  relativePath: string;
  branch: string;
  head: string;
  isMain: boolean;
  dirtyFiles: number;
}

export interface WorktreeChangedFile {
  path: string;
  status: "added" | "modified" | "deleted";
  additions: number;
  deletions: number;
}

export interface WorktreeSyncResult {
  committed: boolean;
  commitHash?: string | null;
  pushed: boolean;
  branch: string;
  prUrl?: string | null;
  summary: string;
}

export interface PredictedPath {
  path: string;
  reason: string;
  symbols: string[];
  confidence: "high" | "medium";
}

/** One changed file in a GitHub pull request (`gh pr list --json files`). */
export interface PullRequestFile {
  path: string;
  additions: number;
  deletions: number;
}

/** An open GitHub pull request, enriched with any matching local worktree checkout. */
export interface OpenPullRequest {
  number: number;
  title: string;
  headBranch: string;
  baseBranch: string;
  author: string;
  url: string;
  isDraft: boolean;
  updatedAt: string;
  reviewDecision: string | null;
  mergeStateStatus: string | null;
  /** Matching local linked-worktree path when this PR branch is checked out. */
  worktreePath: string | null;
  files: PullRequestFile[];
}
