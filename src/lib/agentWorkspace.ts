import { useSyncExternalStore } from "react";

export type ChangeStatus = "added" | "modified" | "deleted";
export type SymbolOpType = "add" | "modify" | "delete";
export type AgentRunState = "working" | "ready_for_pr" | "reviewing" | "idle";
export type ReviewRiskLevel = "high" | "medium" | "low";

export interface SymbolOperation {
  op: SymbolOpType;
  kind: "function" | "method" | "class" | "interface";
  /** Exact symbol name, e.g. "computeLayers", "AgentRunner.spawnCli", "subscribeAgentPaths". */
  name: string;
  /** Planned or updated signature shown when enlarged. */
  signature: string;
  /** Exact what & why for this specific function/class. */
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
}

export interface WorkspaceAgentRun {
  id: string;
  /** Short military/tactical unit callsign shown on the overview map (e.g. "UNIT ALPHA"). */
  callsign: string;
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
  callsign: string;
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
  callsigns: string[];
  hasConflict: boolean;
  reviewRisk: ReviewRiskLevel | null;
  isFocused: boolean;
}

interface AgentWorkspaceState {
  panelOpen: boolean;
  mode: WatchOverlayMode;
  /** null = show ALL units across the theatre map simultaneously; string = spotlight one unit while keeping full map visible */
  selectedAgentId: string | null;
  selectedReviewSectionId: string | null;
  /** Sector folder path currently enlarged (e.g. "src/core", "src/lib"), or null for Full Theatre Overview Map */
  enlargedSectorPath: string | null;
  agents: WorkspaceAgentRun[];
  prReview: PrReviewSession;
  filterTreeToWatched: boolean;
}

