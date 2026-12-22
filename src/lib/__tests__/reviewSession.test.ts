import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewOverviewPayload } from "../../types/wire";

vi.mock("../ipc", () => ({
  cancelExplain: vi.fn().mockResolvedValue(undefined),
  explainChange: vi.fn(),
  getChangeAnnotation: vi.fn(),
}));

type Module = typeof import("../reviewSession");
let session: Module;

const overview = (base: string): ReviewOverviewPayload => ({
  base,
  files: [],
  symbols: [],
  neighbors: [],
  edges: [],
});

beforeEach(async () => {
  vi.resetModules();
  session = await import("../reviewSession");
  session.resetReviewSession();
});

describe("review session state", () => {
  it("remembers worktree, base branch, focus and graph mode", () => {
    session.rememberReviewWorktree("/repo/.worktrees/a");
    session.rememberReviewBaseBranch("origin/main");
    session.rememberReviewFocus({ path: "/repo/.worktrees/a", id: "sym:1" });
    session.rememberReviewGraphMode("all");
    const snap = session.getReviewSessionSnapshot();
    expect(snap.worktreePath).toBe("/repo/.worktrees/a");
    expect(snap.baseBranch).toBe("origin/main");
    expect(snap.focus).toEqual({ path: "/repo/.worktrees/a", id: "sym:1" });
    expect(snap.graphMode).toBe("all");
  });

  it("persists the graph collapsed toggle across tab switches and resets on worktree change", () => {
    session.rememberReviewWorktree("/repo/.worktrees/a");
    expect(session.getReviewSessionSnapshot().graphCollapsed).toBe(false);

    const listener = vi.fn();
    const unsubscribe = session.subscribeReviewSession(listener);
    session.rememberReviewGraphCollapsed(true);
    expect(session.getReviewSessionSnapshot().graphCollapsed).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    // No-op when unchanged.
    session.rememberReviewGraphCollapsed(true);
    expect(listener).toHaveBeenCalledTimes(1);

    // Switching worktree resets it to expanded.
    session.rememberReviewWorktree("/repo/.worktrees/b");
    expect(session.getReviewSessionSnapshot().graphCollapsed).toBe(false);
    unsubscribe();
  });

  it("resets base-scoped state and clears everything on reset", () => {
    session.rememberReviewWorktree("/repo/.worktrees/a");
    session.rememberReviewBaseBranch("dev");
    session.rememberReviewGraphCollapsed(true);
    session.rememberReviewGraphMode("all");
    session.resetReviewBaseState();
    const afterBase = session.getReviewSessionSnapshot();
    expect(afterBase.worktreePath).toBe("/repo/.worktrees/a");
    expect(afterBase.baseBranch).toBe("dev");
    expect(afterBase.batch).toBeNull();
    expect(afterBase.explainedIds.size).toBe(0);

    session.resetReviewSession();
    const reset = session.getReviewSessionSnapshot();
    expect(reset.worktreePath).toBeNull();
    expect(reset.baseBranch).toBeNull();
    expect(reset.graphMode).toBe("focus");
    expect(reset.graphCollapsed).toBe(false);
    expect(reset.explainedIds.size).toBe(0);
  });

  it("caches overviews per worktree + base, evicts oldest, and invalidates per worktree", () => {
    for (let i = 0; i < 9; i++) {
      session.cacheReviewOverview(`/wt/${i}`, overview("main"), null);
    }
    // Cache caps at 8 entries: the oldest (/wt/0) is evicted.
    expect(session.getCachedReviewOverview("/wt/0", null)).toBeNull();
    expect(session.getCachedReviewOverview("/wt/1", null)?.base).toBe("main");

    session.cacheReviewOverview("/wt/1", overview("dev"), "dev");
    expect(session.getCachedReviewOverview("/wt/1", "dev")?.base).toBe("dev");
    expect(session.getCachedReviewOverview("/wt/2", null)?.base).toBe("main");

    session.invalidateReviewOverviewCache("/wt/1");
    expect(session.getCachedReviewOverview("/wt/1", null)).toBeNull();
    expect(session.getCachedReviewOverview("/wt/1", "dev")).toBeNull();
    expect(session.getCachedReviewOverview("/wt/2", null)?.base).toBe("main");

    session.invalidateReviewOverviewCache();
    expect(session.getCachedReviewOverview("/wt/2", null)).toBeNull();
  });

  it("remembers scroll positions per worktree", () => {
    session.rememberReviewScroll("/wt/a", 120);
    session.rememberReviewScroll("/wt/b", -40);
    expect(session.getReviewScroll("/wt/a")).toBe(120);
    expect(session.getReviewScroll("/wt/b")).toBe(0);
    expect(session.getReviewScroll("/wt/missing")).toBe(0);
  });
});
