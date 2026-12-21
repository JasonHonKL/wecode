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
});
