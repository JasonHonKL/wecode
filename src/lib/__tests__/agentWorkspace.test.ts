import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkspaceState, WorkspaceAgentRun } from "../agentWorkspaceTypes";

const createAgentWorktree = vi.fn();
const commitAndPushWorktree = vi.fn();
const listOpenPrs = vi.fn();

vi.mock("../ipc", () => ({
  createAgentWorktree,
  commitAndPushWorktree,
  listOpenPrs,
}));

type Module = typeof import("../agentWorkspace");
let ws: Module;

/** Runtime export surface inherited from the monolithic agentWorkspace.ts (PR #1). */
const EXPECTED_EXPORTS = [
  "getAgentWorkspaceSnapshot",
  "subscribeAgentWorkspace",
  "useAgentWorkspace",
  "toggleWatchPanel",
  "setWatchMode",
  "selectWatchedAgent",
  "selectReviewSection",
  "setEnlargedSector",
  "setFilterTreeToWatched",
  "toggleReviewPathChecked",
  "launchAgentWithWorktree",
  "syncAgentWorktreeGit",
  "computePathConflicts",
  "getPathConflicts",
  "sectorForFilePath",
  "computeWatchedPathIndex",
  "getWatchedPathIndex",
];

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  ws = await import("../agentWorkspace");
});

function makeAgent(overrides: Partial<WorkspaceAgentRun> = {}): WorkspaceAgentRun {
  return {
    id: "agent-a",
    shortLabel: "Agent 1",
    name: "Alpha",
    cli: "claude",
    model: "claude-sonnet-4-5",
    color: "#d48b96",
    prompt: "p",
    branch: "agent/alpha",
    worktree: ".worktrees/alpha",
    state: "working",
    prTitle: "feat: alpha",
    updatedAt: "now",
    subAgents: [],
    paths: [
      {
        path: "src/core/graph.ts",
        status: "modified",
        purpose: "why",
        symbols: ["computeLayers"],
        operations: [],
        additions: 1,
        deletions: 0,
      },
    ],
    ...overrides,
  };
}

