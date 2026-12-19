import { useSyncExternalStore } from "react";

export type ChangeStatus = "added" | "modified" | "deleted";
export type AgentRunState = "working" | "ready_for_pr" | "reviewing" | "idle";
export type ReviewRiskLevel = "high" | "medium" | "low";

export interface PathModification {
  path: string;
  status: ChangeStatus;
  purpose: string;
  symbols: string[];
  additions: number;
  deletions: number;
  snippet?: string;
}

export interface WorkspaceAgentRun {
  id: string;
  name: string;
  cli: "claude" | "codex" | "opencode";
  model: string;
  color: string;
  branch: string;
  worktree: string;
  state: AgentRunState;
  prTitle: string;
  mission: string;
  updatedAt: string;
  paths: PathModification[];
}

export interface PrReviewSection {
  id: string;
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
  hasConflict: boolean;
  reviewRisk: ReviewRiskLevel | null;
  isFocused: boolean;
}

interface AgentWorkspaceState {
  panelOpen: boolean;
  mode: WatchOverlayMode;
  selectedAgentId: string | null;
  selectedReviewSectionId: string | null;
  agents: WorkspaceAgentRun[];
  prReview: PrReviewSession;
  filterTreeToWatched: boolean;
}

const INITIAL_AGENTS: WorkspaceAgentRun[] = [
  {
    id: "agent-graph-perf",
    name: "Claude · Graph & Indexer",
    cli: "claude",
    model: "claude-sonnet-4-5",
    color: "#d48b96",
    branch: "feat/incremental-graph-layers",
    worktree: ".worktrees/graph-layers",
    state: "working",
    prTitle: "perf(core): incremental layer layout & warm cache invalidation",
    mission:
      "Optimize graph layer recomputation when single files change and wire warmCache invalidation into the index pipeline.",
    updatedAt: "12s ago",
    paths: [
      {
        path: "src/core/graph.ts",
        status: "modified",
        purpose: "Memoize topological layer depth in computeLayers and avoid full BFS reset on leaf edits.",
        symbols: ["GraphIndex", "computeLayers", "shortestPath"],
        additions: 48,
        deletions: 14,
        snippet: "+ const cachedDepth = this.layerMemo.get(edgeKey);\n+ if (cachedDepth !== undefined) return cachedDepth;",
      },
      {
        path: "src/core/index.ts",
        status: "modified",
        purpose: "Trigger warmCache selectively after rebuildIndex finishes incremental pass.",
        symbols: ["rebuildIndex", "warmCache"],
        additions: 22,
        deletions: 6,
      },
      {
        path: "src/features/pr/ conflict/coordinator.ts".replace(" ", ""),
        status: "added",
        purpose: "Emit dirty symbol IDs from graph diff so active PR agents know upstream impact.",
        symbols: ["computeDirtySubgraph"],
        additions: 64,
        deletions: 0,
      },
      {
        path: "tests/graph.test.ts",
        status: "modified",
        purpose: "Add regression assertions for 2-hop incremental layer updates.",
        symbols: ["runGraphTests"],
        additions: 31,
        deletions: 4,
      },
    ],
  },
  {
    id: "agent-cli-stream",
    name: "Codex · Agent Stream & IPC",
    cli: "codex",
    model: "gpt-5-codex",
    color: "#78afa7",
    branch: "feat/structured-path-intents",
    worktree: ".worktrees/path-intents",
    state: "ready_for_pr",
    prTitle: "feat(agents): stream live path-intent declarations over IPC",
    mission:
      "Extend local CLI runners so each coding agent declares target file paths and modification purpose before writing.",
    updatedAt: "2m ago",
    paths: [
      {
        path: "src/core/agents/runner.ts",
        status: "modified",
        purpose: "Parse structured path-intent events from headless CLI stdout stream.",
        symbols: ["AgentRunner", "runExplain", "spawnCli"],
        additions: 57,
        deletions: 11,
      },
      {
        path: "src/core/agents/adapters.ts",
        status: "modified",
        purpose: "Pass --emit-path-intent flags to Claude Code and Codex adapters.",
        symbols: ["claudeAdapter", "codexAdapter"],
        additions: 19,
        deletions: 5,
      },
      {
        path: "src/lib/ipc.ts",
        status: "modified",
        purpose: "Expose subscribeAgentPaths IPC channel for the right-side watcher panel.",
        symbols: ["callBackend", "invokeExplain"],
        additions: 29,
        deletions: 3,
      },
    ],
  },
  {
    id: "agent-ui-inspector",
    name: "Claude · UI Path Overlay",
    cli: "claude",
    model: "claude-opus-4-5",
    color: "#cfa76c",
    branch: "feat/inspector-pr-drawer",
    worktree: ".worktrees/inspector-pr",
    state: "working",
    prTitle: "feat(ui): highlight active agent paths in GraphView and Inspector",
    mission:
      "Render live agent badges on graph nodes, compact nested folders, and warn when two agents touch overlapping paths.",
    updatedAt: "just now",
    paths: [
      {
        path: "src/ui/GraphView.tsx",
        status: "modified",
        purpose: "Tint focused neighborhood nodes when an active agent is modifying their file.",
        symbols: ["GraphView", "focusNode"],
        additions: 41,
        deletions: 8,
      },
      {
        path: "src/ui/Inspector.tsx",
        status: "modified",
        purpose: "Add right-hand multi-agent path intent list and click-to-jump navigation.",
        symbols: ["renderInspector", "BriefPanel"],
        additions: 73,
        deletions: 12,
      },
      {
        path: "src/lib/ipc.ts",
        status: "modified",
        purpose: "Consume agent path stream in UI state store (overlaps with Codex · Agent Stream!).",
        symbols: ["callBackend", "cancelRequest"],
        additions: 18,
        deletions: 2,
      },
      {
        path: "src/features/pr/review/checklist/pathWatcher.ts",
        status: "added",
        purpose: "Track reviewed paths and risk levels during guided PR review.",
        symbols: ["watchReviewPaths", "scorePathRisk"],
        additions: 86,
        deletions: 0,
      },
    ],
  },
];

