import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listAgentModels } from "../ipc";
import {
  getAgentModels,
  loadAgentModels,
  normalizeModelList,
  preloadAgentModels,
  resetAgentModelsForTests,
  subscribeAgentModels,
} from "../agentModels";

vi.mock("../ipc", () => ({ listAgentModels: vi.fn() }));

const mockList = vi.mocked(listAgentModels);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const IDLE = { status: "idle", models: [], error: null, loadedAt: null };

beforeEach(() => {
  resetAgentModelsForTests();
  mockList.mockReset();
});

afterEach(() => {
  resetAgentModelsForTests();
});

describe("normalizeModelList", () => {
  it("trims, dedupes, drops non-strings/empties and preserves CLI order", () => {
    expect(
      normalizeModelList([
        " sonnet ",
        "sonnet",
        "",
        "   ",
        42,
        null,
        undefined,
        { id: "x" },
        "opus",
        "  opus  ",
        "SONNET",
        ["nested"],
      ]),
    ).toEqual(["sonnet", "opus", "SONNET"]);
  });

  it("returns an empty list for non-array input", () => {
    expect(normalizeModelList(null)).toEqual([]);
    expect(normalizeModelList(undefined)).toEqual([]);
    expect(normalizeModelList("sonnet")).toEqual([]);
    expect(normalizeModelList({ 0: "sonnet" })).toEqual([]);
  });
});

describe("loadAgentModels", () => {
  it("emits loading, dedupes concurrent requests and caches the successful result", async () => {
    const pending = deferred<string[]>();
    mockList.mockReturnValueOnce(pending.promise);
    const listener = vi.fn();
    const unsubscribe = subscribeAgentModels("claude", listener);

    expect(getAgentModels("claude")).toEqual(IDLE);

    const first = loadAgentModels("claude");
    const second = loadAgentModels("claude");

    expect(getAgentModels("claude").status).toBe("loading");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(mockList).toHaveBeenCalledTimes(1);
    expect(mockList).toHaveBeenCalledWith("claude");

    pending.resolve([" anthropic/claude-sonnet-4-5 ", "anthropic/claude-sonnet-4-5", "gpt-5", ""]);

    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe("ready");
    expect(a.models).toEqual(["anthropic/claude-sonnet-4-5", "gpt-5"]);
    expect(a.error).toBeNull();
    expect(typeof a.loadedAt).toBe("number");
    expect(b).toBe(a);
    expect(getAgentModels("claude")).toBe(a);
    expect(listener).toHaveBeenCalledTimes(2);

    // Cached for the session: no refetch unless forced.
    const cached = await loadAgentModels("claude");
    expect(cached).toBe(a);
    expect(mockList).toHaveBeenCalledTimes(1);

    // Other agents keep independent idle state.
    expect(getAgentModels("codex")).toEqual(IDLE);

    unsubscribe();
    unsubscribe();
  });

  it("refetches on force and keeps prior models visible while loading", async () => {
    mockList.mockResolvedValueOnce(["sonnet"]);
    const first = await loadAgentModels("claude");
    expect(first.models).toEqual(["sonnet"]);

    const pending = deferred<string[]>();
    mockList.mockReturnValueOnce(pending.promise);
    const refreshing = loadAgentModels("claude", { force: true });
    expect(getAgentModels("claude").status).toBe("loading");
    expect(getAgentModels("claude").models).toEqual(["sonnet"]);
    expect(mockList).toHaveBeenCalledTimes(2);

    pending.resolve(["haiku", "sonnet"]);
    const second = await refreshing;
    expect(second.status).toBe("ready");
    expect(second.models).toEqual(["haiku", "sonnet"]);
    expect(mockList).toHaveBeenCalledTimes(2);
  });

  it("stores error messages and allows retry (without force or with force)", async () => {
    mockList.mockRejectedValueOnce(new Error("cli exploded"));
    const failed = await loadAgentModels("claude");

    expect(failed.status).toBe("error");
    expect(failed.error).toBe("cli exploded");
    expect(failed.models).toEqual([]);
    expect(getAgentModels("claude")).toBe(failed);

    // Calling again after an error retries without needing force.
    mockList.mockResolvedValueOnce(["sonnet"]);
    const recovered = await loadAgentModels("claude");
    expect(recovered.status).toBe("ready");
    expect(recovered.error).toBeNull();
    expect(recovered.models).toEqual(["sonnet"]);
    expect(mockList).toHaveBeenCalledTimes(2);

    // Force retry after another error also works.
    mockList.mockRejectedValueOnce("plain string failure");
    const failedAgain = await loadAgentModels("claude", { force: true });
    expect(failedAgain.status).toBe("error");
    expect(failedAgain.error).toBe("plain string failure");

    mockList.mockResolvedValueOnce(["opus"]);
    const forced = await loadAgentModels("claude", { force: true });
    expect(forced.status).toBe("ready");
    expect(forced.models).toEqual(["opus"]);
    expect(mockList).toHaveBeenCalledTimes(4);
  });

  it("never rejects even when the IPC function throws synchronously", async () => {
    mockList.mockImplementationOnce(() => {
      throw new Error("sync boom");
    });
    const failed = await loadAgentModels("codex");
    expect(failed.status).toBe("error");
    expect(failed.error).toBe("sync boom");
    expect(getAgentModels("codex")).toBe(failed);
  });
});

