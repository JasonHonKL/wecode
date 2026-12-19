// Shared UI-facing data model for the multi-agent workspace (types only; no runtime imports).

import type { OpenPullRequest } from "../types/wire";

export type ChangeStatus = "added" | "modified" | "deleted";
export type SymbolOpType = "add" | "modify" | "delete";
export type AgentRunState = "working" | "ready_for_pr" | "pushed" | "pr_open";
export type ReviewRiskLevel = "high" | "medium" | "low";

export interface SymbolOperation {
  op: SymbolOpType;
  kind: "function" | "method" | "class" | "interface";
  name: string;
  signature: string;
  summary: string;
}

export interface PathModification {
  path: string;
  status: ChangeStatus;
  purpose: string;
  symbols: string[];
  operations: SymbolOperation[];
  additions: number;
  deletions: number;
  /** Optional sub-agent label if this file is delegated to a sub-agent */
  subAgentName?: string;
}

export interface SubAgentRun {
  id: string;
  name: string;
  prompt: string;
  state: "working" | "done";
  paths: string[];
}

export interface WorkspaceAgentRun {
  id: string;
  /** Friendly short tag shown on map & tree, e.g. "Agent 1" */
  shortLabel: string;
  name: string;
  cli: "claude" | "codex" | "opencode";
  model: string;
  color: string;
  /** Exact user prompt given to spawn this agent */
  prompt: string;
  branch: string;
  worktree: string;
  state: AgentRunState;
  prTitle: string;
  lastCommitHash?: string | null;
  prUrl?: string | null;
  syncMessage?: string | null;
  updatedAt: string;
  subAgents: SubAgentRun[];
  paths: PathModification[];
}

export interface PrReviewSection {
  id: string;
  shortLabel: string;
  title: string;
  rationale: string;
  risk: ReviewRiskLevel;
  reviewerAgent: string;
  paths: Array<
    PathModification & {
      reviewNote: string;
      reviewed?: boolean;
    }
  >;
}

export interface PrReviewSession {
  id: string;
  number: number;
  title: string;
  author: string;
  baseBranch: string;
  headBranch: string;
  summary: string;
  sections: PrReviewSection[];
}

export type WatchOverlayMode = "agents" | "review";

export interface PathBadgeInfo {
  agentColors: string[];
  agentNames: string[];
  shortLabels: string[];
  hasConflict: boolean;
  reviewRisk: ReviewRiskLevel | null;
  isFocused: boolean;
}

export interface AgentWorkspaceState {
  panelOpen: boolean;
  mode: WatchOverlayMode;
  /** null = show all agents on the Project Map; string = spotlight one agent */
  selectedAgentId: string | null;
  selectedReviewSectionId: string | null;
  /** Folder path currently zoomed in (e.g. "src/core"), or null for full Project Map */
  enlargedSectorPath: string | null;
  agents: WorkspaceAgentRun[];
  prReview: PrReviewSession;
  filterTreeToWatched: boolean;
  /** Live open GitHub pull requests for the current project. */
  openPrs: OpenPullRequest[];
  openPrsLoading: boolean;
  openPrsError: string | null;
}
