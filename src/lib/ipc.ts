// Typed wrappers around Tauri commands and events. Components must go through this module,
// never call `invoke` directly.

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { t } from "../i18n";
import type {
  AgentEvent,
  AgentId,
  AgentInfo,
  AgentRun,
  AnnotationRecord,
  ManagerChatReply,
  ManagerChatRequest,
  ManagerEvent,
  StartAgentRunRequest,
  AskEvent,
  AskRequest,
  AskResult,
  BriefCoverage,
  CallFlowPayload,
  EntryPath,
  EntryPointsPayload,
  ExplainChangeRequest,
  ExplainEvent,
  ExplainPrOverviewRequest,
  ExplainRequest,
  GenerateLearnModuleRequest,
  FileTreeNode,
  GraphStats,
  ImpactResult,
  IndexProgress,
  IndexSummary,
  MapPayload,
  LanguageSetting,
  LearnEvent,
  LearnGraphPayload,
  LearnModule,
  NodeDetail,
  NodeRef,
  OpenPullRequest,
  PathResult,
  PrReviewEvent,
  PrReviewOutcome,
  ProjectInfo,
  ReviewCommit,
  ReviewDiffPayload,
  ReviewFileSource,
  ReviewOverviewPayload,
  ReviewRules,
  ReviewValidation,
  SearchHit,
  SwarmCheckpoint,
  SwarmEventPayload,
  SwarmStore,
  ValidateReviewRequest,
  Settings,
  SourceCode,
  TargetKind,
  ThreadDetail,
  ThreadInfo,
  WorktreeChangedFile,
  WorktreeInfo,
  WorktreeSyncResult,
} from "../types/wire";

/** Opens the native folder picker. Returns null when the user cancels. */
export async function pickProjectFolder(): Promise<string | null> {
  const selected = await open({
    directory: true,
    multiple: false,
    title: t("Open project folder"),
  });
  return typeof selected === "string" ? selected : null;
}

export const getProject = () => invoke<ProjectInfo | null>("get_project");
export const openProject = (path: string) => invoke<ProjectInfo>("open_project", { path });
export const indexProject = () => invoke<IndexSummary>("index_project");
export const getStats = () => invoke<GraphStats>("get_stats", {});

export const searchNodes = (query: string, limit = 30) =>
  invoke<SearchHit[]>("search_nodes", { query, limit });

export const getNode = (id: string) => invoke<NodeDetail>("get_node", { id });

export const getSource = (path: string, start?: number, end?: number) =>
  invoke<SourceCode>("get_source", { path, start: start ?? null, end: end ?? null });

export const getImpact = (id: string, depth = 2, direction: "incoming" | "outgoing" = "incoming") =>
  invoke<ImpactResult>("get_impact", { id, depth, direction });

export const findPath = (from: string, to: string, maxDepth = 8) =>
  invoke<PathResult | null>("find_path", { from, to, maxDepth });

export const getMap = (depth = 2) => invoke<MapPayload>("get_map", { depth });
export const getFileTree = () => invoke<FileTreeNode[]>("get_file_tree", {});

/** Exact lookup of the `file` node for a project-relative path (null when not indexed). */
export const getFileNode = (filePath: string) =>
  invoke<NodeRef | null>("get_file_node", { filePath });

export const getEntryPoints = (limit = 8) =>
  invoke<EntryPointsPayload>("get_entry_points", { limit });

/** Shortest call-flow paths from upstream entry roots (tests, top-level files, root callers) to `targetId`. */
export const getEntryPaths = (targetId: string, maxPaths = 6) =>
  invoke<EntryPath[]>("get_entry_paths", { targetId, maxPaths });

/** Branching outgoing call flow from `startId` (calls + instantiates), up to `depth` hops. */
export const getCallFlow = (startId: string, depth = 3, maxNodes = 150) =>
  invoke<CallFlowPayload>("get_call_flow", { startId, depth, maxNodes });

/** Compact connected slice of the live graph (real symbols + edges) for Learn demos and labs. */
export const getLearnGraph = (limit = 6) => invoke<LearnGraphPayload>("get_learn_graph", { limit });