describe("preloadAgentModels", () => {
  it("warms idle agents quietly, dedupes, and swallows errors", async () => {
    mockList.mockImplementation((agent) =>
      agent === "claude"
        ? Promise.reject(new Error("not available"))
        : Promise.resolve(["gpt-5"]),
    );

    expect(() => preloadAgentModels(["claude", "codex", "codex"])).not.toThrow();
    expect(mockList).toHaveBeenCalledTimes(2);
    expect(mockList).toHaveBeenCalledWith("claude");
    expect(mockList).toHaveBeenCalledWith("codex");

    // Awaiting load joins the in-flight preload requests.
    await expect(loadAgentModels("claude")).resolves.toMatchObject({
      status: "error",
      error: "not available",
    });
    await expect(loadAgentModels("codex")).resolves.toMatchObject({
      status: "ready",
      models: ["gpt-5"],
    });

    // Already-ready agents are not refetched; an errored agent is retried quietly.
    mockList.mockResolvedValue(["gpt-5", "o3"]);
    expect(() => preloadAgentModels(["codex"])).not.toThrow();
    expect(mockList).toHaveBeenCalledTimes(2);

    expect(() => preloadAgentModels(["claude"])).not.toThrow();
    expect(mockList).toHaveBeenCalledTimes(3);
    await expect(loadAgentModels("claude")).resolves.toMatchObject({
      status: "ready",
      models: ["gpt-5", "o3"],
    });
  });
});

describe("resetAgentModelsForTests", () => {
  it("clears cached states and lets the agent load again", async () => {
    mockList.mockResolvedValueOnce(["sonnet"]);
    await loadAgentModels("claude");
    expect(getAgentModels("claude").status).toBe("ready");

    resetAgentModelsForTests();
    expect(getAgentModels("claude")).toEqual(IDLE);

    mockList.mockResolvedValueOnce(["haiku"]);
    const again = await loadAgentModels("claude");
    expect(again.status).toBe("ready");
    expect(again.models).toEqual(["haiku"]);
    expect(mockList).toHaveBeenCalledTimes(2);
  });

  it("ignores stale in-flight responses that settle after reset", async () => {
    const pending = deferred<string[]>();
    mockList.mockReturnValueOnce(pending.promise);
    const request = loadAgentModels("claude");
    expect(getAgentModels("claude").status).toBe("loading");

    resetAgentModelsForTests();
    pending.resolve(["stale"]);
    await request;

    expect(getAgentModels("claude")).toEqual(IDLE);
  });
});
