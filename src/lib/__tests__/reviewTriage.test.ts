import { describe, expect, it } from "vitest";
import type {
  EdgeInfo,
  ReviewOverviewPayload,
  ReviewRiskAssessment,
  ReviewValidation,
  SymbolChange,
} from "../../types/wire";
import {
  applyValidationToRisk,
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
    expect(flows.some((g) => g.label === "Copy & i18n")).toBe(true);
    expect(semanticReviewGroup("src-tauri/src/worktree.rs").id).toBe("backend");
    expect(semanticReviewGroup("src/components/views/TacticalMapView.tsx").id).toBe("c2");
  });

  it("groups cross-file hunks into IPC Contract / Rust Handler / UI Component flows", () => {
    const ipcOverview = {
      symbols: [
        sym("cmd", "submit_pr_review", "src-tauri/src/commands.rs", { exported: true }),
        sym("ipc", "submitPrReview", "src/lib/ipc.ts", { exported: true }),
        sym("wire", "PrReviewOutcome", "src/types/wire.ts", { exported: true }),
        sym("handler", "review_overview", "src-tauri/src/worktree.rs"),
        sym("ui", "SymbolView", "src/components/views/SymbolView.tsx", { exported: true }),
      ],
      edges: [],
      files: [],
    };
    const grouped = groupSymbolsByFlow(rankSymbolsByRisk(ipcOverview));
    const ipcGroup = grouped.find((g) => g.id === "ipc")!;
    expect(ipcGroup.label).toBe("IPC Contract");
    expect(ipcGroup.symbols.map((s) => s.symbol.node.id)).toEqual(
      expect.arrayContaining(["cmd", "ipc", "wire"]),
    );
    expect(new Set(ipcGroup.symbols.map((s) => s.symbol.node.filePath)).size).toBe(3);
    expect(grouped.find((g) => g.id === "backend")?.symbols.map((s) => s.symbol.node.id)).toContain(
      "handler",
    );
    expect(grouped.find((g) => g.id === "ui")?.symbols.map((s) => s.symbol.node.id)).toContain("ui");
  });

  it("folds failed deterministic and agent validation results into risk as High", () => {
    const symbols = [
      sym("a", "checkout", "src/lib/checkout.ts", { exported: false }),
      sym("b", "format", "src/lib/format.ts", { exported: false }),
    ];
    const overviewNoRisk = { symbols, edges: [], files: [] };
    const validation: ReviewValidation = {
      worktreePath: "/wt",
      base: "main",
      head: "abc1234",
      passed: false,
      runAt: 1,
      results: [
        {
          id: "no-debug",
          title: "No leftover debug statements",
          kind: "no_pattern",
          status: "fail",
          message: "found console.log",
          hits: [{ file: "src/lib/checkout.ts", line: 2, text: "console.log(1)" }],
        },
        {
          id: "agent-sec",
          title: "Security review",
          kind: "agent",
          status: "fail",
          message: "risk found",
          hits: [],
        },
        {
          id: "ok",
          title: "Passing rule",
          kind: "no_pattern",
          status: "pass",
          message: "",
          hits: [],
        },
      ],
    } as ReviewValidation;
    const merged = applyValidationToRisk(overviewNoRisk, validation);
    const a = merged.get("a")!;
    const b = merged.get("b")!;
    expect(a.tier).toBe("high");
    expect(a.score).toBeGreaterThanOrEqual(60);
    expect(a.reasons).toContain("failed_rule");
    expect(a.failedRules).toEqual(["No leftover debug statements", "Security review"]);
    // `b` is in another file but the agent rule has no hits (global failure) => also high.
    expect(b.tier).toBe("high");
    expect(b.failedRules).toEqual(["Security review"]);
    expect(b.score).toBeGreaterThanOrEqual(60);

    // Backend-style risk that already includes the failure is deduped, not double-counted.
    const already = [
      {
        ...a,
        score: 60,
        failedRules: ["No leftover debug statements", "Security review"],
      },
      b,
    ];
    const deduped = applyValidationToRisk({ ...overviewNoRisk, risk: already }, validation);
    expect(deduped.get("a")?.failedRules).toEqual([
      "No leftover debug statements",
      "Security review",
    ]);
    expect(deduped.get("a")?.score).toBe(95);

    // Passing validation leaves risk unchanged.
    const passed = applyValidationToRisk(overviewNoRisk, { ...validation, passed: true, results: validation.results.map((r) => ({ ...r, status: "pass" as const })) });
    expect(passed.get("a")?.tier).toBe("low");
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