const INITIAL_AGENTS: WorkspaceAgentRun[] = [
  {
    id: "agent-graph-perf",
    callsign: "ALPHA",
    name: "Claude · Graph Engine",
    cli: "claude",
    model: "claude-sonnet-4-5",
    color: "#d48b96",
    branch: "feat/incremental-graph-layers",
    worktree: ".worktrees/graph-layers",
    state: "working",
    prTitle: "perf(core): incremental layer layout & dirty subgraph diff",
    mission:
      "Avoid full graph recomputation on single-file edits and expose dirty symbol blast-radius calculation.",
    updatedAt: "12s ago",
    paths: [
      {
        path: "src/core/graph.ts",
        status: "modified",
        purpose: "Cache topological layer depths and add incremental dirty-edge invalidation.",
        symbols: ["computeLayers", "GraphIndex.addEdge", "invalidateSubgraph"],
        operations: [
          {
            op: "modify",
            kind: "function",
            name: "computeLayers",
            signature: "computeLayers(edges: Array<[string, string]>, dirtyIds?: Set<string>): Map<string, number>",
            summary: "Accepts optional dirtyIds set to skip recomputing unchanged upstream layers.",
          },
          {
            op: "modify",
            kind: "method",
            name: "GraphIndex.build",
            signature: "GraphIndex.build(): Promise<void>",
            summary: "Populates layer memo cache right after symbol extraction.",
          },
          {
            op: "add",
            kind: "function",
            name: "invalidateSubgraph",
            signature: "export function invalidateSubgraph(index: GraphIndex, changedPath: string): string[]",
            summary: "NEW function: returns only symbol IDs within 2 hops of an edited file.",
          },
        ],
        additions: 48,
        deletions: 14,
      },
      {
        path: "src/core/index.ts",
        status: "modified",
        purpose: "Wire selective cache warm-up after incremental index completes.",
        symbols: ["rebuildIndex", "warmCache"],
        operations: [
          {
            op: "modify",
            kind: "function",
            name: "warmCache",
            signature: "warmCache(index: GraphIndex, root: string): void",
            summary: "Calls invalidateSubgraph instead of flushing the entire project cache.",
          },
        ],
        additions: 22,
        deletions: 6,
      },
      {
        path: "src/features/pr/conflict/coordinator.ts",
        status: "added",
        purpose: "New coordinator module computing cross-agent symbol collisions.",
        symbols: ["DirtySubgraph", "computeDirtySubgraph"],
        operations: [
          {
            op: "add",
            kind: "interface",
            name: "DirtySubgraph",
            signature: "export interface DirtySubgraph { paths: string[]; impactedSymbols: number }",
            summary: "NEW interface: typed blast-radius payload for each agent worktree.",
          },
          {
            op: "add",
            kind: "function",
            name: "computeDirtySubgraph",
            signature: "export async function computeDirtySubgraph(modifiedPaths: string[]): Promise<DirtySubgraph>",
            summary: "NEW function: intersects modified paths across active agents to warn before merge conflicts.",
          },
        ],
        additions: 64,
        deletions: 0,
      },
      {
        path: "tests/graph.test.ts",
        status: "modified",
        purpose: "Verify incremental layer memoization matches full rebuild.",
        symbols: ["runGraphTests", "testIncrementalInvalidation"],
        operations: [
          {
            op: "modify",
            kind: "function",
            name: "runGraphTests",
            signature: "runGraphTests(): Promise<void>",
            summary: "Invokes new incremental invalidation test suite.",
          },
          {
            op: "add",
            kind: "function",
            name: "testIncrementalInvalidation",
            signature: "export async function testIncrementalInvalidation(): Promise<void>",
            summary: "NEW test function: asserts 2-hop dirty subgraph accuracy.",
          },
        ],
        additions: 31,
        deletions: 4,
      },
    ],
  },
  {
    id: "agent-cli-stream",
    callsign: "BRAVO",
    name: "Codex · CLI & IPC Stream",
    cli: "codex",
    model: "gpt-5-codex",
    color: "#78afa7",
    branch: "feat/structured-path-intents",
    worktree: ".worktrees/path-intents",
    state: "ready_for_pr",
    prTitle: "feat(agents): emit pre-edit function intents from local CLIs",
    mission:
      "Have Claude/Codex CLIs declare target files & exact functions (+ADD / ~MOD / -DEL) over IPC before editing.",
    updatedAt: "2m ago",
    paths: [
      {
        path: "src/core/agents/runner.ts",
        status: "modified",
        purpose: "Parse pre-flight symbol operation manifests from CLI JSON stream.",
        symbols: ["AgentRunner.spawnCli", "parseSymbolIntent"],
        operations: [
          {
            op: "modify",
            kind: "method",
            name: "AgentRunner.spawnCli",
            signature: "spawnCli(mode: string, id: string, count: number): Promise<string>",
            summary: "Intercepts NDJSON intent frames and forwards planned function ops to UI.",
          },
          {
            op: "add",
            kind: "function",
            name: "parseSymbolIntent",
            signature: "export function parseSymbolIntent(line: string): SymbolOperation | null",
            summary: "NEW function: validates +ADD / ~MOD / -DEL function declarations from agent stdout.",
          },
        ],
        additions: 57,
        deletions: 11,
      },
      {
        path: "src/core/agents/adapters.ts",
        status: "modified",
        purpose: "Enable structured plan-first flags on Claude Code & Codex CLI adapters.",
        symbols: ["claudeAdapter", "codexAdapter"],
        operations: [
          {
            op: "modify",
            kind: "function",
            name: "claudeAdapter",
            signature: "claudeAdapter(id: string): string",
            summary: "Appends --declare-symbol-ops flag to headless invocation.",
          },
          {
            op: "modify",
            kind: "function",
            name: "codexAdapter",
            signature: "codexAdapter(id: string): string",
            summary: "Enables JSON plan header in read/write worktree sandbox.",
          },
        ],
        additions: 19,
        deletions: 5,
      },
      {
        path: "src/lib/ipc.ts",
        status: "modified",
        purpose: "Add typed IPC subscription channel for live agent symbol operations.",
        symbols: ["callBackend", "subscribeAgentOps"],
        operations: [
          {
            op: "add",
            kind: "function",
            name: "subscribeAgentOps",
            signature: "export function subscribeAgentOps(cb: (op: SymbolOperation) => void): Promise<() => void>",
            summary: "NEW function: subscribes frontend Command Map to real-time agent symbol plans.",
          },
          {
            op: "modify",
            kind: "function",
            name: "callBackend",
            signature: "callBackend(command: string, payload: string): Promise<string>",
            summary: "Adds correlation ID header for multi-agent worktree requests.",
          },
        ],
        additions: 29,
        deletions: 3,
      },
    ],
  },
  {
    id: "agent-ui-inspector",
    callsign: "CHARLIE",
    name: "Claude · UI Command Radar",
    cli: "claude",
    model: "claude-opus-4-5",
    color: "#cfa76c",
    branch: "feat/tactical-map-overlay",
    worktree: ".worktrees/tactical-map",
    state: "working",
    prTitle: "feat(ui): tactical overview map & contested sector alerts",
    mission:
      "Render active agent deployments across the whole-repo map and wire click-to-enlarge function blueprints.",
    updatedAt: "just now",
    paths: [
      {
        path: "src/ui/GraphView.tsx",
        status: "modified",
        purpose: "Add zoom-in sector blueprint and function-level diff badges.",
        symbols: ["GraphView", "focusNode", "renderSectorBlueprint"],
        operations: [
          {
            op: "modify",
            kind: "function",
            name: "GraphView",
            signature: "GraphView(root: HTMLElement, graph: unknown): void",
            summary: "Renders tactical unit callsigns and +ADD / ~MOD badges on graph nodes.",
          },
          {
            op: "add",
            kind: "function",
            name: "renderSectorBlueprint",
            signature: "export function renderSectorBlueprint(sectorPath: string): void",
            summary: "NEW function: enlarges a single module territory to inspect every function inside.",
          },
          {
            op: "delete",
            kind: "function",
            name: "refocusSelection",
            signature: "refocusSelection(state: unknown, id: string): void",
            summary: "REMOVE deprecated helper replaced by direct sector zoom controller.",
          },
        ],
        additions: 41,
        deletions: 18,
      },
      {
        path: "src/ui/Inspector.tsx",
        status: "modified",
        purpose: "Display per-function operation breakdown in right-hand Command Roster.",
        symbols: ["renderInspector"],
        operations: [
          {
            op: "modify",
            kind: "function",
            name: "renderInspector",
            signature: "renderInspector(root: HTMLElement, graph: unknown): void",
            summary: "Mounts unit roster cards and contested-file collision warnings.",
          },
        ],
        additions: 73,
        deletions: 12,
      },
      {
        path: "src/lib/ipc.ts",
        status: "modified",
        purpose: "Bind UI cancel handler to worktree stream (CONTESTED with UNIT BRAVO!).",
        symbols: ["cancelRequest", "callBackend"],
        operations: [
          {
            op: "modify",
            kind: "function",
            name: "cancelRequest",
            signature: "cancelRequest(requestId: string, worktreeId?: string): Promise<void>",
            summary: "Passes worktreeId so cancelling one agent does not kill sibling agents.",
          },
          {
            op: "modify",
            kind: "function",
            name: "callBackend",
            signature: "callBackend(command: string, payload: string): Promise<string>",
            summary: "⚠ OVERLAP WITH BRAVO: also modifies callBackend signature for UI timeout.",
          },
        ],
        additions: 18,
        deletions: 2,
      },
      {
        path: "src/features/pr/review/checklist/pathWatcher.ts",
        status: "added",
        purpose: "Track reviewed functions & risk score on the PR Tactical Map.",
        symbols: ["watchReviewPaths", "scorePathRisk"],
        operations: [
          {
            op: "add",
            kind: "function",
            name: "watchReviewPaths",
            signature: "export async function watchReviewPaths(prNumber: number, paths: string[]): Promise<number>",
            summary: "NEW function: tracks per-sector sign-off status across PR commits.",
          },
          {
            op: "add",
            kind: "function",
            name: "scorePathRisk",
            signature: "export function scorePathRisk(dependents: number): string",
            summary: "NEW function: classifies sectors into HIGH / MEDIUM / LOW blast radius.",
          },
        ],
        additions: 86,
        deletions: 0,
      },
    ],
  },
];

