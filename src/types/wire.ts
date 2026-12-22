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
export type DefaultViewSetting =
  | "graph"
  | "symbol"
  | "map"
  | "flow"
  | "entries"
  | "review"
  | "agents"
  | "rules"
  | "learn";
export type ThemeSetting = "dark" | "light" | "system";
export type LanguageSetting = "en" | "zh";

export interface UiSettings {
  /** Base UI text size preset. */
  textSize?: TextSizeSetting;
  /** Disable non-essential animations/transitions. */
  reduceMotion?: boolean;
  /** ADHD-friendly calm mode: quieter surfaces, reduced motion, clear tab labels. */
  calmMode?: boolean;
  /** View opened when entering a project workspace. */
  defaultView?: DefaultViewSetting;
  /** Color theme: dark (default), light, or follow the OS. */
  theme?: ThemeSetting;
  /** UI + explanation language: English (default) or Simplified Chinese. */
  language?: LanguageSetting;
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
  /** Output language for the generated brief ("en" | "zh"); stored in the cache key. */
  language?: LanguageSetting | null;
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
  /** Output language for the answer ("en" | "zh"). */
  language?: LanguageSetting | null;
  /** The symbol the user is currently viewing (may differ from the thread target after clicking another node). */
  contextNodeId?: string | null;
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
// Worktrees & PR review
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
  /** Pull request number parsed from the created PR URL when available. */
  prNumber?: number | null;
  summary: string;
}

/** Review verdict submitted to GitHub for a worktree's branch pull request. */
export type PrReviewEvent = "approve" | "request_changes" | "comment";

export interface PrReviewOutcome {
  event: PrReviewEvent;
  /** Short human-readable confirmation (e.g. "Approved PR #42"). */
  summary: string;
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
  /** GitHub head commit SHA for the PR branch (when reported by gh). */
  headRefOid?: string | null;
  /** Matching local linked-worktree path when this PR branch is checked out. */
  worktreePath: string | null;
  files: PullRequestFile[];
}

/** Changes on a worktree branch relative to its base branch (committed + uncommitted). */
export interface ReviewDiffPayload {
  /** Base ref/commit the diff was computed against (e.g. "main" or merge-base hash). */
  base: string;
  files: WorktreeChangedFile[];
}

// ---------------------------------------------------------------------------
// Symbol-level review (graph diff between base checkout and a worktree)
// ---------------------------------------------------------------------------

export interface DiffLine {
  kind: "ctx" | "add" | "del";
  text: string;
  oldLine?: number | null;
  newLine?: number | null;
}

export type SymbolChangeKind = "added" | "modified" | "deleted";

/** One changed symbol (function/class/…), diffed between base index and worktree index. */
export interface SymbolChange {
  /** Head version when it exists, otherwise the deleted base version. */
  node: NodeRef;
  change: SymbolChangeKind;
  additions: number;
  deletions: number;
  /** Condensed diff of the symbol's source (context lines + added/deleted lines). */
  diff: DiffLine[];
}

export type ReviewRiskTier = "high" | "medium" | "low";

/** Deterministic graph-derived risk triage for one changed symbol. */
export interface ReviewRiskAssessment {
  symbolId: string;
  score: number;
  tier: ReviewRiskTier;
  /** Stable reason codes (e.g. `public_api_changed`, `security_boundary`). */
  reasons: string[];
  fanIn: number;
  fanOut: number;
  /** Titles of failed deterministic / agent rules affecting this symbol. */
  failedRules?: string[];
}

/** Everything the Review view needs for one worktree: files, changed symbols and their local graph. */
export interface ReviewOverviewPayload {
  base: string;
  files: WorktreeChangedFile[];
  symbols: SymbolChange[];
  /** Direct callers/callees/references around the changed symbols (context nodes, not changed). */
  neighbors: NodeRef[];
  /** Edges among changed symbols and their neighbors (union of base + head graphs). */
  edges: EdgeInfo[];
  /** Risk triage assessments aligned with `symbols` (missing on older cached payloads). */
  risk?: ReviewRiskAssessment[];
}

export interface ExplainChangeRequest {
  requestId: string;
  worktreePath: string;
  symbolId: string;
  agent: AgentId;
  model?: string | null;
  language?: LanguageSetting | null;
  /** Base branch/ref the change set is compared against (default: auto-detected main/master). */
  baseBranch?: string | null;
  force?: boolean;
}

/** One commit that the reviewed branch adds on top of the base branch (git log base..HEAD). */
export interface ReviewCommit {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  /** Unix ms commit timestamp. */
  date: number;
}

/** Read-only source of a file inside a review worktree (so added/untracked files can be opened too). */
export interface ReviewFileSource {
  path: string;
  content: string;
  language: string;
}

