import { afterEach, describe, expect, it, vi } from "vitest";
import { loadLastView, saveLastView } from "../lastLocation";
import type { ViewId } from "../../types/ui";

const VIEWS: ViewId[] = ["graph", "symbol", "map", "flow", "entries", "review", "agents", "rules", "learn"];

function stubStorage() {
  const data = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
  vi.stubGlobal("window", { localStorage });
  return data;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("lastLocation (resume where you left off)", () => {
  it("saves and restores the last view per project root", () => {
    stubStorage();
    expect(loadLastView("/repo/a", VIEWS)).toBeNull();
    saveLastView("/repo/a", "review");
    saveLastView("/repo/b", "learn");
    expect(loadLastView("/repo/a", VIEWS)).toBe("review");
    expect(loadLastView("/repo/b", VIEWS)).toBe("learn");
  });

  it("ignores unknown/corrupt stored values and empty roots", () => {
    stubStorage();
    saveLastView("/repo/a", "graph");
    expect(loadLastView("/repo/a", ["symbol", "learn"] as ViewId[])).toBeNull();
    expect(loadLastView("", VIEWS)).toBeNull();
    expect(loadLastView("/repo/missing", VIEWS)).toBeNull();
  });

  it("is safe when localStorage throws", () => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: () => {
          throw new Error("blocked");
        },
        setItem: () => {
          throw new Error("blocked");
        },
      },
    });
    expect(() => saveLastView("/repo", "map")).not.toThrow();
    expect(loadLastView("/repo", VIEWS)).toBeNull();
  });
});