const INITIAL_PR_REVIEW: PrReviewSession = {
  id: "pr-142",
  number: 142,
  title: "feat: parallel worktree agent coordinator & graph-backed PR path watcher",
  author: "JasonHonKL",
  baseBranch: "main",
  headBranch: "feat/multi-agent-pr-orchestrator",
  summary:
    "Coordinates multiple local coding agents working on parallel git worktrees and groups PR changes by architectural execution path instead of flat alphabetical diffs.",
  sections: [
    {
      id: "rev-ipc-boundary",
      title: "1. Core IPC & Agent CLI Boundary",
      rationale: "High blast-radius contract changes shared between Rust backend, CLI runners, and UI.",
      risk: "high",
      reviewerAgent: "Codex Reviewer",
      paths: [
        {
          path: "src/lib/ipc.ts",
          status: "modified",
          purpose: "Adds multiplexed event payloads for live path modification telemetry.",
          reviewNote: "Verify request cancellation cleans up active listeners to prevent leaked subscriptions.",
          symbols: ["callBackend", "cancelRequest"],
          additions: 47,
          deletions: 5,
          reviewed: false,
        },
        {
          path: "src/core/agents/runner.ts",
          status: "modified",
          purpose: "Spawns isolated read/write worktree sessions per agent task.",
          reviewNote: "Check that worktree path sanitization blocks escaping outside repo root.",
          symbols: ["AgentRunner", "spawnCli"],
          additions: 57,
          deletions: 11,
          reviewed: false,
        },
      ],
    },
    {
      id: "rev-graph-impact",
      title: "2. Graph Re-layout & Dirty Path Propagation",
      rationale: "Touches core shortest-path and layer ranking used by GraphView and FlowView.",
      risk: "medium",
      reviewerAgent: "Claude Reviewer",
      paths: [
        {
          path: "src/core/graph.ts",
          status: "modified",
          purpose: "Computes downstream symbol blast radius for every agent-modified file path.",
          reviewNote: "Confirm cyclic import graphs still terminate cleanly in computeLayers.",
          symbols: ["GraphIndex", "computeLayers", "shortestPath"],
          additions: 48,
          deletions: 14,
          reviewed: true,
        },
        {
          path: "src/features/pr/conflict/coordinator.ts",
          status: "added",
          purpose: "Detects direct path collisions and 1-hop caller/callee semantic conflicts across agents.",
          reviewNote: "New deeply nested module — clean separation from graph storage.",
          symbols: ["computeDirtySubgraph"],
          additions: 64,
          deletions: 0,
          reviewed: false,
        },
      ],
    },
    {
      id: "rev-ui-surfaces",
      title: "3. UI Views, Nested Tree & Tests",
      rationale: "Leaf presentation updates and regression coverage.",
      risk: "low",
      reviewerAgent: "Claude Reviewer",
      paths: [
        {
          path: "src/ui/Inspector.tsx",
          status: "modified",
          purpose: "Renders watched paths and PR review progress in the right-side panel.",
          reviewNote: "Check keyboard navigation and empty selection fallback.",
          symbols: ["renderInspector", "BriefPanel"],
          additions: 73,
          deletions: 12,
          reviewed: true,
        },
        {
          path: "src/features/pr/review/checklist/pathWatcher.ts",
          status: "added",
          purpose: "Persists per-path review sign-off keyed by content hash.",
          reviewNote: "Auto-invalidates review checkmark if an agent pushes another commit to that path.",
          symbols: ["watchReviewPaths", "scorePathRisk"],
          additions: 86,
          deletions: 0,
          reviewed: false,
        },
        {
          path: "tests/graph.test.ts",
          status: "modified",
          purpose: "Covers multi-agent path overlap detection.",
          reviewNote: "Tests pass locally.",
          symbols: ["runGraphTests"],
          additions: 31,
          deletions: 4,
          reviewed: true,
        },
      ],
    },
  ],
};

