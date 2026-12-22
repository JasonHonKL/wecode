import { useSyncExternalStore } from "react";
import { commitAndPushWorktree, createAgentWorktree, loadPullRequest } from "./ipc";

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
  url?: string | null;
  source?: "demo" | "github" | "git";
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

interface AgentWorkspaceState {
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
}

const INITIAL_AGENTS: WorkspaceAgentRun[] = [
  {
    id: "agent-1",
    shortLabel: "Agent 1",
    name: "Graph Cache",
    cli: "claude",
    model: "claude-sonnet-4-5",
    color: "#d48b96",
    prompt:
      "Speed up graph layer calculation when a single file changes so we don't recompute the whole repo, and spin up a sub-agent to add regression tests.",
    branch: "agent/graph-cache",
    worktree: ".worktrees/graph-cache",
    state: "working",
    prTitle: "perf(core): incremental graph layer cache & dirty subgraph diff",
    updatedAt: "12s ago",
    subAgents: [
      {
        id: "sub-1a",
        name: "Test Writer",
        prompt: "Add 2-hop incremental layer invalidation tests in tests/graph.test.ts",
        state: "done",
        paths: ["tests/graph.test.ts"],
      },
    ],
    paths: [
      {
        path: "src/core/graph.ts",
        status: "modified",
        purpose: "Skip unchanged layers during incremental updates.",
        symbols: ["computeLayers", "GraphIndex.build", "invalidateSubgraph"],
        operations: [
          {
            op: "modify",
            kind: "function",
            name: "computeLayers",
            signature: "computeLayers(edges, dirtyIds?): Map<string, number>",
            summary: "Skips clean upstream layers when dirtyIds is provided.",
          },
          {
            op: "add",
            kind: "function",
            name: "invalidateSubgraph",
            signature: "invalidateSubgraph(index: GraphIndex, changedPath: string): string[]",
            summary: "Finds symbols within 2 hops of an edited file.",
          },
        ],
        additions: 48,
        deletions: 14,
      },
      {
        path: "src/core/index.ts",
        status: "modified",
        purpose: "Refresh only affected symbols after rebuild.",
        symbols: ["warmCache"],
        operations: [
          {
            op: "modify",
            kind: "function",
            name: "warmCache",
            signature: "warmCache(index: GraphIndex, root: string): void",
            summary: "Calls invalidateSubgraph instead of clearing the whole cache.",
          },
        ],
        additions: 22,
        deletions: 6,
      },
      {
        path: "tests/graph.test.ts",
        status: "modified",
        purpose: "Regression test for incremental layer updates.",
        subAgentName: "Sub-agent · Test Writer",
        symbols: ["runGraphTests", "testIncrementalInvalidation"],
        operations: [
          {
            op: "add",
            kind: "function",
            name: "testIncrementalInvalidation",
            signature: "testIncrementalInvalidation(): Promise<void>",
            summary: "Verifies 2-hop dirty subgraph matches full rebuild.",
          },
        ],
        additions: 31,
        deletions: 4,
      },
    ],
  },
  {
    id: "agent-2",
    shortLabel: "Agent 2",
    name: "CLI Stream",
    cli: "codex",
    model: "gpt-5-codex",
    color: "#78afa7",
    prompt:
      "Have local Claude & Codex CLIs announce which files and functions they plan to edit over IPC before writing.",
    branch: "agent/cli-stream",
    worktree: ".worktrees/cli-stream",
    state: "ready_for_pr",
    prTitle: "feat(agents): stream planned file & function edits over IPC",
    updatedAt: "2m ago",
    subAgents: [],
    paths: [
      {
        path: "src/core/agents/runner.ts",
        status: "modified",
        purpose: "Parse planned function edits from agent CLI output.",
        symbols: ["AgentRunner.spawnCli", "parseSymbolIntent"],
        operations: [
          {
            op: "modify",
            kind: "method",
            name: "AgentRunner.spawnCli",
            signature: "spawnCli(mode, id, count): Promise<string>",
            summary: "Forwards planned function edits to the UI.",
          },
          {
            op: "add",
            kind: "function",
            name: "parseSymbolIntent",
            signature: "parseSymbolIntent(line: string): SymbolOperation | null",
            summary: "Parses +Add / ~Edit / -Delete function plans from stdout.",
          },
        ],
        additions: 57,
        deletions: 11,
      },
      {
        path: "src/core/agents/adapters.ts",
        status: "modified",
        purpose: "Pass plan-output flags to Claude and Codex CLIs.",
        symbols: ["claudeAdapter", "codexAdapter"],
        operations: [
          {
            op: "modify",
            kind: "function",
            name: "claudeAdapter",
            signature: "claudeAdapter(id: string): string",
            summary: "Adds structured plan output flag.",
          },
        ],
        additions: 19,
        deletions: 5,
      },
      {
        path: "src/lib/ipc.ts",
        status: "modified",
        purpose: "Add IPC listener for live agent file plans.",
        symbols: ["subscribeAgentOps", "callBackend"],
        operations: [
          {
            op: "add",
            kind: "function",
            name: "subscribeAgentOps",
            signature: "subscribeAgentOps(cb): Promise<() => void>",
            summary: "Subscribes the Project Map to live agent plans.",
          },
          {
            op: "modify",
            kind: "function",
            name: "callBackend",
            signature: "callBackend(command: string, payload: string): Promise<string>",
            summary: "Attaches worktree ID to IPC calls.",
          },
        ],
        additions: 29,
        deletions: 3,
      },
    ],
  },
  {
    id: "agent-3",
    shortLabel: "Agent 3",
    name: "UI Map Overlay",
    cli: "claude",
    model: "claude-opus-4-5",
    color: "#cfa76c",
    prompt:
      "Highlight each agent's active files on the Project Map, remove the old refocusSelection helper, and warn when two agents edit the same file.",
    branch: "agent/ui-overlay",
    worktree: ".worktrees/ui-overlay",
    state: "working",
    prTitle: "feat(ui): live agent badges on Project Map & conflict warning",
    updatedAt: "just now",
    subAgents: [
      {
        id: "sub-3a",
        name: "PR Checklist",
        prompt: "Build path review sign-off helper under features/pr/review",
        state: "working",
        paths: ["src/features/pr/review/checklist/pathWatcher.ts"],
      },
    ],
    paths: [
      {
        path: "src/ui/GraphView.tsx",
        status: "modified",
        purpose: "Add folder zoom-in view and clean up old selection helper.",
        symbols: ["GraphView", "renderSectorBlueprint", "refocusSelection"],
        operations: [
          {
            op: "modify",
            kind: "function",
            name: "GraphView",
            signature: "GraphView(root, graph): void",
            summary: "Shows agent tags on modified nodes.",
          },
          {
            op: "add",
            kind: "function",
            name: "renderSectorBlueprint",
            signature: "renderSectorBlueprint(folderPath: string): void",
            summary: "Zooms into a folder to show added/edited functions.",
          },
          {
            op: "delete",
            kind: "function",
            name: "refocusSelection",
            signature: "refocusSelection(state, id): void",
            summary: "Removes unused legacy selection helper.",
          },
        ],
        additions: 41,
        deletions: 18,
      },
      {
        path: "src/lib/ipc.ts",
        status: "modified",
        purpose: "Cancel requests per worktree (overlaps with Agent 2!).",
        symbols: ["cancelRequest", "callBackend"],
        operations: [
          {
            op: "modify",
            kind: "function",
            name: "cancelRequest",
            signature: "cancelRequest(requestId: string, worktree?: string): Promise<void>",
            summary: "Cancels one agent without stopping other worktrees.",
          },
          {
            op: "modify",
            kind: "function",
            name: "callBackend",
            signature: "callBackend(command: string, payload: string): Promise<string>",
            summary: "Conflict with Agent 2: also edits callBackend() signature.",
          },
        ],
        additions: 18,
        deletions: 2,
      },
      {
        path: "src/features/pr/review/checklist/pathWatcher.ts",
        status: "added",
        purpose: "Save PR review checkmarks per file.",
        subAgentName: "Sub-agent · PR Checklist",
        symbols: ["watchReviewPaths", "scorePathRisk"],
        operations: [
          {
            op: "add",
            kind: "function",
            name: "watchReviewPaths",
            signature: "watchReviewPaths(prNumber, paths): Promise<number>",
            summary: "Tracks reviewed files for a PR.",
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
  title: "Multi-agent worktree coordinator & PR path review",
  author: "JasonHonKL",
  baseBranch: "main",
  headBranch: "feat/multi-agent-worktrees",
  summary:
    "Groups PR changes by architecture impact so you review critical shared files first.",
  sections: [
    {
      id: "rev-ipc",
      shortLabel: "Step 1",
      title: "1. Shared IPC & Agent Runner",
      rationale: "Core bridge between Rust git worktrees and UI — review first.",
      risk: "high",
      reviewerAgent: "Codex",
      paths: [
        {
          path: "src/lib/ipc.ts",
          status: "modified",
          purpose: "Adds worktree & live agent plan IPC calls.",
          reviewNote: "Check that cancelRequest only stops the targeted worktree.",
          symbols: ["subscribeAgentOps", "callBackend", "cancelRequest"],
          operations: [
            {
              op: "add",
              kind: "function",
              name: "subscribeAgentOps",
              signature: "subscribeAgentOps(cb): Promise<() => void>",
              summary: "Subscribes UI to live agent edits.",
            },
            {
              op: "modify",
              kind: "function",
              name: "callBackend",
              signature: "callBackend(command, payload): Promise<string>",
              summary: "Adds worktree header.",
            },
          ],
          additions: 47,
          deletions: 5,
          reviewed: false,
        },
        {
          path: "src/core/agents/runner.ts",
          status: "modified",
          purpose: "Runs each agent inside its own .worktrees/ directory.",
          reviewNote: "Verify worktree path cannot escape project root.",
          symbols: ["AgentRunner.spawnCli", "parseSymbolIntent"],
          operations: [
            {
              op: "modify",
              kind: "method",
              name: "AgentRunner.spawnCli",
              signature: "spawnCli(mode, id, count): Promise<string>",
              summary: "Streams planned function ops before editing.",
            },
          ],
          additions: 57,
          deletions: 11,
          reviewed: false,
        },
      ],
    },
    {
      id: "rev-graph",
      shortLabel: "Step 2",
      title: "2. Incremental Graph Cache",
      rationale: "Speeds up layout refresh when files change.",
      risk: "medium",
      reviewerAgent: "Claude",
      paths: [
        {
          path: "src/core/graph.ts",
          status: "modified",
          purpose: "Caches unchanged upstream layers.",
          reviewNote: "Verify cyclic imports still terminate cleanly.",
          symbols: ["computeLayers", "invalidateSubgraph"],
          operations: [
            {
              op: "modify",
              kind: "function",
              name: "computeLayers",
              signature: "computeLayers(edges, dirtyIds?): Map<string, number>",
              summary: "Skips clean layers.",
            },
            {
              op: "add",
              kind: "function",
              name: "invalidateSubgraph",
              signature: "invalidateSubgraph(index, changedPath): string[]",
              summary: "Returns 2-hop impacted symbols.",
            },
          ],
          additions: 48,
          deletions: 14,
          reviewed: true,
        },
      ],
    },
    {
      id: "rev-ui",
      shortLabel: "Step 3",
      title: "3. UI Map & Tests",
      rationale: "Visual components and regression coverage.",
      risk: "low",
      reviewerAgent: "Claude",
      paths: [
        {
          path: "src/ui/GraphView.tsx",
          status: "modified",
          purpose: "Folder zoom-in view & agent badges.",
          reviewNote: "Check back button returns to full Project Map.",
          symbols: ["GraphView", "renderSectorBlueprint", "refocusSelection"],
          operations: [
            {
              op: "add",
              kind: "function",
              name: "renderSectorBlueprint",
              signature: "renderSectorBlueprint(folderPath): void",
              summary: "Renders zoomed-in function view.",
            },
            {
              op: "delete",
              kind: "function",
              name: "refocusSelection",
              signature: "refocusSelection(state, id): void",
              summary: "Deletes unused legacy helper.",
            },
          ],
          additions: 41,
          deletions: 18,
          reviewed: true,
        },
        {
          path: "tests/graph.test.ts",
          status: "modified",
          purpose: "Tests 2-hop incremental cache.",
          reviewNote: "All tests pass.",
          symbols: ["testIncrementalInvalidation"],
          operations: [
            {
              op: "add",
              kind: "function",
              name: "testIncrementalInvalidation",
              signature: "testIncrementalInvalidation(): Promise<void>",
              summary: "Asserts incremental cache matches full build.",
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

/** Loads a real GitHub PR or local git diff (`main...HEAD`) into the PR Review Map & panel. */
export async function loadLivePrReview(prRef?: string | null): Promise<PrReviewSession> {
  const loaded = await loadPullRequest(prRef);
  const nextSession: PrReviewSession = {
    id: loaded.id,
    number: loaded.number,
    title: loaded.title,
    author: loaded.author,
    baseBranch: loaded.baseBranch,
    headBranch: loaded.headBranch,
    summary: loaded.summary,
    url: loaded.url ?? null,
    source: loaded.source,
    sections: loaded.sections.map((sec) => ({
      id: sec.id,
      shortLabel: sec.shortLabel,
      title: sec.title,
      rationale: sec.rationale,
      risk: sec.risk,
      reviewerAgent: sec.reviewerAgent,
      paths: sec.paths.map((f) => ({
        path: f.path,
        status: f.status,
        purpose: f.purpose,
        reviewNote: f.reviewNote,
        symbols: f.symbols,
        operations: f.operations.map((op) => ({
          op: op.op,
          kind: op.kind,
          name: op.name,
          signature: op.signature,
          summary: op.summary,
        })),
        additions: f.additions,
        deletions: f.deletions,
        reviewed: false,
      })),
    })),
  };

  state = {
    ...state,
    mode: "review",
    panelOpen: true,
    selectedReviewSectionId: null,
    enlargedSectorPath: null,
    prReview: nextSession,
  };
  emitChange();
  return nextSession;
}

function slugifyTask(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 28) || "agent-task"
  );
}

/**
 * Spawns either:
 * - A new top-level Agent in its OWN isolated git worktree (`git worktree add .worktrees/<slug> -b agent/<slug>`), or
 * - A Sub-agent attached to an existing parent agent's worktree!
 */
export async function launchAgentWithWorktree(input: {
  parentAgentId: string | null;
  title: string;
  cli: "claude" | "codex";
  prompt: string;
  predictedPaths: Array<{ path: string; symbols: string[]; reason: string }>;
}): Promise<void> {
  const cleanTitle = input.title.trim() || "New Task";
  const cleanPrompt = input.prompt.trim() || cleanTitle;

  if (input.parentAgentId) {
    // Spawn as a Sub-agent inside the parent agent's worktree
    const subId = `sub-${Date.now().toString(36)}`;
    const pathsToUse =
      input.predictedPaths.length > 0
        ? input.predictedPaths
        : [{ path: "tests/graph.test.ts", symbols: ["runGraphTests"], reason: "Sub-agent target" }];

    state = {
      ...state,
      selectedAgentId: input.parentAgentId,
      agents: state.agents.map((ag) => {
        if (ag.id !== input.parentAgentId) return ag;
        const nextSubs: SubAgentRun[] = [
          ...ag.subAgents,
          {
            id: subId,
            name: cleanTitle,
            prompt: cleanPrompt,
            state: "working",
            paths: pathsToUse.map((p) => p.path),
          },
        ];
        const existingPaths = new Set(ag.paths.map((p) => p.path));
        const extraMods: PathModification[] = pathsToUse
          .filter((p) => !existingPaths.has(p.path))
          .map((p) => ({
            path: p.path,
            status: "modified",
            purpose: cleanPrompt,
            subAgentName: `Sub-agent · ${cleanTitle}`,
            symbols: p.symbols,
            operations: [
              {
                op: p.symbols[0] ? "modify" : "add",
                kind: "function",
                name: p.symbols[0] || "handleSubTask",
                signature: `${p.symbols[0] || "handleSubTask"}()`,
                summary: cleanPrompt,
              },
            ],
            additions: 20,
            deletions: 2,
          }));
        return {
          ...ag,
          updatedAt: "just now",
          subAgents: nextSubs,
          paths: [...ag.paths, ...extraMods],
        };
      }),
    };
    emitChange();
    return;
  }

  // Top-level agent: create a dedicated git worktree first!
  const slug = slugifyTask(cleanTitle);
  const branch = `agent/${slug}`;
  let worktreeRel = `.worktrees/${slug}`;
  try {
    const wt = await createAgentWorktree(slug, branch, null);
    worktreeRel = wt.relativePath || worktreeRel;
  } catch {
    // Keep fallback relative worktree path if git branch already exists
  }

  const nextNum = state.agents.length + 1;
  const palette = ["#a79dcb", "#8db58c", "#d48b96", "#78afa7", "#cfa76c"];
  const color = palette[(nextNum - 1) % palette.length];
  const id = `agent-${nextNum}-${Date.now().toString(36)}`;

  const pathsToUse =
    input.predictedPaths.length > 0
      ? input.predictedPaths
      : [{ path: "src/core/config.ts", symbols: ["saveSettings"], reason: "Predicted target" }];

  const created: WorkspaceAgentRun = {
    id,
    shortLabel: `Agent ${nextNum}`,
    name: cleanTitle,
    cli: input.cli,
    model: input.cli === "codex" ? "gpt-5-codex" : "claude-sonnet-4-5",
    color,
    prompt: cleanPrompt,
    branch,
    worktree: worktreeRel,
    state: "working",
    prTitle: `feat: ${cleanTitle.toLowerCase()}`,
    updatedAt: "just now",
    subAgents: [],
    paths: pathsToUse.map((p) => ({
      path: p.path,
      status: "modified",
      purpose: p.reason || cleanPrompt,
      symbols: p.symbols,
      operations: [
        {
          op: p.symbols[0] ? "modify" : "add",
          kind: "function",
          name: p.symbols[0] || "runTask",
          signature: `${p.symbols[0] || "runTask"}()`,
          summary: cleanPrompt,
        },
      ],
      additions: 18,
      deletions: 3,
    })),
  };

  state = {
    ...state,
    panelOpen: true,
    mode: "agents",
    selectedAgentId: id,
    enlargedSectorPath: null,
    agents: [...state.agents, created],
  };
  emitChange();
}

/** Commits & pushes an agent's isolated worktree (and optionally opens its PR). */
export async function syncAgentWorktreeGit(
  agentId: string,
  opts: { createPr: boolean },
): Promise<string> {
  const agent = state.agents.find((a) => a.id === agentId);
  if (!agent) throw new Error("Agent not found");

  const res = await commitAndPushWorktree({
    worktreePath: agent.worktree,
    message: agent.prTitle,
    push: true,
    createPr: opts.createPr,
    prTitle: agent.prTitle,
    prBody: `Prompt:\n> ${agent.prompt}\n\nWorktree: \`${agent.worktree}\``,
  });

  state = {
    ...state,
    agents: state.agents.map((a) =>
      a.id === agentId
        ? {
            ...a,
            state: opts.createPr || res.prUrl ? "pr_open" : "pushed",
            lastCommitHash: res.commitHash ?? a.lastCommitHash ?? null,
            prUrl: res.prUrl ?? a.prUrl ?? null,
            syncMessage: res.summary,
            updatedAt: "just now",
          }
        : a,
    ),
  };
  emitChange();
  return res.summary;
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

/** Maps any file path to its 2-level folder path on the Project Map. */
export function sectorForFilePath(filePath: string): string {
  const norm = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const idx = norm.lastIndexOf("/");
  if (idx <= 0) return ".";
  const dir = norm.slice(0, idx);
  const parts = dir.split("/").slice(0, 2);
  return parts.join("/") || ".";
}

/** Builds file and folder badge rollups for the Explorer tree and Graph nodes. */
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
        const label = `${agent.shortLabel} · ${agent.name}`;
        const existing = exactFiles.get(mod.path) ?? {
          agentColors: [],
          agentNames: [],
          shortLabels: [],
          hasConflict: conflicts.has(mod.path),
          reviewRisk: null,
          isFocused: focusedPaths.has(mod.path),
        };
        if (!existing.agentColors.includes(agent.color)) existing.agentColors.push(agent.color);
        if (!existing.agentNames.includes(label)) existing.agentNames.push(label);
        if (!existing.shortLabels.includes(agent.shortLabel)) existing.shortLabels.push(agent.shortLabel);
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
          shortLabels: [sec.shortLabel],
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
        shortLabels: [],
        hasConflict: false,
        reviewRisk: null,
        isFocused: false,
      };
      for (const c of info.agentColors) if (!cur.agentColors.includes(c)) cur.agentColors.push(c);
      for (const n of info.agentNames) if (!cur.agentNames.includes(n)) cur.agentNames.push(n);
      for (const sl of info.shortLabels) if (!cur.shortLabels.includes(sl)) cur.shortLabels.push(sl);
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
