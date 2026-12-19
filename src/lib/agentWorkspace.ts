import { useSyncExternalStore } from "react";
import { commitAndPushWorktree, createAgentWorktree, listOpenPrs } from "./ipc";
import { INITIAL_AGENTS, INITIAL_PR_REVIEW } from "./agentWorkspaceSeed";
import type {
  AgentWorkspaceState,
  PathBadgeInfo,
  PathModification,
  ReviewRiskLevel,
  SubAgentRun,
  WatchOverlayMode,
  WorkspaceAgentRun,
} from "./agentWorkspaceTypes";

export type {
  AgentRunState,
  AgentWorkspaceState,
  ChangeStatus,
  PathBadgeInfo,
  PathModification,
  PrReviewSection,
  PrReviewSession,
  ReviewRiskLevel,
  SubAgentRun,
  SymbolOperation,
  SymbolOpType,
  WatchOverlayMode,
  WorkspaceAgentRun,
} from "./agentWorkspaceTypes";

let state: AgentWorkspaceState = {
  panelOpen: true,
  mode: "agents",
  selectedAgentId: null,
  selectedReviewSectionId: null,
  enlargedSectorPath: null,
  agents: INITIAL_AGENTS,
  prReview: INITIAL_PR_REVIEW,
  filterTreeToWatched: false,
  openPrs: [],
  openPrsLoading: false,
  openPrsError: null,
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

let openPrsRequestSeq = 0;

/** Loads open GitHub pull requests for the current project via the backend `gh` bridge. */
export async function refreshOpenPrs(): Promise<void> {
  const seq = ++openPrsRequestSeq;
  state = { ...state, openPrsLoading: true, openPrsError: null };
  emitChange();
  try {
    const list = await listOpenPrs();
    if (seq !== openPrsRequestSeq) return;
    state = {
      ...state,
      openPrs: Array.isArray(list) ? list : [],
      openPrsLoading: false,
      openPrsError: null,
    };
  } catch (e) {
    if (seq !== openPrsRequestSeq) return;
    state = {
      ...state,
      openPrsLoading: false,
      openPrsError: e instanceof Error ? e.message : String(e),
    };
  }
  emitChange();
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

// Store snapshots and agents arrays are immutable (replaced on update), so a single-entry
// cache keyed by identity lets many subscribers share one computation.
let cachedConflictsAgents: WorkspaceAgentRun[] | null = null;
let cachedConflicts: Map<string, WorkspaceAgentRun[]> | null = null;

/** Cached `computePathConflicts` for the current immutable `agents` array. */
export function getPathConflicts(agents: WorkspaceAgentRun[]): Map<string, WorkspaceAgentRun[]> {
  if (agents === cachedConflictsAgents && cachedConflicts) return cachedConflicts;
  cachedConflicts = computePathConflicts(agents);
  cachedConflictsAgents = agents;
  return cachedConflicts;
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
  const conflicts = getPathConflicts(ws.agents);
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

type WatchedPathIndex = ReturnType<typeof computeWatchedPathIndex>;
let cachedWatchedState: AgentWorkspaceState | null = null;
let cachedWatchedIndex: WatchedPathIndex | null = null;

/** Cached `computeWatchedPathIndex` keyed by the immutable workspace snapshot identity. */
export function getWatchedPathIndex(ws: AgentWorkspaceState): WatchedPathIndex {
  if (ws === cachedWatchedState && cachedWatchedIndex) return cachedWatchedIndex;
  cachedWatchedIndex = computeWatchedPathIndex(ws);
  cachedWatchedState = ws;
  return cachedWatchedIndex;
}