let state: AgentWorkspaceState = {
  panelOpen: true,
  mode: "agents",
  selectedAgentId: INITIAL_AGENTS[0].id,
  selectedReviewSectionId: INITIAL_PR_REVIEW.sections[0].id,
  agents: INITIAL_AGENTS,
  prReview: INITIAL_PR_REVIEW,
  filterTreeToWatched: false,
};

const listeners = new Set<() => void>();

function emitChange() {
  for (const l of [...listeners]) l();
}

export function getAgentWorkspaceSnapshot(): AgentWorkspaceState {
  return state;
}

export function subscribeAgentWorkspace(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useAgentWorkspace(): AgentWorkspaceState {
  return useSyncExternalStore(subscribeAgentWorkspace, getAgentWorkspaceSnapshot, getAgentWorkspaceSnapshot);
}

export function toggleWatchPanel(force?: boolean): void {
  state = {
    ...state,
    panelOpen: typeof force === "boolean" ? force : !state.panelOpen,
  };
  emitChange();
}

export function setWatchMode(mode: WatchOverlayMode): void {
  state = {
    ...state,
    panelOpen: true,
    mode,
  };
  emitChange();
}

export function selectWatchedAgent(agentId: string | null): void {
  state = {
    ...state,
    selectedAgentId: agentId,
  };
  emitChange();
}

export function selectReviewSection(sectionId: string | null): void {
  state = {
    ...state,
    selectedReviewSectionId: sectionId,
  };
  emitChange();
}

export function setFilterTreeToWatched(enabled: boolean): void {
  state = {
    ...state,
    filterTreeToWatched: enabled,
  };
  emitChange();
}

export function toggleReviewPathChecked(sectionId: string, path: string): void {
  state = {
    ...state,
    prReview: {
      ...state.prReview,
      sections: state.prReview.sections.map((sec) => {
        if (sec.id !== sectionId) return sec;
        return {
          ...sec,
          paths: sec.paths.map((p) => (p.path === path ? { ...p, reviewed: !p.reviewed } : p)),
        };
      }),
    },
  };
  emitChange();
}

export function spawnDemoAgentTask(input: {
  name: string;
  cli: "claude" | "codex" | "opencode";
  branch: string;
  prTitle: string;
  mission: string;
  paths: Array<{ path: string; purpose: string; status?: ChangeStatus }>;
}): WorkspaceAgentRun {
  const palette = ["#a79dcb", "#8db58c", "#d48b96", "#78afa7", "#cfa76c"];
  const color = palette[state.agents.length % palette.length];
  const id = `agent-${Date.now().toString(36)}`;
  const created: WorkspaceAgentRun = {
    id,
    name: input.name,
    cli: input.cli,
    model: input.cli === "codex" ? "gpt-5-codex" : "claude-sonnet-4-5",
    color,
    branch: input.branch,
    worktree: `.worktrees/${input.branch.replace(/^feat\//, "")}`,
    state: "working",
    prTitle: input.prTitle,
    mission: input.mission,
    updatedAt: "just now",
    paths: input.paths.map((p) => ({
      path: p.path,
      status: p.status ?? "modified",
      purpose: p.purpose,
      symbols: [],
      additions: 15,
      deletions: 3,
    })),
  };
  state = {
    ...state,
    panelOpen: true,
    mode: "agents",
    selectedAgentId: id,
    agents: [created, ...state.agents],
  };
  emitChange();
  return created;
}

/** Computes overlapping file paths modified by 2+ active agents simultaneously. */
export function computePathConflicts(agents: WorkspaceAgentRun[]): Map<string, WorkspaceAgentRun[]> {
  const byPath = new Map<string, WorkspaceAgentRun[]>();
  for (const agent of agents) {
    for (const mod of agent.paths) {
      const list = byPath.get(mod.path) ?? [];
      list.push(agent);
      byPath.set(mod.path, list);
    }
  }
  const conflicts = new Map<string, WorkspaceAgentRun[]>();
  for (const [p, list] of byPath.entries()) {
    if (list.length > 1) conflicts.set(p, list);
  }
  return conflicts;
}

/**
 * Builds a fast lookup of file AND ancestor directory badges so the File Tree,
 * GraphView, and Inspector can highlight paths being modified or reviewed.
 */
export function computeWatchedPathIndex(ws: AgentWorkspaceState): {
  exactFiles: Map<string, PathBadgeInfo>;
  folderRollups: Map<string, PathBadgeInfo>;
  focusedPaths: Set<string>;
} {
  const exactFiles = new Map<string, PathBadgeInfo>();
  const conflicts = computePathConflicts(ws.agents);
  const focusedPaths = new Set<string>();

  if (ws.mode === "agents") {
    const selected = ws.agents.find((a) => a.id === ws.selectedAgentId) ?? null;
    if (selected) {
      for (const p of selected.paths) focusedPaths.add(p.path);
    } else {
      for (const a of ws.agents) for (const p of a.paths) focusedPaths.add(p.path);
    }

    for (const agent of ws.agents) {
      for (const mod of agent.paths) {
        const existing = exactFiles.get(mod.path) ?? {
          agentColors: [],
          agentNames: [],
          hasConflict: conflicts.has(mod.path),
          reviewRisk: null,
          isFocused: focusedPaths.has(mod.path),
        };
        if (!existing.agentColors.includes(agent.color)) {
          existing.agentColors.push(agent.color);
        }
        if (!existing.agentNames.includes(agent.name)) {
          existing.agentNames.push(agent.name);
        }
        existing.isFocused = focusedPaths.has(mod.path);
        exactFiles.set(mod.path, existing);
      }
    }
  } else {
    const selectedSec =
      ws.prReview.sections.find((s) => s.id === ws.selectedReviewSectionId) ?? null;
    if (selectedSec) {
      for (const p of selectedSec.paths) focusedPaths.add(p.path);
    } else {
      for (const s of ws.prReview.sections) for (const p of s.paths) focusedPaths.add(p.path);
    }

    const riskRank: Record<ReviewRiskLevel, number> = { high: 3, medium: 2, low: 1 };
    for (const sec of ws.prReview.sections) {
      for (const mod of sec.paths) {
        const existing = exactFiles.get(mod.path);
        const nextRisk =
          !existing?.reviewRisk || riskRank[sec.risk] > riskRank[existing.reviewRisk]
            ? sec.risk
            : existing.reviewRisk;
        exactFiles.set(mod.path, {
          agentColors: sec.risk === "high" ? ["#d98888"] : sec.risk === "medium" ? ["#cfa76c"] : ["#8db58c"],
          agentNames: [sec.title],
          hasConflict: false,
          reviewRisk: nextRisk,
          isFocused: focusedPaths.has(mod.path),
        });
      }
    }
  }

  // Roll up file badges to ancestor folders so collapsed/nested folders also show activity!
  const folderRollups = new Map<string, PathBadgeInfo>();
  const riskRank: Record<ReviewRiskLevel, number> = { high: 3, medium: 2, low: 1 };

  for (const [filePath, info] of exactFiles.entries()) {
    const parts = filePath.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      const cur = folderRollups.get(dir) ?? {
        agentColors: [],
        agentNames: [],
        hasConflict: false,
        reviewRisk: null,
        isFocused: false,
      };
      for (const c of info.agentColors) {
        if (!cur.agentColors.includes(c)) cur.agentColors.push(c);
      }
      for (const n of info.agentNames) {
        if (!cur.agentNames.includes(n)) cur.agentNames.push(n);
      }
      if (info.hasConflict) cur.hasConflict = true;
      if (info.isFocused) cur.isFocused = true;
      if (
        info.reviewRisk &&
        (!cur.reviewRisk || riskRank[info.reviewRisk] > riskRank[cur.reviewRisk])
      ) {
        cur.reviewRisk = info.reviewRisk;
      }
      folderRollups.set(dir, cur);
    }
  }

  return { exactFiles, folderRollups, focusedPaths };
}
