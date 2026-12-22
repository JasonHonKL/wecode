// Pure, deterministic human-review triage helpers: risk ranking, keyboard
// shortcuts and one-click "Fix this" worker order prompts.

import type {
  ReviewOverviewPayload,
  ReviewRiskAssessment,
  ReviewRiskTier,
  ReviewValidation,
  SymbolChange,
} from "../types/wire";

export const RISK_TIER_ORDER: ReviewRiskTier[] = ["high", "medium", "low"];
export const RISK_TIER_LABELS: Record<ReviewRiskTier, string> = {
  high: "High risk",
  medium: "Medium risk",
  low: "Low risk",
};

export const RISK_REASON_LABELS: Record<string, string> = {
  public_api_changed: "Public API changed",
  public_api_added: "New public API",
  security_boundary: "Security / IPC boundary",
  high_fan_in: "High fan-in",
  moderate_fan_in: "Moderate fan-in",
  caller_impact: "Has callers",
  high_fan_out: "High fan-out",
  calls_dependencies: "Calls dependencies",
  missing_test_changes: "No test changes",
  leaf_helper: "Leaf helper",
  tests_only: "Tests only",
  docs_or_i18n: "Docs / i18n / styles",
  failed_rule: "Failed review rule",
};

function isTestPath(path: string): boolean {
  const p = path.replace(/\\/g, "/").toLowerCase();
  const name = p.split("/").pop() ?? p;
  return (
    p.startsWith("tests/") ||
    p.includes("/tests/") ||
    p.includes("/__tests__/") ||
    p.startsWith("__tests__/") ||
    name.includes(".test.") ||
    name.includes(".spec.") ||
    name.endsWith("_test.go") ||
    name.endsWith("_test.rs")
  );
}

function isDocsOrStyle(path: string, symbol: SymbolChange): boolean {
  const p = path.replace(/\\/g, "/").toLowerCase();
  const name = p.split("/").pop() ?? p;
  return (
    name.endsWith(".md") ||
    name.endsWith(".mdx") ||
    name.endsWith(".json") ||
    name.endsWith(".css") ||
    p.includes("/i18n/") ||
    p.includes("/styles/") ||
    (!symbol.node.isExported && (symbol.node.kind === "property" || symbol.node.kind === "field"))
  );
}

/** Client fallback when an overview payload predates backend risk assessment. */
export function deriveRiskFallback(
  symbol: SymbolChange,
  overview: Pick<ReviewOverviewPayload, "symbols" | "edges" | "files">,
): ReviewRiskAssessment {
  const id = symbol.node.id;
  const edges = overview.edges ?? [];
  const fanIn = edges.filter((e) => e.target === id && e.source !== id).length;
  const fanOut = edges.filter((e) => e.source === id && e.target !== id).length;
  const path = symbol.node.filePath;
  const allTests = (overview.files ?? []).length > 0 && overview.files.every((f) => isTestPath(f.path));
  const reasons: string[] = [];
  if (isDocsOrStyle(path, symbol)) {
    return { symbolId: id, score: 5, tier: "low", reasons: ["docs_or_i18n"], fanIn, fanOut, failedRules: [] };
  }
  if (isTestPath(path) || allTests) {
    return { symbolId: id, score: 10, tier: "low", reasons: ["tests_only"], fanIn, fanOut, failedRules: [] };
  }
  let score = 0;
  const boundary = /(auth|security|permission|capabilities|ipc|commands\.rs|worktree\.rs|tauri\.conf)/i.test(path);
  if (symbol.node.isExported && (symbol.change === "modified" || symbol.change === "deleted")) {
    score += 40;
    reasons.push("public_api_changed");
  } else if (symbol.node.isExported) {
    score += 25;
    reasons.push("public_api_added");
  }
  if (boundary) {
    score += 45;
    reasons.push("security_boundary");
  }
  if (fanIn >= 5) {
    score += 35;
    reasons.push("high_fan_in");
  } else if (fanIn >= 2) {
    score += 20;
    reasons.push("moderate_fan_in");
  } else if (fanIn === 1) {
    score += 10;
    reasons.push("caller_impact");
  }
  if (fanOut >= 5) {
    score += 10;
    reasons.push("high_fan_out");
  } else if (fanOut > 0) {
    score += 5;
    reasons.push("calls_dependencies");
  }
  if (!symbol.node.isExported && fanIn === 0 && !boundary) {
    reasons.push("leaf_helper");
    return { symbolId: id, score: Math.min(score, 10), tier: "low", reasons, fanIn, fanOut, failedRules: [] };
  }
  const tier: ReviewRiskTier =
    score >= 60 || boundary || fanIn >= 5 || (symbol.node.isExported && symbol.change !== "added")
      ? "high"
      : score >= 25 || fanIn > 0 || fanOut > 0 || symbol.node.isExported
        ? "medium"
        : "low";
  return { symbolId: id, score: Math.min(score, 100), tier, reasons, fanIn, fanOut, failedRules: [] };
}

