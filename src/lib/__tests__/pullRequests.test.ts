import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenPullRequest } from "../../types/wire";

const listOpenPrs = vi.fn();

vi.mock("../ipc", () => ({ listOpenPrs }));

const pr = (n: number): OpenPullRequest => ({
  number: n,
  title: `PR ${n}`,
  headBranch: `feat/${n}`,
  baseBranch: "main",
  author: "octocat",
  url: `https://github.com/o/r/pull/${n}`,
  isDraft: false,
  updatedAt: "2026-01-01T00:00:00Z",
  reviewDecision: null,
  mergeStateStatus: null,
  worktreePath: null,
  files: [],
});

type Module = typeof import("../pullRequests");
let store: Module;

beforeEach(async () => {
  vi.resetModules();
  listOpenPrs.mockReset();
  store = await import("../pullRequests");
  store.resetOpenPrs();
});

describe("open pull requests store", () => {
  it("loads live pull requests through the backend gh bridge", async () => {
    listOpenPrs.mockResolvedValue([pr(7), pr(9)]);
    const pending = store.refreshOpenPrs();
    expect(store.getOpenPrsSnapshot().loading).toBe(true);
    await pending;
    expect(store.getOpenPrsSnapshot()).toEqual({
      prs: [pr(7), pr(9)],
      loading: false,
      error: null,
    });
  });

  it("a stale slow response never overwrites a newer refresh", async () => {
    let resolveSlow: (v: OpenPullRequest[]) => void = () => {};
    listOpenPrs.mockImplementationOnce(() => new Promise<OpenPullRequest[]>((r) => (resolveSlow = r)));
    const slow = store.refreshOpenPrs();
    listOpenPrs.mockResolvedValueOnce([pr(2)]);
    await store.refreshOpenPrs();
    resolveSlow([pr(1)]);
    await slow;
    expect(store.getOpenPrsSnapshot().prs.map((p) => p.number)).toEqual([2]);
  });

  it("resetting for a project switch clears the list and ignores an in-flight load", async () => {
    let resolveInFlight: (v: OpenPullRequest[]) => void = () => {};
    listOpenPrs.mockImplementationOnce(() => new Promise<OpenPullRequest[]>((r) => (resolveInFlight = r)));
    const inFlight = store.refreshOpenPrs();
    store.resetOpenPrs();
    expect(store.getOpenPrsSnapshot()).toEqual({ prs: [], loading: false, error: null });
    resolveInFlight([pr(3)]);
    await inFlight;
    expect(store.getOpenPrsSnapshot().prs).toEqual([]);
  });

  it("surfaces backend errors and recovers on the next refresh", async () => {
    listOpenPrs.mockRejectedValueOnce(new Error("gh not authenticated"));
    await store.refreshOpenPrs();
    expect(store.getOpenPrsSnapshot()).toEqual({ prs: [], loading: false, error: "gh not authenticated" });
    listOpenPrs.mockResolvedValueOnce([pr(4)]);
    await store.refreshOpenPrs();
    expect(store.getOpenPrsSnapshot().error).toBeNull();
    expect(store.getOpenPrsSnapshot().prs.map((p) => p.number)).toEqual([4]);
  });

  it("refreshes only when stale and throttles failures/calls", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    listOpenPrs.mockResolvedValue([pr(1)]);
    await store.refreshOpenPrsIfStale(30_000);
    expect(listOpenPrs).toHaveBeenCalledTimes(1);

    now += 5_000;
    await store.refreshOpenPrsIfStale(30_000);
    expect(listOpenPrs).toHaveBeenCalledTimes(1);

    now += 30_000;
    await store.refreshOpenPrsIfStale(30_000);
    expect(listOpenPrs).toHaveBeenCalledTimes(2);

    // Errors do not throw from the stale helper and remain throttled.
    listOpenPrs.mockRejectedValueOnce(new Error("gh missing"));
    now += 31_000;
    await expect(store.refreshOpenPrsIfStale(30_000)).resolves.toBeUndefined();
    expect(store.getOpenPrsSnapshot().error).toBe("gh missing");
    now += 1_000;
    await store.refreshOpenPrsIfStale(30_000);
    expect(listOpenPrs).toHaveBeenCalledTimes(3);

    // Resetting clears the throttle so a fresh project loads immediately.
    store.resetOpenPrs();
    listOpenPrs.mockResolvedValue([pr(2)]);
    await store.refreshOpenPrsIfStale(30_000);
    expect(listOpenPrs).toHaveBeenCalledTimes(4);
    expect(store.getOpenPrsSnapshot().prs.map((p) => p.number)).toEqual([2]);
    vi.restoreAllMocks();
  });

  it("background refresh dedupes/cools down and respects hidden documents", async () => {
    let now = 5_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    listOpenPrs.mockResolvedValue([pr(8)]);
    store.refreshOpenPrsInBackground();
    await Promise.resolve();
    await Promise.resolve();
    expect(listOpenPrs).toHaveBeenCalledTimes(1);

    // A second focus immediately after the first is in cooldown.
    store.refreshOpenPrsInBackground();
    expect(listOpenPrs).toHaveBeenCalledTimes(1);

    now += 2_000;
    const originalDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = { visibilityState: "hidden" };
    try {
      store.refreshOpenPrsInBackground();
      expect(listOpenPrs).toHaveBeenCalledTimes(1);
    } finally {
      (globalThis as { document?: unknown }).document = originalDocument;
    }
    now += 2_000;
    store.refreshOpenPrsInBackground();
    await Promise.resolve();
    await Promise.resolve();
    expect(listOpenPrs).toHaveBeenCalledTimes(2);
    expect(store.getOpenPrsSnapshot().prs.map((p) => p.number)).toEqual([8]);
    vi.restoreAllMocks();
  });

  it("skips the stale helper while a request is already in flight", async () => {
    let resolveFirst: (v: OpenPullRequest[]) => void = () => {};
    listOpenPrs.mockImplementationOnce(() => new Promise<OpenPullRequest[]>((r) => (resolveFirst = r)));
    const first = store.refreshOpenPrsIfStale(0);
    await store.refreshOpenPrsIfStale(0);
    expect(listOpenPrs).toHaveBeenCalledTimes(1);
    resolveFirst([pr(5)]);
    await first;
    expect(store.getOpenPrsSnapshot().prs.map((p) => p.number)).toEqual([5]);
  });
});