export const detectAgents = () => invoke<AgentInfo[]>("detect_agents", {});

/** Model ids/suggestions for an agent (opencode: live list from `opencode models`; claude/codex: common aliases). */
export const listAgentModels = (agent: AgentId) => invoke<string[]>("list_agent_models", { agent });

export const getAnnotation = (
  targetKind: TargetKind,
  targetId: string,
  language?: LanguageSetting | null,
) =>
  invoke<AnnotationRecord | null>("get_annotation", {
    targetKind,
    targetId,
    language: language ?? null,
  });

/** Coverage of stored briefs + the next unexplained functions for the one-click batch explain job. */
export const getBriefCoverage = (limit = 200) =>
  invoke<BriefCoverage>("get_brief_coverage", { limit });

export const explainTarget = (request: ExplainRequest) =>
  invoke<AnnotationRecord>("explain_target", { ...request });

export const cancelExplain = (requestId: string) =>
  invoke<void>("cancel_explain", { requestId });

export const listThreads = (targetKind: TargetKind, targetId: string) =>
  invoke<ThreadInfo[]>("list_threads", { targetKind, targetId });

export const getThread = (threadId: string) => invoke<ThreadDetail>("get_thread", { threadId });

export const askQuestion = (request: AskRequest) =>
  invoke<AskResult>("ask_question", { ...request });

export const deleteThread = (threadId: string) =>
  invoke<void>("delete_thread", { threadId });

export const getSettings = () => invoke<Settings>("get_settings", {});
export const setSettings = (settings: Settings) => invoke<Settings>("set_settings", { settings });

export const getReviewRules = () => invoke<ReviewRules>("get_review_rules", {});
export const setReviewRules = (rules: ReviewRules) =>
  invoke<ReviewRules>("set_review_rules", { rules });
/** Fast deterministic checks only (pattern / path rules). */
export const runReviewChecks = (worktreePath: string, baseBranch?: string | null) =>
  invoke<ReviewValidation>("run_review_checks", { worktreePath, baseBranch: baseBranch ?? null });
/** Full validation: deterministic checks + enabled agent rules (cancel via cancelExplain(requestId)). */
export const validateReview = (request: ValidateReviewRequest) =>
  invoke<ReviewValidation>("validate_review", { ...request });

/** Explain the whole PR / change set (streams over `explain:event`, cached). */
export const explainPrOverview = (request: ExplainPrOverviewRequest) =>
  invoke<AnnotationRecord>("explain_pr_overview", { ...request });

/** Latest cached PR-level explanation for a worktree (freshness computed by the backend). */
export const getPrOverviewAnnotation = (
  worktreePath: string,
  baseBranch?: string | null,
  language?: LanguageSetting | null,
) =>
  invoke<AnnotationRecord | null>("get_pr_overview_annotation", {
    worktreePath,
    baseBranch: baseBranch ?? null,
    language: language ?? null,
  });

export const listWorktrees = () => invoke<WorktreeInfo[]>("list_worktrees", {});
/** Create a new linked git worktree under .worktrees/ for a branch. */
export const createWorktree = (slug: string, branch: string, baseBranch?: string | null) =>
  invoke<WorktreeInfo>("create_agent_worktree", {
    slug,
    branch,
    baseBranch: baseBranch ?? null,
  });
export const getWorktreeDiff = (worktreePath: string) =>
  invoke<WorktreeChangedFile[]>("get_worktree_diff", { worktreePath });
export const commitAndPushWorktree = (opts: {
  worktreePath: string;
  message: string;
  push: boolean;
  createPr: boolean;
  prTitle?: string | null;
  prBody?: string | null;
  /** Base branch for the PR (e.g. "main"); defaults to the repository default branch. */
  baseBranch?: string | null;
  draft?: boolean;
  labels?: string[];
  reviewers?: string[];
}) => invoke<WorktreeSyncResult>("commit_and_push_worktree", { ...opts });
/** Submit a review on the GitHub PR for this worktree's branch (`gh pr review`). */
export const submitPrReview = (
  worktreePath: string,
  event: PrReviewEvent,
  body?: string | null,
) =>
  invoke<PrReviewOutcome>("submit_pr_review", {
    worktreePath,
    event,
    body: body ?? null,
  });