export function riskBySymbol(
  overview: Pick<ReviewOverviewPayload, "symbols" | "edges" | "files" | "risk">,
): Map<string, ReviewRiskAssessment> {
  const map = new Map<string, ReviewRiskAssessment>();
  const provided = new Map<string, ReviewRiskAssessment>();
  for (const r of overview.risk ?? []) {
    if (r && r.symbolId) provided.set(r.symbolId, r);
  }
  for (const symbol of overview.symbols ?? []) {
    const existing = provided.get(symbol.node.id);
    map.set(symbol.node.id, existing ?? deriveRiskFallback(symbol, overview));
  }
  return map;
}

function normalizedPath(p: string): string {
  return p.replace(/\\/g, "/").toLowerCase();
}

/**
 * Merge failed deterministic/agent rule results into risk assessments.
 * Failures whose hits match a symbol's file/line — or global failures with no
 * changed-symbol hits — escalate that symbol to High Risk and add the rule title.
 */
export function applyValidationToRisk(
  overview: Pick<ReviewOverviewPayload, "symbols" | "edges" | "files" | "risk"> | null | undefined,
  validation: ReviewValidation | null | undefined,
): Map<string, ReviewRiskAssessment> {
  const base = overview ? riskBySymbol(overview) : new Map<string, ReviewRiskAssessment>();
  if (!overview || !validation) return base;
  const failed = (validation.results ?? []).filter((r) => r && r.status === "fail");
  if (failed.length === 0) return base;
  const symbols = overview.symbols ?? [];
  const out = new Map<string, ReviewRiskAssessment>();
  for (const symbol of symbols) {
    const existing = base.get(symbol.node.id) ?? deriveRiskFallback(symbol, overview);
    const failedRules = new Set(existing.failedRules ?? []);
    const symFile = normalizedPath(symbol.node.filePath);
    for (const result of failed) {
      const hits = result.hits ?? [];
      if (hits.length === 0) {
        failedRules.add(result.title?.trim() || result.id || "rule");
        continue;
      }
      const hitFileMatches = hits.some((h) => normalizedPath(h.file) === symFile);
      if (hitFileMatches) {
        failedRules.add(result.title?.trim() || result.id || "rule");
        continue;
      }
      // Rule failed only on files that have no changed symbols in the overview:
      // treat it as a change-set level failure affecting every changed symbol.
      const hitsAnyChangedFile = hits.some((h) => {
        const hf = normalizedPath(h.file);
        return symbols.some((s) => normalizedPath(s.node.filePath) === hf);
      });
      if (!hitsAnyChangedFile) {
        failedRules.add(result.title?.trim() || result.id || "rule");
      }
    }
    const failedList = Array.from(failedRules).sort();
    if (failedList.length === 0) {
      out.set(symbol.node.id, existing);
      continue;
    }
    const reasons = existing.reasons.includes("failed_rule")
      ? existing.reasons
      : [...existing.reasons, "failed_rule"];
    out.set(symbol.node.id, {
      ...existing,
      score: Math.min(100, Math.max(60, existing.score + 35)),
      tier: "high",
      reasons,
      failedRules: failedList,
    });
  }
  return out;
}

function tierRank(tier: string): number {
  const idx = RISK_TIER_ORDER.indexOf(tier as ReviewRiskTier);
  return idx < 0 ? RISK_TIER_ORDER.length : idx;
}

export interface RankedSymbol {
  symbol: SymbolChange;
  risk: ReviewRiskAssessment;
}

/** Risk-first deterministic ordering: High → Medium → Low, score desc, then file/line/name. */
export function rankSymbolsByRisk(
  overview: Pick<ReviewOverviewPayload, "symbols" | "edges" | "files" | "risk">,
): RankedSymbol[] {
  const risks = riskBySymbol(overview);
  const ranked: RankedSymbol[] = (overview.symbols ?? []).map((symbol) => ({
    symbol,
    risk: risks.get(symbol.node.id) ?? deriveRiskFallback(symbol, overview),
  }));
  ranked.sort((a, b) => {
    return (
      tierRank(a.risk.tier) - tierRank(b.risk.tier) ||
      b.risk.score - a.risk.score ||
      a.symbol.node.filePath.localeCompare(b.symbol.node.filePath) ||
      a.symbol.node.startLine - b.symbol.node.startLine ||
      a.symbol.node.name.localeCompare(b.symbol.node.name) ||
      a.symbol.node.id.localeCompare(b.symbol.node.id)
    );
  });
  return ranked;
}

export interface TriageGroup {
  tier: ReviewRiskTier;
  label: string;
  items: RankedSymbol[];
}

/** Group ranked changes into the 3-tier triage queue (High, Medium, Low). */
export function buildTriageGroups(
  overview: Pick<ReviewOverviewPayload, "symbols" | "edges" | "files" | "risk">,
): TriageGroup[] {
  const ranked = rankSymbolsByRisk(overview);
  return RISK_TIER_ORDER.map((tier) => ({
    tier,
    label: RISK_TIER_LABELS[tier],
    items: ranked.filter((r) => r.risk.tier === tier),
  })).filter((g) => g.items.length > 0);
}

export type ReviewShortcutAction =
  | "next"
  | "prev"
  | "toggle_reviewed"
  | "note"
  | "send_fix"
  | "approve"
  | null;

