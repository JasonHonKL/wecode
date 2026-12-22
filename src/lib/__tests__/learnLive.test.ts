import { describe, expect, it } from "vitest";
import {
  buildFlowChain,
  buildLiveLabGraph,
  buildShapeGraph,
} from "../learnDemos";
import { LEARN_LABS, buildLearnLabs } from "../learnLabs";
import type { LearnGraphPayload, NodeRef } from "../../types/wire";

function node(id: string, name: string, filePath = "src/api.ts", startLine = 10): NodeRef {
  return {
    id,
    kind: "function",
    name,
    qualifiedName: name,
    filePath,
    startLine,
    endLine: startLine + 8,
    signature: `function ${name}(input: string)`,
    isExported: true,
  };
}

const LIVE: LearnGraphPayload = {
  nodes: [
    node("n1", "request", "src/lib/api.ts", 344),
    node("n2", "readError", "src/lib/api.ts", 327),
    node("n3", "authorize", "src/lib/api.ts", 299),
    node("n4", "addOverlay", "src/features/overlay.ts", 1131),
    node("n5", "startCheckout", "src/features/checkout.ts", 954),
    node("n6", "editMessage", "src/features/chat.ts", 1063),
  ],
  edges: [
    { source: "n4", target: "n1", kind: "calls" },
    { source: "n5", target: "n1", kind: "calls" },
    { source: "n6", target: "n1", kind: "calls" },
    { source: "n1", target: "n2", kind: "calls" },
    { source: "n1", target: "n3", kind: "calls" },
    { source: "n2", target: "n1", kind: "calls" },
    { source: "n4", target: "n5", kind: "references" },
    { source: "n1", target: "n6", kind: "imports" },
  ],
};