/** One real edge in the compact Learn graph slice (`LearnGraphEdge` in Rust). */
export interface LearnGraphEdge {
  source: string;
  target: string;
  kind: EdgeKind | string;
}

/** Compact connected slice of the live code graph used by Learn demos and labs. */
export interface LearnGraphPayload {
  nodes: NodeRef[];
  edges: LearnGraphEdge[];
}

// ---------------------------------------------------------------------------
// Learn: agent-generated extension modules ("Extend with agent")
// ---------------------------------------------------------------------------

export interface LearnModuleStep {
  heading: string;
  body: string;
}

export interface LearnLabTest {
  name: string;
  args: unknown[];
  expected: unknown;
}

export interface LearnLabSpec {
  title: string;
  /** Name of the standalone JS function the learner edits. */
  fnName: string;
  intro: string;
  /** Runnable starter with TODO comments that fails the tests. */
  starter: string;
  tests: LearnLabTest[];
  hints: string[];
  /** Reference solution that passes every test. */
  solution: string;
}

/** A short lesson (optionally with a coding lab) generated by the local agent. */
export interface LearnModule {
  id?: string | null;
  title: string;
  goal: string;
  minutes: number;
  steps: LearnModuleStep[];
  lab?: LearnLabSpec | null;
}

export interface GenerateLearnModuleRequest {
  requestId: string;
  topic: string;
  /** Titles of modules/labs already shown, so the agent avoids duplicates. */
  existingTitles?: string[];
  agent: AgentId | string;
  model?: string | null;
  language?: LanguageSetting | null;
}

export interface LearnEvent {
  requestId: string;
  type: AgentEventType;
  delta?: string | null;
  message?: string | null;
  module?: LearnModule | null;
}

// ---------------------------------------------------------------------------
// Review rules & pre-PR validation
// ---------------------------------------------------------------------------

export type RuleKind = "no_pattern" | "forbid_path" | "require_path" | "agent";

/** A rule checked against a worktree before a PR is created. */
export interface ReviewRule {
  id: string;
  title: string;
  kind: RuleKind;
  enabled: boolean;
  /** Rust regex (for "no_pattern"): matched against added lines of the diff. */
  pattern?: string | null;
  /** Glob patterns (for "forbid_path" / "require_path"), e.g. "src/**". */
  paths?: string[] | null;
  /** Instruction for the local agent (for "agent" rules). */
  prompt?: string | null;
  /** True for the built-in presets. */
  builtin?: boolean;
}

export interface ReviewRules {
  rules: ReviewRule[];
}

export interface RuleHit {
  file: string;
  line: number;
  text: string;
}

export interface RuleResult {
  id: string;
  title: string;
  kind: RuleKind;
  status: "pass" | "fail" | "warn" | "skipped";
  message: string;
  hits: RuleHit[];
}

/** Outcome of running the enabled rules against one worktree. */
export interface ReviewValidation {
  worktreePath: string;
  base: string;
  head: string;
  passed: boolean;
  runAt: number;
  results: RuleResult[];
}

export interface ValidateReviewRequest {
  requestId: string;
  worktreePath: string;
  baseBranch?: string | null;
  agent: AgentId;
  model?: string | null;
  language?: LanguageSetting | null;
}

/** One-click explanation of the whole PR / change set (overall purpose, main changes, risks). */
export interface ExplainPrOverviewRequest {
  requestId: string;
  worktreePath: string;
  baseBranch?: string | null;
  agent: AgentId;
  model?: string | null;
  language?: LanguageSetting | null;
  force?: boolean;
}

// ---------------------------------------------------------------------------
// Batch codebase explanations ("Explain all functions")
// ---------------------------------------------------------------------------