/** Branch-level changes in a worktree relative to its base branch (default: auto-detected main/master). */
export const getReviewDiff = (worktreePath: string, baseBranch?: string | null) =>
  invoke<ReviewDiffPayload>("get_review_diff", { worktreePath, baseBranch: baseBranch ?? null });

/** Files + symbol-level graph diff + local neighborhood for reviewing one worktree. */
export const getReviewOverview = (worktreePath: string, baseBranch?: string | null) =>
  invoke<ReviewOverviewPayload>("get_review_overview", { worktreePath, baseBranch: baseBranch ?? null });

/** Ask the local agent what a changed symbol's modification does and why (streams over `explain:event`). */
export const explainChange = (request: ExplainChangeRequest) =>
  invoke<AnnotationRecord>("explain_change", { ...request });

/** Latest cached explanation for a changed symbol (freshness computed by the backend). */
export const getChangeAnnotation = (
  worktreePath: string,
  symbolId: string,
  language?: LanguageSetting | null,
  baseBranch?: string | null,
) =>
  invoke<AnnotationRecord | null>("get_change_annotation", {
    worktreePath,
    symbolId,
    language: language ?? null,
    baseBranch: baseBranch ?? null,
  });

/** Commits the worktree branch adds on top of the base branch (git log base..HEAD), newest first. */
export const getReviewCommits = (worktreePath: string, baseBranch?: string | null) =>
  invoke<ReviewCommit[]>("get_review_commits", {
    worktreePath,
    baseBranch: baseBranch ?? null,
  });

/** Branch names available as a comparison base for this worktree (local + remote branches, sorted). */
export const listReviewBranches = (worktreePath: string) =>
  invoke<string[]>("list_review_branches", { worktreePath });

/** Read a file from a review worktree (for viewing added/modified files that aren't in the main index). */
export const getReviewFile = (worktreePath: string, filePath: string) =>
  invoke<ReviewFileSource>("get_review_file", { worktreePath, filePath });

/** Open GitHub pull requests for the current project repository (via the local `gh` CLI). */
export const listOpenPrs = () => invoke<OpenPullRequest[]>("list_open_prs", {});

/** Open a project file in the user's editor CLI at an optional 1-based line/column. */
export const openInEditor = (filePath: string, line?: number | null, column?: number | null) =>
  invoke<string>("open_in_editor", { filePath, line: line ?? null, column: column ?? null });

export function onIndexProgress(handler: (p: IndexProgress) => void): Promise<UnlistenFn> {
  return listen<IndexProgress>("index:progress", (e) => handler(e.payload));
}

/** Fired after the workspace watcher finishes a debounced incremental sync. */
export interface IndexSyncedEvent {
  root: string;
  summary: IndexSummary;
}

export function onIndexSynced(handler: (e: IndexSyncedEvent) => void): Promise<UnlistenFn> {
  return listen<IndexSyncedEvent>("index:synced", (e) => handler(e.payload));
}

export function onExplainEvent(handler: (e: ExplainEvent) => void): Promise<UnlistenFn> {
  return listen<ExplainEvent>("explain:event", (e) => handler(e.payload));
}

export function onAskEvent(handler: (e: AskEvent) => void): Promise<UnlistenFn> {
  return listen<AskEvent>("ask:event", (e) => handler(e.payload));
}

// ---------------------------------------------------------------------------
// Agent team (manager + workers)
// ---------------------------------------------------------------------------

export const listAgentRuns = () => invoke<AgentRun[]>("list_agent_runs", {});
export const startAgentRun = (request: StartAgentRunRequest) =>
  invoke<AgentRun>("start_agent_run", {
    ...request,
    missionId: request.missionId ?? null,
    role: request.role ?? null,
    callsign: request.callsign ?? null,
    sectorPaths: request.sectorPaths ?? null,
  });