/** Single-key triage loop: J/K next/prev, V reviewed, C note, R fix order, A approve/PR. */
export function reviewShortcutAction(
  key: string,
  opts: { typing?: boolean; modifier?: boolean } = {},
): ReviewShortcutAction {
  if (opts.typing || opts.modifier) return null;
  switch ((key ?? "").toLowerCase()) {
    case "j":
      return "next";
    case "k":
      return "prev";
    case "v":
      return "toggle_reviewed";
    case "c":
      return "note";
    case "r":
      return "send_fix";
    case "a":
      return "approve";
    default:
      return null;
  }
}

export interface FixOrderInput {
  worktreePath: string;
  branch?: string | null;
  symbolName: string;
  qualifiedName?: string | null;
  filePath: string;
  line?: number | null;
  note: string;
  riskTier?: string | null;
  reasons?: string[];
}

/** Build a self-contained worker prompt for a reviewer's note ("Fix this" loop). */
export function buildFixOrderPrompt(input: FixOrderInput): string {
  const note = input.note.trim();
  const lines: string[] = [];
  lines.push("You are responding to a human reviewer's targeted fix order. Work only in this existing worktree.");
  lines.push("");
  lines.push(`Target: ${input.symbolName}${input.qualifiedName && input.qualifiedName !== input.symbolName ? ` (${input.qualifiedName})` : ""}`);
  lines.push(`Location: ${input.filePath}${input.line ? `:${input.line}` : ""}`);
  if (input.riskTier) lines.push(`Review risk: ${input.riskTier}${input.reasons?.length ? ` (${input.reasons.join(", ")})` : ""}`);
  if (input.branch) lines.push(`Worktree: ${input.worktreePath} (branch ${input.branch})`);
  lines.push("");
  lines.push("Reviewer note / order:");
  lines.push(note || "Address the reviewer's concerns in this change.");
  lines.push("");
  lines.push("Requirements:");
  lines.push("- Make the smallest safe change that resolves the note.");
  lines.push("- Do not touch files outside the existing worktree.");
  lines.push("- Keep public APIs stable unless the note explicitly asks to change them.");
  lines.push("- Run the relevant tests/checks and summarize what changed and what passed.");
  return lines.join("\n");
}

export function riskReasonsText(risk: ReviewRiskAssessment): string {
  const labels = (risk.reasons ?? []).map((r) => RISK_REASON_LABELS[r] ?? r.replace(/_/g, " "));
  for (const rule of risk.failedRules ?? []) {
    if (rule) labels.push(`Failed rule: ${rule}`);
  }
  return labels.join(" · ");
}

export interface SemanticFlowGroup {
  id: string;
  label: string;
  symbols: RankedSymbol[];
}

/** Group related changed symbols by feature/flow instead of raw file path. */
export function semanticReviewGroup(path: string): { id: string; label: string } {
  const p = path.replace(/\\/g, "/").toLowerCase();
  if (isTestPath(path)) return { id: "tests", label: "Tests & fixtures" };
  if (/\.(md|mdx)$/.test(p) || p.includes("/i18n/") || p.includes("/locales/")) {
    return { id: "docs", label: "Copy & i18n" };
  }
  if (p.includes("/styles/") || /\.(css|scss)$/.test(p)) {
    return { id: "styles", label: "Theme & styles" };
  }
  if (
    p.endsWith("commands.rs") ||
    p.includes("capabilities") ||
    p.endsWith("ipc.ts") ||
    p.endsWith("wire.ts") ||
    p.includes("tauri.conf")
  ) {
    return { id: "ipc", label: "IPC Contract" };
  }
  if (p.startsWith("src-tauri/") || /\.(rs|toml)$/.test(p)) {
    return { id: "backend", label: "Rust Handler" };
  }
  if (p.includes("/learn/")) return { id: "learn", label: "Learn Experience" };
  if (p.includes("tactical") || p.includes("swarm") || p.includes("/agents/")) {
    return { id: "c2", label: "C2 Swarm UI" };
  }
  if (p.includes("/review/") || p.includes("review")) return { id: "review", label: "Review Workflow UI" };
  if (p.includes("/components/") || p.includes("/views/") || /\.(tsx|jsx)$/.test(p)) {
    return { id: "ui", label: "UI Component" };
  }
  if (p.startsWith("src/lib/") || p.startsWith("src/hooks/")) {
    return { id: "domain", label: "Domain Logic" };
  }
  return { id: "core", label: "Core Source" };
}

export function groupSymbolsByFlow(ranked: RankedSymbol[]): SemanticFlowGroup[] {
  const map = new Map<string, SemanticFlowGroup>();
  for (const item of ranked) {
    const group = semanticReviewGroup(item.symbol.node.filePath);
    let existing = map.get(group.id);
    if (!existing) {
      existing = { id: group.id, label: group.label, symbols: [] };
      map.set(group.id, existing);
    }
    existing.symbols.push(item);
  }
  return Array.from(map.values()).sort(
    (a, b) => b.symbols.length - a.symbols.length || a.label.localeCompare(b.label),
  );
}