describe("pull request helpers", () => {
  it("finds an open PR for a local branch (trim + refs/heads normalization)", () => {
    const a = { ...pr(1), headBranch: "feat/login" };
    const b = { ...pr(2), headBranch: "feat/review" };
    expect(store.findOpenPrForBranch([a, b], " feat/review ")?.number).toBe(2);
    expect(store.findOpenPrForBranch([a, b], "refs/heads/feat/login")?.number).toBe(1);
    expect(store.findOpenPrForBranch([a, b], "feat/missing")).toBeNull();
    expect(store.findOpenPrForBranch([a, b], "")).toBeNull();
    expect(store.findOpenPrForBranch(null, "feat/login")).toBeNull();
    expect(store.normalizePrBranch(" refs/heads/main ")).toBe("main");
  });

  it("maps review decisions and merge states to concise translated badges", () => {
    expect(store.prReviewDecisionBadge("APPROVED")).toEqual({ label: "Approved", tone: "ok" });
    expect(store.prReviewDecisionBadge("CHANGES_REQUESTED")).toEqual({
      label: "Changes requested",
      tone: "danger",
    });
    expect(store.prReviewDecisionBadge("REVIEW_REQUIRED")).toEqual({
      label: "Review required",
      tone: "warn",
    });
    expect(store.prReviewDecisionBadge("SOMETHING_NEW")).toEqual({
      label: "something new",
      tone: "muted",
    });
    expect(store.prReviewDecisionBadge(null)).toBeNull();

    expect(store.prMergeStateBadge("CLEAN")).toEqual({ label: "Ready to merge", tone: "ok" });
    expect(store.prMergeStateBadge("BLOCKED")).toEqual({ label: "Blocked", tone: "warn" });
    expect(store.prMergeStateBadge("BEHIND")).toEqual({ label: "Behind base", tone: "warn" });
    expect(store.prMergeStateBadge("DIRTY")).toEqual({ label: "Has conflicts", tone: "danger" });
    expect(store.prMergeStateBadge("UNSTABLE")).toEqual({ label: "Checks failing", tone: "danger" });
    expect(store.prMergeStateBadge("PENDING")).toEqual({ label: "Checks pending", tone: "warn" });
    expect(store.prMergeStateBadge("UNKNOWN")).toBeNull();
    expect(store.prMergeStateBadge("")).toBeNull();

    expect(store.prPrimaryBadge({ ...pr(1), isDraft: true, reviewDecision: "APPROVED" })).toEqual({
      label: "Draft",
      tone: "muted",
    });
    expect(store.prPrimaryBadge({ ...pr(1), reviewDecision: "APPROVED" }).label).toBe("Approved");
    expect(store.prPrimaryBadge({ ...pr(1), mergeStateStatus: "CLEAN" }).label).toBe(
      "Ready to merge",
    );
    expect(store.prPrimaryBadge(pr(1)).label).toBe("Open PR");
  });

  it("formats relative update times and falls back to the raw string", () => {
    const now = Date.parse("2026-03-10T12:00:00Z");
    expect(store.formatPrUpdatedAt("2026-03-10T11:40:00Z", now)).toBe("20 min ago");
    expect(store.formatPrUpdatedAt("2026-03-09T12:00:00Z", now)).toBe("1 d ago");
    expect(store.formatPrUpdatedAt("last Tuesday", now)).toBe("last Tuesday");
    expect(store.formatPrUpdatedAt("", now)).toBe("");
  });

  it("sums PR file additions/deletions and tolerates sparse file lists", () => {
    expect(
      store.prDiffTotals([
        { path: "a.ts", additions: 10, deletions: 2 },
        { path: "b.ts", additions: 3, deletions: 7 },
      ]),
    ).toEqual({ files: 2, additions: 13, deletions: 9 });
    expect(store.prDiffTotals([])).toEqual({ files: 0, additions: 0, deletions: 0 });
    expect(store.prDiffTotals(null)).toEqual({ files: 0, additions: 0, deletions: 0 });
  });
});
