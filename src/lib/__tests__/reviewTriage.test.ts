import { describe, expect, it } from "vitest";
import type {
  EdgeInfo,
  ReviewOverviewPayload,
  ReviewRiskAssessment,
  SymbolChange,
} from "../../types/wire";
import {
  buildFixOrderPrompt,
  buildTriageGroups,
  deriveRiskFallback,
  groupSymbolsByFlow,
  rankSymbolsByRisk,
  riskBySymbol,
  reviewShortcutAction,
  semanticReviewGroup,
} from "../reviewTriage";

function sym(
  id: string,
  name: string,
  filePath: string,
  opts: Partial<SymbolChange> & { exported?: boolean; kind?: SymbolChange["node"]["kind"] } = {},
): SymbolChange {
  return {
    node: {
      id,
      kind: opts.kind ?? "function",
      name,
      qualifiedName: `mod.${name}`,
      filePath,
      startLine: 1,
      endLine: 4,
      signature: null,
      isExported: opts.exported ?? false,
    },
    change: opts.change ?? "modified",
    additions: opts.additions ?? 3,
    deletions: opts.deletions ?? 1,
    diff: [],
  };
}

function edge(source: string, target: string): EdgeInfo {
  return {
    source,
    target,
    kind: "calls",
    line: 1,
    column: 1,
    confidence: 0.9,
    provenance: "tree-sitter",
  };
}

describe("risk-ranked review triage", () => {
  const api = sym("api", "updateAccount", "src/api/billing.ts", { exported: true });
  const internal = sym("internal", "formatRows", "src/lib/rows.ts");
  const leaf = sym("leaf", "trimEnd", "src/lib/text.ts");
  const testSymbol = sym("test", "handlesRows", "tests/rows.test.ts");
  const docSymbol = sym("doc", "rowsLabel", "src/i18n/en.ts", { exported: true });
  const risk: ReviewRiskAssessment[] = [
    {
      symbolId: "api",
      score: 100,
      tier: "high",
      reasons: ["public_api_changed", "security_boundary", "high_fan_in"],
      fanIn: 6,
      fanOut: 0,
    },
    {
      symbolId: "internal",
      score: 30,
      tier: "medium",
      reasons: ["moderate_fan_in", "missing_test_changes"],
      fanIn: 2,
      fanOut: 1,
    },
    { symbolId: "leaf", score: 10, tier: "low", reasons: ["leaf_helper"], fanIn: 0, fanOut: 0 },
    { symbolId: "test", score: 10, tier: "low", reasons: ["tests_only"], fanIn: 0, fanOut: 0 },
    { symbolId: "doc", score: 5, tier: "low", reasons: ["docs_or_i18n"], fanIn: 0, fanOut: 0 },
  ];
  const overview: Pick<ReviewOverviewPayload, "symbols" | "edges" | "files" | "risk"> = {
    symbols: [docSymbol, leaf, testSymbol, internal, api],
    edges: [edge("c1", "api"), edge("c2", "api"), edge("c3", "internal"), edge("internal", "leaf")],
    files: [
      { path: "src/api/billing.ts", status: "modified", additions: 3, deletions: 1 },
      { path: "src/lib/rows.ts", status: "modified", additions: 3, deletions: 1 },
      { path: "src/lib/text.ts", status: "modified", additions: 3, deletions: 1 },
    ],
    risk,
  };

  it("ranks High → Medium → Low with deterministic tie-breaking", () => {
    const ranked = rankSymbolsByRisk(overview);
    expect(ranked.map((r) => r.symbol.node.id)).toEqual(["api", "internal", "leaf", "test", "doc"]);
    expect(ranked[0].risk.tier).toBe("high");
    expect(ranked.some((r) => r.risk.tier === "medium")).toBe(true);
  });

  it("builds a 3-tier triage queue and groups by semantic feature flow", () => {
    const groups = buildTriageGroups(overview);
    expect(groups.map((g) => g.tier)).toEqual(["high", "medium", "low"]);
    expect(groups[0].items.map((i) => i.symbol.node.id)).toEqual(["api"]);
    expect(groups[1].items.map((i) => i.symbol.node.id)).toEqual(["internal"]);
    expect(groups[2].items).toHaveLength(3);
    const flows = groupSymbolsByFlow(rankSymbolsByRisk(overview));
    expect(flows.some((g) => g.label === "Tests & fixtures")).toBe(true);
    expect(flows.some((g) => g.label === "Docs & i18n")).toBe(true);
    expect(semanticReviewGroup("src-tauri/src/commands.rs").id).toBe("backend");
    expect(semanticReviewGroup("src/components/views/TacticalMapView.tsx").id).toBe("agents");
  });

  it("derives a conservative fallback when backend risk is missing", () => {
    const noRiskOverview = { symbols: [api, internal, leaf], edges: overview.edges, files: overview.files };
    const map = riskBySymbol(noRiskOverview);
    expect(map.get("api")?.tier).toBe("high");
    expect(map.get("api")?.fanIn).toBe(2);
    expect(map.get("internal")?.tier).toBe("medium");
    // `leaf` has an incoming call from `internal` in this graph, so it is not a leaf anymore.
    expect(map.get("leaf")?.tier).toBe("medium");
    const isolated = deriveRiskFallback(leaf, { ...noRiskOverview, edges: [] });
    expect(isolated.tier).toBe("low");
    expect(isolated.reasons).toContain("leaf_helper");
    const testFallback = deriveRiskFallback(testSymbol, noRiskOverview);
    expect(testFallback.tier).toBe("low");
    expect(testFallback.reasons).toContain("tests_only");
  });

  it("maps single-key shortcuts and ignores typing/modifiers", () => {
    expect(reviewShortcutAction("j")).toBe("next");
    expect(reviewShortcutAction("K")).toBe("prev");
    expect(reviewShortcutAction("v")).toBe("toggle_reviewed");
    expect(reviewShortcutAction("c")).toBe("note");
    expect(reviewShortcutAction("r")).toBe("send_fix");
    expect(reviewShortcutAction("a")).toBe("approve");
    expect(reviewShortcutAction("x")).toBeNull();
    expect(reviewShortcutAction("j", { typing: true })).toBeNull();
    expect(reviewShortcutAction("r", { modifier: true })).toBeNull();
  });

  it("builds a self-contained targeted fix order prompt", () => {
    const prompt = buildFixOrderPrompt({
      worktreePath: "/repo/.worktrees/feat",
      branch: "agent/feat",
      symbolName: "updateAccount",
      qualifiedName: "billing.updateAccount",
      filePath: "src/api/billing.ts",
      line: 42,
      note: "Handle missing account ids without panicking.",
      riskTier: "high",
      reasons: ["public_api_changed", "high_fan_in"],
    });
    expect(prompt).toContain("updateAccount");
    expect(prompt).toContain("src/api/billing.ts:42");
    expect(prompt).toContain("Handle missing account ids without panicking.");
    expect(prompt).toContain("public_api_changed");
    expect(prompt).toContain("existing worktree");
    expect(prompt).toContain("Run the relevant tests/changes".replace("changes", "checks"));
  });
});