function runSolution(lab: (typeof LEARN_LABS)[number], args: unknown[]): unknown {
  const fn = new Function(
    `${lab.solution}\n;return typeof ${lab.fnName} === "function" ? ${lab.fnName} : undefined;`,
  )();
  expect(typeof fn).toBe("function");
  return (fn as (...values: unknown[]) => unknown)(...args);
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

describe("live Learn graph slice", () => {
  it("builds positioned real-symbol models from the backend slice", () => {
    const live = buildLiveLabGraph(LIVE);
    expect(live).not.toBeNull();
    if (!live) return;
    expect(live.nodes.map((n) => n.id).sort()).toEqual(
      ["addOverlay", "authorize", "editMessage", "readError", "request", "startCheckout"].sort(),
    );
    expect(live.calls).toHaveLength(6);
    expect(live.hasNonCalls).toBe(true);
    expect(live.labEdges).toHaveLength(8);
    expect(live.edges.length).toBeGreaterThanOrEqual(6);
    for (const n of live.nodes) {
      expect(n.x - n.w / 2).toBeGreaterThanOrEqual(0);
      expect(n.x + n.w / 2).toBeLessThanOrEqual(620);
      expect(n.y - n.h / 2).toBeGreaterThanOrEqual(0);
      expect(n.y + n.h / 2).toBeLessThanOrEqual(190);
    }
    // Deterministic.
    expect(buildLiveLabGraph(LIVE)).toEqual(live);
  });

  it("returns null instead of sample data when the project has no call graph", () => {
    expect(buildLiveLabGraph(null)).toBeNull();
    expect(buildLiveLabGraph({ nodes: [], edges: [] })).toBeNull();
    expect(
      buildLiveLabGraph({
        nodes: LIVE.nodes,
        edges: [{ source: "n1", target: "n2", kind: "references" }],
      }),
    ).toBeNull();
    expect(buildShapeGraph(null, null)).toBeNull();
    expect(buildFlowChain(null, null)).toBeNull();
  });

  it("builds the shape graph and flow chain from real project data", () => {
    const shape = buildShapeGraph(null, LIVE);
    expect(shape).not.toBeNull();
    expect(shape?.nodes.map((n) => n.label).sort()).toEqual(
      LIVE.nodes.map((n) => n.name).sort(),
    );
    expect(shape?.edges.length).toBeGreaterThan(0);
    const chain = buildFlowChain(null, LIVE);
    expect(chain).not.toBeNull();
    expect(chain?.steps.length).toBeGreaterThanOrEqual(2);
    const names = new Set(LIVE.nodes.map((n) => n.name));
    for (const step of chain?.steps ?? []) {
      expect(names.has(step.label)).toBe(true);
    }
    const chainIds = (chain?.steps ?? []).map((step) => step.id);
    expect(new Set(chainIds).size).toBe(chainIds.length);
  });

  it("keeps real file paths on flow steps and live slice helpers", () => {
    const chain = buildFlowChain(null, LIVE);
    expect(chain).not.toBeNull();
    for (const step of chain?.steps ?? []) {
      expect(step.filePath).toBeTruthy();
      expect(step.startLine).toBeGreaterThan(0);
    }
    const flowChain = buildFlowChain(
      {
        root: LIVE.nodes[0],
        depth: 2,
        nodes: [
          { node: LIVE.nodes[0], depth: 0 },
          { node: LIVE.nodes[1], depth: 1 },
          { node: LIVE.nodes[2], depth: 1 },
        ],
        edges: [
          { source: "n1", target: "n2", kind: "calls", confidence: 1, provenance: "test" },
          { source: "n1", target: "n3", kind: "calls", confidence: 1, provenance: "test" },
        ],
        truncated: false,
      },
      null,
    );
    expect(flowChain).not.toBeNull();
    expect(flowChain?.steps[0].filePath).toBe("src/lib/api.ts");
    expect(flowChain?.steps[0].startLine).toBe(344);
  });

  it("builds lab tests from real symbols whose solutions pass every test", () => {
    const live = buildLiveLabGraph(LIVE);
    expect(live).not.toBeNull();
    const labs = buildLearnLabs(live);
    expect(labs.map((lab) => lab.id)).toEqual([
      "direct-callers",
      "reachable-within",
      "shortest-path",
      "top-hubs",
    ]);
    for (const lab of labs) {
      expect(lab.tests.length).toBeGreaterThanOrEqual(5);
      const serialized = JSON.stringify(lab.tests);
      expect(serialized).toBeTruthy();
      for (const test of lab.tests) {
        const placeholders = [...test.name.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
        for (const key of placeholders) {
          expect(test.vars, `${lab.id} / ${test.name} missing var ${key}`).toBeDefined();
          expect(String(test.vars?.[key] ?? "").length).toBeGreaterThan(0);
        }
        const actual = runSolution(lab, test.args);
        expect(
          sameJson(actual, test.expected),
          `${lab.id}: ${test.name} -> ${JSON.stringify(actual)} !== ${JSON.stringify(test.expected)}`,
        ).toBe(true);
      }
      // Starter fails at least one test (so the exercise is not already solved).
      const starterFn = new Function(
        `${lab.starter}\n;return typeof ${lab.fnName} === "function" ? ${lab.fnName} : undefined;`,
      )();
      const starterPassesAll = lab.tests.every((test) => {
        try {
          const actual = (starterFn as (...values: unknown[]) => unknown)(...test.args);
          return sameJson(actual, test.expected);
        } catch {
          return false;
        }
      });
      expect(starterPassesAll, `${lab.id} starter should fail at least one test`).toBe(false);
    }
    // Live test names + values reference real project symbols.
    const names = new Set(LIVE.nodes.map((n) => n.name));
    const direct = labs.find((lab) => lab.id === "direct-callers");
    expect(direct?.tests.some((test) => names.has(String(test.vars?.name ?? "")))).toBe(true);
    const directExpected = direct?.tests[0]?.expected as unknown[] | undefined;
    expect(Array.isArray(directExpected)).toBe(true);
    expect(directExpected?.length ?? 0).toBeGreaterThan(0);
  });

  it("keeps the no-graph fallback tests valid and solution-passing", () => {
    for (const lab of LEARN_LABS) {
      expect(lab.tests.length).toBeGreaterThan(0);
      for (const test of lab.tests) {
        const actual = runSolution(lab, test.args);
        expect(
          sameJson(actual, test.expected),
          `${lab.id}: ${test.name} -> ${JSON.stringify(actual)} !== ${JSON.stringify(test.expected)}`,
        ).toBe(true);
      }
    }
  });
});