export const stopAgentRun = (runId: string) => invoke<void>("stop_agent_run", { runId });

// ---------------------------------------------------------------------------
// Military C2 Agent Swarm missions
// ---------------------------------------------------------------------------

export const getSwarmStore = () => invoke<SwarmStore>("get_swarm_store", {});
export const getSwarmCheckpoint = (missionId: string, checkpointId: string) =>
  invoke<SwarmCheckpoint | null>("get_swarm_checkpoint", { missionId, checkpointId });
export const createSwarmMission = (objective: string, title?: string | null) =>
  invoke<SwarmEventPayload>("create_swarm_mission", {
    title: title ?? null,
    objective,
  });
export const setSwarmMissionStatus = (missionId: string, status: string) =>
  invoke<SwarmEventPayload>("set_swarm_mission_status", { missionId, status });
export const refreshSwarmMission = (missionId: string) =>
  invoke<SwarmEventPayload>("refresh_swarm_mission", { missionId });
export const setSwarmUnitSector = (missionId: string, unitId: string, sectorPaths: string[]) =>
  invoke<SwarmEventPayload>("set_swarm_unit_sector", { missionId, unitId, sectorPaths });
export const allStopSwarm = (missionId: string) =>
  invoke<SwarmEventPayload>("all_stop_swarm", { missionId });
export function onSwarmEvent(handler: (e: SwarmEventPayload) => void): Promise<UnlistenFn> {
  return listen<SwarmEventPayload>("swarm:event", (e) => handler(e.payload));
}
export const getAgentRunLog = (runId: string, maxChars?: number | null) =>
  invoke<string>("get_agent_run_log", { runId, maxChars: maxChars ?? null });
export const managerChat = (request: ManagerChatRequest) =>
  invoke<ManagerChatReply>("manager_chat", { ...request });
export const cancelManagerChat = (requestId: string) =>
  invoke<void>("cancel_manager_chat", { requestId });

export function onAgentEvent(handler: (e: AgentEvent) => void): Promise<UnlistenFn> {
  return listen<AgentEvent>("agent:event", (e) => handler(e.payload));
}

export function onManagerEvent(handler: (e: ManagerEvent) => void): Promise<UnlistenFn> {
  return listen<ManagerEvent>("manager:event", (e) => handler(e.payload));
}

// ---------------------------------------------------------------------------
// Harness side panel (embedded native web view on the right, plugin-driven)
// ---------------------------------------------------------------------------

export type HarnessWebAction = "back" | "forward" | "reload";

/** Create (or navigate) the embedded child webview positioned over the panel host (logical CSS px). */
export const harnessOpen = (url: string, x: number, y: number, width: number, height: number) =>
  invoke<void>("harness_open", { url, x, y, width, height });
/** Move / resize the embedded webview (use off-screen bounds to temporarily hide it). */
export const harnessSetBounds = (x: number, y: number, width: number, height: number) =>
  invoke<void>("harness_set_bounds", { x, y, width, height });
/** Navigate the embedded webview to another http(s) URL. */
export const harnessNavigate = (url: string) => invoke<void>("harness_navigate", { url });
/** History / reload inside the embedded webview. */
export const harnessAction = (action: HarnessWebAction) =>
  invoke<void>("harness_action", { action });
/** Destroy the embedded webview (panel closed). */
export const harnessClose = () => invoke<void>("harness_close", {});

// ---------------------------------------------------------------------------
// Learn: agent-generated extension modules
// ---------------------------------------------------------------------------

/** Ask the local agent to design a short lesson (optionally with a TODO lab) for the Learn tab. */
export const generateLearnModule = (request: GenerateLearnModuleRequest) =>
  invoke<LearnModule>("generate_learn_module", { ...request });

export function onLearnEvent(handler: (e: LearnEvent) => void): Promise<UnlistenFn> {
  return listen<LearnEvent>("learn:event", (e) => handler(e.payload));
}

export const cancelLearnModule = (requestId: string) =>
  invoke<void>("cancel_learn_generation", { requestId });