const INITIAL_PR_REVIEW: PrReviewSession = {
  id: "pr-142",
  number: 142,
  title: "feat: parallel worktree agent coordinator & tactical PR map",
  author: "JasonHonKL",
  baseBranch: "main",
  headBranch: "feat/multi-agent-pr-orchestrator",
  summary:
    "Coordinates parallel coding agents across isolated git worktrees and maps every added, modified, or removed function onto the repository's sector architecture.",
  sections: [
    {
      id: "rev-ipc-boundary",
      callsign: "ZONE-1",
      title: "Zone 1 · Core IPC & CLI Runner Boundary",
      rationale: "High blast-radius contract changes shared between Rust backend, CLI runners, and UI.",
      risk: "high",
      reviewerAgent: "Codex Reviewer",
      paths: [
        {
          path: "src/lib/ipc.ts",
          status: "modified",
          purpose: "Multiplexed IPC channel for real-time agent symbol operations.",
          reviewNote: "Verify cancelRequest(requestId, worktreeId) unsubscribes active listeners cleanly.",
          symbols: ["subscribeAgentOps", "callBackend", "cancelRequest"],
          operations: [
            {
              op: "add",
              kind: "function",
              name: "subscribeAgentOps",
              signature: "subscribeAgentOps(cb): Promise<() => void>",
              summary: "Adds live event listener for pre-flight symbol plans.",
            },
            {
              op: "modify",
              kind: "function",
              name: "callBackend",
              signature: "callBackend(command: string, payload: string): Promise<string>",
              summary: "Adds worktree correlation metadata & timeout guard.",
            },
            {
              op: "modify",
              kind: "function",
              name: "cancelRequest",
              signature: "cancelRequest(requestId: string, worktreeId?: string): Promise<void>",
              summary: "Scopes cancellation to a single agent worktree.",
            },
          ],
          additions: 47,
          deletions: 5,
          reviewed: false,
        },
        {
          path: "src/core/agents/runner.ts",
          status: "modified",
          purpose: "Parses symbol intent frames from headless CLI stdout.",
          reviewNote: "Check that malformed CLI stdout lines fall back gracefully without crashing stream.",
          symbols: ["AgentRunner.spawnCli", "parseSymbolIntent"],
          operations: [
            {
              op: "modify",
              kind: "method",
              name: "AgentRunner.spawnCli",
              signature: "spawnCli(mode, id, count): Promise<string>",
              summary: "Streams symbol intent declarations prior to file edits.",
            },
            {
              op: "add",
              kind: "function",
              name: "parseSymbolIntent",
              signature: "parseSymbolIntent(line: string): SymbolOperation | null",
              summary: "Parses +ADD / ~MOD / -DEL function manifest JSON.",
            },
          ],
          additions: 57,
          deletions: 11,
          reviewed: false,
        },
      ],
    },
    {
      id: "rev-graph-impact",
      callsign: "ZONE-2",
      title: "Zone 2 · Graph Engine & Conflict Coordinator",
      rationale: "Touches core topological layer ranking and dirty subgraph detection.",
      risk: "medium",
      reviewerAgent: "Claude Reviewer",
      paths: [
        {
          path: "src/core/graph.ts",
          status: "modified",
          purpose: "Incremental layer memoization + 2-hop dirty symbol query.",
          reviewNote: "Confirm cyclic module imports still terminate cleanly when dirtyIds is passed.",
          symbols: ["computeLayers", "invalidateSubgraph"],
          operations: [
            {
              op: "modify",
              kind: "function",
              name: "computeLayers",
              signature: "computeLayers(edges, dirtyIds?): Map<string, number>",
              summary: "Skips clean upstream layers during incremental updates.",
            },
            {
              op: "add",
              kind: "function",
              name: "invalidateSubgraph",
              signature: "invalidateSubgraph(index, changedPath): string[]",
              summary: "Computes 2-hop impacted symbol IDs for changed path.",
            },
          ],
          additions: 48,
          deletions: 14,
          reviewed: true,
        },
        {
          path: "src/features/pr/conflict/coordinator.ts",
          status: "added",
          purpose: "Detects direct function collisions across parallel agent worktrees.",
          reviewNote: "Clean standalone module under features/pr/conflict.",
          symbols: ["DirtySubgraph", "computeDirtySubgraph"],
          operations: [
            {
              op: "add",
              kind: "function",
              name: "computeDirtySubgraph",
              signature: "computeDirtySubgraph(modifiedPaths): Promise<DirtySubgraph>",
              summary: "Flags contested functions & 1-hop caller overlaps.",
            },
          ],
          additions: 64,
          deletions: 0,
          reviewed: false,
        },
      ],
    },
    {
      id: "rev-ui-surfaces",
      callsign: "ZONE-3",
      title: "Zone 3 · UI Tactical Map & Regression Tests",
      rationale: "Presentation layer & test assertions.",
      risk: "low",
      reviewerAgent: "Claude Reviewer",
      paths: [
        {
          path: "src/ui/GraphView.tsx",
          status: "modified",
          purpose: "Renders sector zoom blueprint & removes legacy refocus helper.",
          reviewNote: "Verify keyboard back-navigation returns from enlarged sector to full map.",
          symbols: ["GraphView", "renderSectorBlueprint", "refocusSelection"],
          operations: [
            {
              op: "modify",
              kind: "function",
              name: "GraphView",
              signature: "GraphView(root, graph): void",
              summary: "Adds unit badges & sector zoom trigger.",
            },
            {
              op: "add",
              kind: "function",
              name: "renderSectorBlueprint",
              signature: "renderSectorBlueprint(sectorPath): void",
              summary: "Renders enlarged function-level blueprint.",
            },
            {
              op: "delete",
              kind: "function",
              name: "refocusSelection",
              signature: "refocusSelection(state, id): void",
              summary: "Deletes unused legacy selection helper.",
            },
          ],
          additions: 41,
          deletions: 18,
          reviewed: true,
        },
        {
          path: "tests/graph.test.ts",
          status: "modified",
          purpose: "Regression tests for incremental subgraph invalidation.",
          reviewNote: "All assertions pass.",
          symbols: ["runGraphTests", "testIncrementalInvalidation"],
          operations: [
            {
              op: "add",
              kind: "function",
              name: "testIncrementalInvalidation",
              signature: "testIncrementalInvalidation(): Promise<void>",
              summary: "Tests 2-hop blast radius calculation.",
            },
          ],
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
  // Default to null = Full Theatre Overview showing ALL active agents on the map!
  selectedAgentId: null,
  selectedReviewSectionId: null,
  enlargedSectorPath: null,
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
    enlargedSectorPath: null,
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

export function setEnlargedSector(sectorPath: string | null): void {
  state = {
    ...state,
    enlargedSectorPath: sectorPath,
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
  path: string;
  fnOp: SymbolOpType;
  fnName: string;
  purpose: string;
}): WorkspaceAgentRun {
  const callsigns = ["DELTA", "ECHO", "FOXTROT", "SIERRA", "VICTOR"];
  const palette = ["#a79dcb", "#8db58c", "#d48b96", "#78afa7", "#cfa76c"];
  const idx = state.agents.length;
  const color = palette[idx % palette.length];
  const callsign = callsigns[Math.max(0, idx - 3) % callsigns.length];
  const id = `agent-${Date.now().toString(36)}`;
  const cleanFn = input.fnName.trim() || "handleTask";
  const created: WorkspaceAgentRun = {
    id,
    callsign,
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
    paths: [
      {
        path: input.path,
        status: input.fnOp === "add" ? "modified" : "modified",
        purpose: input.purpose,
        symbols: [cleanFn],
        operations: [
          {
            op: input.fnOp,
            kind: "function",
            name: cleanFn,
            signature: `${cleanFn}(): Promise<void>`,
            summary: input.purpose,
          },
        ],
        additions: 24,
        deletions: input.fnOp === "add" ? 0 : 5,
      },
    ],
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

/** Maps any file path to its 2-level tactical sector path (matching buildMap(2) modules). */
export function sectorForFilePath(filePath: string): string {
  const norm = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const idx = norm.lastIndexOf("/");
  if (idx <= 0) return ".";
  const dir = norm.slice(0, idx);
  const parts = dir.split("/").slice(0, 2);
  return parts.join("/") || ".";
}

/**
 * Builds a fast lookup of file AND ancestor directory badges so the File Tree,
 * Tactical Map, and Inspector can highlight paths being modified or reviewed.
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
    const selected = ws.selectedAgentId
      ? ws.agents.find((a) => a.id === ws.selectedAgentId) ?? null
      : null;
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
          callsigns: [],
          hasConflict: conflicts.has(mod.path),
          reviewRisk: null,
          isFocused: focusedPaths.has(mod.path),
        };
        if (!existing.agentColors.includes(agent.color)) existing.agentColors.push(agent.color);
        if (!existing.agentNames.includes(agent.name)) existing.agentNames.push(agent.name);
        if (!existing.callsigns.includes(agent.callsign)) existing.callsigns.push(agent.callsign);
        existing.isFocused = focusedPaths.has(mod.path);
        exactFiles.set(mod.path, existing);
      }
    }
  } else {
    const selectedSec = ws.selectedReviewSectionId
      ? ws.prReview.sections.find((s) => s.id === ws.selectedReviewSectionId) ?? null
      : null;
    if (selectedSec) {
      for (const p of selectedSec.paths) focusedPaths.add(p.path);
    } else {
      for (const s of ws.prReview.sections) for (const p of s.paths) focusedPaths.add(p.path);
    }

    const riskRank: Record<ReviewRiskLevel, number> = { high: 3, medium: 2, low: 1 };
    for (const sec of ws.prReview.sections) {
      const color =
        sec.risk === "high" ? "#d98888" : sec.risk === "medium" ? "#cfa76c" : "#8db58c";
      for (const mod of sec.paths) {
        const existing = exactFiles.get(mod.path);
        const nextRisk =
          !existing?.reviewRisk || riskRank[sec.risk] > riskRank[existing.reviewRisk]
            ? sec.risk
            : existing.reviewRisk;
        exactFiles.set(mod.path, {
          agentColors: [color],
          agentNames: [sec.title],
          callsigns: [sec.callsign],
          hasConflict: false,
          reviewRisk: nextRisk,
          isFocused: focusedPaths.has(mod.path),
        });
      }
    }
  }

  const folderRollups = new Map<string, PathBadgeInfo>();
  const riskRank: Record<ReviewRiskLevel, number> = { high: 3, medium: 2, low: 1 };

  for (const [filePath, info] of exactFiles.entries()) {
    const parts = filePath.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      const cur = folderRollups.get(dir) ?? {
        agentColors: [],
        agentNames: [],
        callsigns: [],
        hasConflict: false,
        reviewRisk: null,
        isFocused: false,
      };
      for (const c of info.agentColors) if (!cur.agentColors.includes(c)) cur.agentColors.push(c);
      for (const n of info.agentNames) if (!cur.agentNames.includes(n)) cur.agentNames.push(n);
      for (const cs of info.callsigns) if (!cur.callsigns.includes(cs)) cur.callsigns.push(cs);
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
