// Typed wrappers around Tauri commands and events. Components must go through this module,
// never call `invoke` directly.

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import type {
  AgentId,
  AgentInfo,
  AnnotationRecord,
  AskEvent,
  AskRequest,
  AskResult,
  CallFlowPayload,
  EntryPath,
  EntryPointsPayload,
  ExplainEvent,
  ExplainRequest,
  FileTreeNode,
  GraphStats,
  ImpactResult,
  IndexProgress,
  IndexSummary,
  MapPayload,
  NodeDetail,
  NodeRef,
  OpenPullRequest,
  PathResult,
  PredictedPath,
  ProjectInfo,
  SearchHit,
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
  const selected = await open({ directory: true, multiple: false, title: "Open project folder" });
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

export const detectAgents = () => invoke<AgentInfo[]>("detect_agents", {});

/** Model ids/suggestions for an agent (opencode: live list from `opencode models`; claude/codex: common aliases). */
export const listAgentModels = (agent: AgentId) => invoke<string[]>("list_agent_models", { agent });

export const getAnnotation = (targetKind: TargetKind, targetId: string) =>
  invoke<AnnotationRecord | null>("get_annotation", { targetKind, targetId });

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

export const listWorktrees = () => invoke<WorktreeInfo[]>("list_worktrees", {});

export const createAgentWorktree = (slug: string, branch: string, baseBranch?: string | null) =>
  invoke<WorktreeInfo>("create_agent_worktree", { slug, branch, baseBranch: baseBranch ?? null });

export const getWorktreeDiff = (worktreePath: string) =>
  invoke<WorktreeChangedFile[]>("get_worktree_diff", { worktreePath });

export const commitAndPushWorktree = (opts: {
  worktreePath: string;
  message: string;
  push: boolean;
  createPr: boolean;
  prTitle?: string | null;
  prBody?: string | null;
}) => invoke<WorktreeSyncResult>("commit_and_push_worktree", { ...opts });

export const predictPromptPaths = (prompt: string, limit = 5) =>
  invoke<PredictedPath[]>("predict_prompt_paths", { prompt, limit });

/** Open GitHub pull requests for the current project repository (via the local `gh` CLI). */
export const listOpenPrs = () => invoke<OpenPullRequest[]>("list_open_prs", {});

export function onIndexProgress(handler: (p: IndexProgress) => void): Promise<UnlistenFn> {
  return listen<IndexProgress>("index:progress", (e) => handler(e.payload));
}

export function onExplainEvent(handler: (e: ExplainEvent) => void): Promise<UnlistenFn> {
  return listen<ExplainEvent>("explain:event", (e) => handler(e.payload));
}

export function onAskEvent(handler: (e: AskEvent) => void): Promise<UnlistenFn> {
  return listen<AskEvent>("ask:event", (e) => handler(e.payload));
}