describe("agentWorkspace refactor parity (PR #3)", () => {
  it("keeps every public runtime export from the monolithic store", () => {
    for (const name of EXPECTED_EXPORTS) {
      expect(typeof (ws as Record<string, unknown>)[name]).toBe("function");
    }
  });

  it("starts with the seeded agents and PR review session", () => {
    const snap = ws.getAgentWorkspaceSnapshot();
    expect(snap.panelOpen).toBe(true);
    expect(snap.mode).toBe("agents");
    expect(snap.selectedAgentId).toBeNull();
    expect(snap.filterTreeToWatched).toBe(false);
    expect(snap.agents.length).toBeGreaterThan(0);
    expect(snap.prReview.sections.length).toBeGreaterThan(0);
  });

  it("notifies subscribers and updates every slice of state", () => {
    const listener = vi.fn();
    const unsubscribe = ws.subscribeAgentWorkspace(listener);

    ws.toggleWatchPanel(false);
    expect(ws.getAgentWorkspaceSnapshot().panelOpen).toBe(false);
    ws.toggleWatchPanel();
    expect(ws.getAgentWorkspaceSnapshot().panelOpen).toBe(true);

    ws.setEnlargedSector("src/core");
    ws.setWatchMode("review");
    expect(ws.getAgentWorkspaceSnapshot()).toMatchObject({
      panelOpen: true,
      mode: "review",
      enlargedSectorPath: null,
    });

    ws.selectWatchedAgent("agent-2");
    expect(ws.getAgentWorkspaceSnapshot().selectedAgentId).toBe("agent-2");
    ws.selectReviewSection("sec-1");
    expect(ws.getAgentWorkspaceSnapshot().selectedReviewSectionId).toBe("sec-1");

    ws.setFilterTreeToWatched(true);
    expect(ws.getAgentWorkspaceSnapshot().filterTreeToWatched).toBe(true);

    const firstSection = ws.getAgentWorkspaceSnapshot().prReview.sections[0];
    const firstPath = firstSection.paths[0];
    const secondSectionBefore = ws.getAgentWorkspaceSnapshot().prReview.sections[1];
    ws.toggleReviewPathChecked(firstSection.id, firstPath.path);
    const afterSnap = ws.getAgentWorkspaceSnapshot();
    const after = afterSnap.prReview.sections[0].paths[0];
    expect(after.reviewed).toBe(!firstPath.reviewed);
    // Other sections untouched.
    expect(afterSnap.prReview.sections[1]).toBe(secondSectionBefore);

    expect(listener).toHaveBeenCalledTimes(8);
    unsubscribe();
    ws.toggleWatchPanel(false);
    expect(listener).toHaveBeenCalledTimes(8);
  });

  it("launches a sub-agent inside the parent worktree without calling git", async () => {
    const before = ws.getAgentWorkspaceSnapshot();
    const parent = before.agents[0];
    const beforeSubs = parent.subAgents.length;

    await ws.launchAgentWithWorktree({
      parentAgentId: parent.id,
      title: "Regression tests",
      cli: "claude",
      prompt: "Add regression tests",
      predictedPaths: [{ path: "tests/new.test.ts", symbols: ["newTest"], reason: "target" }],
    });

    const after = ws.getAgentWorkspaceSnapshot();
    const updated = after.agents.find((a) => a.id === parent.id)!;
    expect(updated.subAgents).toHaveLength(beforeSubs + 1);
    expect(updated.subAgents[updated.subAgents.length - 1]?.name).toBe("Regression tests");
    expect(updated.paths.some((p) => p.path === "tests/new.test.ts")).toBe(true);
    expect(after.agents).toHaveLength(before.agents.length);
    expect(after.selectedAgentId).toBe(parent.id);
    expect(createAgentWorktree).not.toHaveBeenCalled();
  });

  it("launches a top-level agent in its own worktree via IPC", async () => {
    createAgentWorktree.mockResolvedValue({
      path: "/tmp/proj/.worktrees/fix-login",
      relativePath: ".worktrees/fix-login",
      branch: "agent/fix-login",
      head: "abc123",
      isMain: false,
      dirtyFiles: 0,
    });
    const before = ws.getAgentWorkspaceSnapshot().agents.length;

    await ws.launchAgentWithWorktree({
      parentAgentId: null,
      title: "Fix Login",
      cli: "codex",
      prompt: "Fix the login flow",
      predictedPaths: [{ path: "src/lib/auth.ts", symbols: ["login"], reason: "auth" }],
    });

    expect(createAgentWorktree).toHaveBeenCalledWith("fix-login", "agent/fix-login", null);
    const snap = ws.getAgentWorkspaceSnapshot();
    expect(snap.agents).toHaveLength(before + 1);
    const created = snap.agents[snap.agents.length - 1];
    expect(created).toMatchObject({
      shortLabel: `Agent ${before + 1}`,
      name: "Fix Login",
      branch: "agent/fix-login",
      worktree: ".worktrees/fix-login",
      cli: "codex",
      state: "working",
    });
    expect(snap.selectedAgentId).toBe(created.id);
    expect(snap.panelOpen).toBe(true);
  });

  it("falls back to the relative worktree path when createAgentWorktree fails", async () => {
    createAgentWorktree.mockRejectedValue(new Error("branch exists"));
    await ws.launchAgentWithWorktree({
      parentAgentId: null,
      title: "Fallback Task",
      cli: "claude",
      prompt: "x",
      predictedPaths: [],
    });
    const agents = ws.getAgentWorkspaceSnapshot().agents;
    const created = agents[agents.length - 1];
    expect(created.worktree).toBe(".worktrees/fallback-task");
    expect(created.paths[0].path).toBe("src/core/config.ts");
  });

  it("syncs an agent worktree and maps git results back into state", async () => {
    commitAndPushWorktree.mockResolvedValue({
      committed: true,
      commitHash: "deadbee",
      pushed: true,
      branch: "agent/alpha",
      prUrl: "https://github.com/o/r/pull/9",
      summary: "Committed, pushed and opened PR.",
    });
    const result = await ws.syncAgentWorktreeGit("agent-1", { createPr: true });
    expect(result).toBe("Committed, pushed and opened PR.");
    expect(commitAndPushWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ worktreePath: ".worktrees/graph-cache", push: true, createPr: true }),
    );
    const agent = ws.getAgentWorkspaceSnapshot().agents.find((a) => a.id === "agent-1")!;
    expect(agent.state).toBe("pr_open");
    expect(agent.lastCommitHash).toBe("deadbee");
    expect(agent.prUrl).toBe("https://github.com/o/r/pull/9");
    expect(agent.syncMessage).toBe("Committed, pushed and opened PR.");

    await expect(ws.syncAgentWorktreeGit("missing", { createPr: false })).rejects.toThrow(
      "Agent not found",
    );
  });

  it("computes path conflicts across agents", () => {
    const a = makeAgent({ id: "a" });
    const b = makeAgent({
      id: "b",
      shortLabel: "Agent 2",
      paths: [
        { ...a.paths[0], purpose: "other change" },
        {
          path: "src/other.ts",
          status: "added",
          purpose: "",
          symbols: [],
          operations: [],
          additions: 0,
          deletions: 0,
        },
      ],
    });
    const conflicts = ws.computePathConflicts([a, b]);
    expect([...conflicts.keys()]).toEqual(["src/core/graph.ts"]);
    expect(conflicts.get("src/core/graph.ts")?.map((x) => x.id)).toEqual(["a", "b"]);
  });

  it("maps file paths to 2-level project-map sectors", () => {
    expect(ws.sectorForFilePath("src/core/graph.ts")).toBe("src/core");
    expect(ws.sectorForFilePath("src\\core\\agents\\runner.ts")).toBe("src/core");
    expect(ws.sectorForFilePath("src/a/b/c.ts")).toBe("src/a");
    expect(ws.sectorForFilePath("index.ts")).toBe(".");
    expect(ws.sectorForFilePath("/leading/path/file.ts")).toBe("leading/path");
  });

  it("rolls up agent badges, focus, conflicts and folder counts", () => {
    const a = makeAgent({ id: "a", shortLabel: "Agent 1", color: "#111111" });
    const b = makeAgent({
      id: "b",
      shortLabel: "Agent 2",
      color: "#222222",
      paths: [
        { ...a.paths[0] },
        {
          path: "src/feature/deep/x.ts",
          status: "modified",
          purpose: "",
          symbols: [],
          operations: [],
          additions: 0,
          deletions: 0,
        },
      ],
    });
    const c = makeAgent({
      id: "c",
      shortLabel: "Agent 3",
      color: "#333333",
      paths: [
        {
          path: "src/other/y.ts",
          status: "modified",
          purpose: "",
          symbols: [],
          operations: [],
          additions: 0,
          deletions: 0,
        },
      ],
    });
    const state: AgentWorkspaceState = {
      panelOpen: true,
      mode: "agents",
      selectedAgentId: "c",
      selectedReviewSectionId: null,
      enlargedSectorPath: null,
      agents: [a, b, c],
      prReview: { id: "pr", number: 1, title: "t", author: "x", baseBranch: "main", headBranch: "b", summary: "", sections: [] },
      filterTreeToWatched: false,
      openPrs: [],
      openPrsLoading: false,
      openPrsError: null,
    };
    const idx = ws.computeWatchedPathIndex(state);
    expect([...idx.exactFiles.keys()].sort()).toEqual([
      "src/core/graph.ts",
      "src/feature/deep/x.ts",
      "src/other/y.ts",
    ]);
    const shared = idx.exactFiles.get("src/core/graph.ts")!;
    expect(shared.agentColors).toEqual(["#111111", "#222222"]);
    expect(shared.agentNames).toEqual(["Agent 1 · Alpha", "Agent 2 · Alpha"]);
    expect(shared.shortLabels).toEqual(["Agent 1", "Agent 2"]);
    expect(shared.hasConflict).toBe(true);
    // Only agent C is spotlighted.
    expect(shared.isFocused).toBe(false);
    expect(idx.exactFiles.get("src/feature/deep/x.ts")?.isFocused).toBe(false);
    expect(idx.exactFiles.get("src/other/y.ts")?.isFocused).toBe(true);
    expect([...idx.focusedPaths]).toEqual(["src/other/y.ts"]);

    // Folder rollups include every ancestor directory with propagated conflict/focus.
    expect(idx.folderRollups.get("src")?.hasConflict).toBe(true);
    expect(idx.folderRollups.get("src")?.isFocused).toBe(true);
    expect(idx.folderRollups.get("src/core")?.agentColors).toEqual(["#111111", "#222222"]);
    expect(idx.folderRollups.get("src/core")?.isFocused).toBe(false);
    expect(idx.folderRollups.get("src/feature")?.agentColors).toEqual(["#222222"]);
    expect(idx.folderRollups.get("src/feature/deep")?.isFocused).toBe(false);
    expect(idx.folderRollups.get("src/other")?.isFocused).toBe(true);
  });

  it("computes focused badges for review mode and keeps highest risk", () => {
    const state: AgentWorkspaceState = {
      panelOpen: true,
      mode: "review",
      selectedAgentId: null,
      selectedReviewSectionId: "sec-2",
      enlargedSectorPath: null,
      agents: [],
      prReview: {
        id: "pr",
        number: 1,
        title: "t",
        author: "x",
        baseBranch: "main",
        headBranch: "b",
        summary: "",
        sections: [
          {
            id: "sec-1",
            shortLabel: "S1",
            title: "Low risk",
            rationale: "",
            risk: "low",
            reviewerAgent: "r",
            paths: [{ ...makeAgent().paths[0], path: "src/a.ts", reviewNote: "" }],
          },
          {
            id: "sec-2",
            shortLabel: "S2",
            title: "High risk",
            rationale: "",
            risk: "high",
            reviewerAgent: "r",
            paths: [{ ...makeAgent().paths[0], path: "src/a.ts", reviewNote: "" }],
          },
        ],
      },
      filterTreeToWatched: false,
      openPrs: [],
      openPrsLoading: false,
      openPrsError: null,
    };
    const idx = ws.computeWatchedPathIndex(state);
    const badge = idx.exactFiles.get("src/a.ts")!;
    expect(badge.reviewRisk).toBe("high");
    expect(badge.isFocused).toBe(true);
    expect(badge.hasConflict).toBe(false);
    expect(idx.folderRollups.get("src")?.reviewRisk).toBe("high");
    expect(idx.folderRollups.get("src")?.isFocused).toBe(true);
  });

  it("loads live GitHub PRs and exposes loading/error state", async () => {
    const pr = {
      number: 5,
      title: "feat(pr-review): live PRs",
      headBranch: "fix/github-pr-list",
      baseBranch: "main",
      author: "JasonHonKL",
      url: "https://github.com/JasonHonKL/wecode/pull/5",
      isDraft: false,
      updatedAt: "2026-12-19T08:27:10Z",
      reviewDecision: null,
      mergeStateStatus: "CLEAN",
      worktreePath: "/repo/.worktrees/refactor",
      files: [{ path: "src-tauri/src/worktree.rs", additions: 213, deletions: 0 }],
    };
    let resolveList!: (value: unknown) => void;
    listOpenPrs.mockImplementation(() => new Promise((resolve) => { resolveList = resolve; }));
    const pending = ws.refreshOpenPrs();
    expect(ws.getAgentWorkspaceSnapshot().openPrsLoading).toBe(true);
    expect(ws.getAgentWorkspaceSnapshot().openPrsError).toBeNull();
    resolveList([pr]);
    await pending;
    expect(ws.getAgentWorkspaceSnapshot()).toMatchObject({
      openPrs: [pr],
      openPrsLoading: false,
      openPrsError: null,
    });

    listOpenPrs.mockRejectedValueOnce("gh pr list failed: HTTP 401: Bad credentials");
    await ws.refreshOpenPrs();
    expect(ws.getAgentWorkspaceSnapshot().openPrsLoading).toBe(false);
    expect(ws.getAgentWorkspaceSnapshot().openPrsError).toBe(
      "gh pr list failed: HTTP 401: Bad credentials",
    );
  });

  it("drops stale refreshOpenPrs responses (request seq guard)", async () => {
    let resolveFirst!: (value: unknown[]) => void;
    let resolveSecond!: (value: unknown[]) => void;
    listOpenPrs
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }));
    const first = ws.refreshOpenPrs();
    const second = ws.refreshOpenPrs();
    resolveSecond([{ number: 2 }]);
    await second;
    resolveFirst([{ number: 1 }]);
    await first;
    expect(ws.getAgentWorkspaceSnapshot().openPrs).toEqual([{ number: 2 }]);
    expect(ws.getAgentWorkspaceSnapshot().openPrsLoading).toBe(false);
  });

  it("caches watched-path index and conflicts by immutable snapshot identity", () => {
    const snap = ws.getAgentWorkspaceSnapshot();
    const idx1 = ws.getWatchedPathIndex(snap);
    const idx2 = ws.getWatchedPathIndex(snap);
    expect(idx2).toBe(idx1);
    expect(idx1.exactFiles.size).toBeGreaterThan(0);

    const conflicts1 = ws.getPathConflicts(snap.agents);
    expect(ws.getPathConflicts(snap.agents)).toBe(conflicts1);

    // Unrelated state update creates a new snapshot but keeps the same agents array.
    ws.toggleWatchPanel(false);
    const next = ws.getAgentWorkspaceSnapshot();
    expect(next).not.toBe(snap);
    expect(ws.getWatchedPathIndex(next)).not.toBe(idx1);
    expect(ws.getPathConflicts(next.agents)).toBe(conflicts1);
  });
});