/** A symbol that still needs a brief, used by the one-click batch explain job. */
export interface BriefCandidate {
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

export interface BriefCoverage {
  /** Explainable symbols (function / method / class / interface) in the graph. */
  total: number;
  /** Symbols that already have at least one stored brief. */
  explained: number;
  /** Unexplained symbols, in explain order (functions first, then by file/line). */
  candidates: BriefCandidate[];
}

// ---------------------------------------------------------------------------
// Agent team: manager chat + worker agents (each in its own git worktree)
// ---------------------------------------------------------------------------

export type AgentRunStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

/** One worker agent run, persisted per project. */
export interface AgentRun {
  id: string;
  title: string;
  prompt: string;
  agent: string;
  model?: string | null;
  worktreePath: string;
  branch: string;
  slug: string;
  status: AgentRunStatus;
  createdAt: number;
  startedAt?: number | null;
  finishedAt?: number | null;
  exitCode?: number | null;
  error?: string | null;
}

export interface StartAgentRunRequest {
  title: string;
  prompt: string;
  slug?: string | null;
  branch?: string | null;
  /** Reuse an existing owned worktree instead of creating one from slug/branch. */
  worktreePath?: string | null;
  agent: AgentId | string;
  model?: string | null;
  baseBranch?: string | null;
  /** Optional C2 swarm assignment for this worker run. */
  missionId?: string | null;
  role?: SwarmRole | string | null;
  callsign?: string | null;
  sectorPaths?: string[] | null;
}

export type AgentEventType = "status" | "chunk" | "done" | "error";

export interface AgentEvent {
  runId: string;
  type: AgentEventType;
  delta?: string | null;
  message?: string | null;
  run?: AgentRun | null;
}

/** A task suggested by the manager agent that the user can spawn as a worker run. */
export interface ManagerTask {
  title: string;
  prompt: string;
  slug?: string | null;
  agent?: AgentId | string | null;
}

export interface ManagerTurn {
  role: "user" | "manager";
  content: string;
}

export interface ManagerChatRequest {
  requestId: string;
  message: string;
  history?: ManagerTurn[];
  agent: AgentId | string;
  model?: string | null;
  language?: LanguageSetting | null;
}

export interface ManagerChatReply {
  reply: string;
  tasks: ManagerTask[];
}

// ---------------------------------------------------------------------------
// Military C2 Agent Swarm: missions, units, sectors, RoE gates & telemetry
// ---------------------------------------------------------------------------

export type SwarmRole = "planner" | "recon" | "engineer" | "verifier";
export type SwarmGate = "green" | "amber" | "red";
export type SwarmUnitStatus =
  | "idle"
  | "engaged"
  | "verifying"
  | "awaiting_signoff"
  | "complete"
  | "failed"
  | "stopped";
export type SwarmUnitPhase = "idle" | "recon" | "deployed" | "verifying" | "awaiting_signoff" | "complete";
export type SwarmMissionStatus = "planning" | "active" | "paused" | "hold" | "complete" | "aborted";

export interface SwarmUnit {
  id: string;
  missionId: string;
  callsign: string;
  role: SwarmRole | string;
  agent: string;
  model?: string | null;
  title: string;
  prompt: string;
  status: SwarmUnitStatus | string;
  phase: SwarmUnitPhase | string;
  worktreePath: string;
  branch: string;
  runId?: string | null;
  sectorPaths: string[];
  changedFiles: string[];
  changedSymbols?: string[];
  gate: SwarmGate | string;
  gateReason?: string | null;
  createdAt: number;
  updatedAt: number;
  lastActivity?: string | null;
}

export interface SwarmConflict {
  id: string;
  kind: "file_overlap" | "sector_overlap" | string;
  severity: "amber" | "red" | string;
  unitIds: string[];
  paths: string[];
  /** Human-readable symbol names involved (`symbol_overlap` / `call_coupled`). */
  symbols?: string[];
  message: string;
  detectedAt: number;
}

export interface SwarmEvent {
  id: string;
  missionId: string;
  ts: number;
  kind: string;
  callsign?: string | null;
  unitId?: string | null;
  message: string;
  gate?: SwarmGate | string | null;
  meta?: Record<string, unknown> | null;
}

export interface SwarmMission {
  id: string;
  title: string;
  objective: string;
  status: SwarmMissionStatus | string;
  createdAt: number;
  updatedAt: number;
  units: SwarmUnit[];
  conflicts: SwarmConflict[];
  events: SwarmEvent[];
  /** DEFCON-style alert level: 1 = highest alert, 5 = nominal. */
  alertLevel: number;
}

export interface SwarmCheckpoint {
  id: string;
  missionId: string;
  unitId?: string | null;
  callsign?: string | null;
  ts: number;
  label: string;
  worktreePath: string;
  branch: string;
  runStatus?: string | null;
  gate?: string | null;
  files: WorktreeChangedFile[];
  symbols: SymbolChange[];
  risk: ReviewRiskAssessment[];
  validation?: ReviewValidation | null;
  changedSymbols?: string[];
  conflicts?: SwarmConflict[];
}

export interface SwarmStore {
  missions: SwarmMission[];
  activeMissionId: string | null;
  /** Persisted replay snapshots (changed files, symbol diffs, validation results). */
  checkpoints?: SwarmCheckpoint[];
}

export interface SwarmEventPayload {
  mission: SwarmMission;
  event?: SwarmEvent | null;
}

export interface ManagerEvent {
  requestId: string;
  type: AgentEventType;
  delta?: string | null;
  message?: string | null;
  reply?: ManagerChatReply | null;
}
