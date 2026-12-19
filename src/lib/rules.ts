// Pure helpers for review rules (Rules view + Create PR validation).

import type { ReviewRule, ReviewRules, RuleKind, RuleResult } from "../types/wire";
import { t } from "../i18n";

/** Options for the pattern/path rule type segmented control. */
export const PATTERN_KIND_OPTIONS: {
  value: Extract<RuleKind, "no_pattern" | "forbid_path" | "require_path">;
  label: string;
}[] = [
  { value: "no_pattern", label: "Pattern in added lines" },
  { value: "forbid_path", label: "Forbidden path" },
  { value: "require_path", label: "Required path" },
];

/** Quiet kind label shown on rule rows and validation results. */
export function resultKindLabel(kind: RuleKind | string): string {
  if (kind === "no_pattern") return t("scans added lines");
  if (kind === "agent") return t("agent rule");
  return t("path rule");
}

/** Single-line title derived from an agent prompt (first ~80 chars). */
export function titleFromPrompt(prompt: string, max = 80): string {
  const clean = (prompt ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

export function newRuleId(): string {
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 6);
  return `rule-${stamp}-${rand}`;
}

/** Splits a comma/newline-separated glob list into trimmed non-empty paths. */
export function splitPathList(input: string): string[] {
  return (input ?? "")
    .split(/[,\n]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function normalizeRulesPayload(payload: ReviewRules | null | undefined): ReviewRule[] {
  const list = Array.isArray(payload?.rules) ? payload.rules : [];
  return list
    .filter(
      (r): r is ReviewRule =>
        Boolean(r && typeof r === "object" && typeof r.id === "string" && r.id.trim()),
    )
    .map((r) => ({
      ...r,
      id: r.id.trim(),
      title: String(r.title ?? "").trim(),
      kind: r.kind,
      enabled: Boolean(r.enabled),
      builtin: Boolean(r.builtin),
      pattern: r.pattern ?? null,
      paths: Array.isArray(r.paths) ? r.paths : null,
      prompt: r.prompt ?? null,
    }));
}

/** Human-friendly detail text for a rule row. */
export function ruleDetail(rule: ReviewRule): string {
  if (rule.kind === "no_pattern") return (rule.pattern ?? "").trim();
  if (rule.kind === "agent") return (rule.prompt ?? rule.title ?? "").trim();
  return (rule.paths ?? []).join(", ");
}

/** Quiet description for the known built-in presets. */
export function builtinRuleHint(id: string): string {
  switch (id) {
    case "builtin-conflict-markers":
      return t("Fails when added lines contain merge conflict markers.");
    case "builtin-debug-leftovers":
      return t("Catches console.log, debugger and dbg! left in added lines.");
    case "builtin-secrets":
      return t("Flags cloud keys, API tokens and private key blocks in added lines.");
    default:
      return "";
  }
}

export interface ValidationCounts {
  passed: number;
  failed: number;
  warnings: number;
  skipped: number;
}

export function summarizeValidation(results: RuleResult[] | null | undefined): ValidationCounts {
  let passed = 0;
  let failed = 0;
  let warnings = 0;
  let skipped = 0;
  for (const r of results ?? []) {
    if (!r) continue;
    if (r.status === "pass") passed += 1;
    else if (r.status === "fail") failed += 1;
    else if (r.status === "warn") warnings += 1;
    else skipped += 1;
  }
  return { passed, failed, warnings, skipped };
}

/** One-line summary: "X passed · Y failed · Z warnings". */
export function validationSummaryLine(results: RuleResult[] | null | undefined): string {
  const c = summarizeValidation(results);
  const key =
    c.warnings === 1
      ? "{passed} passed · {failed} failed · {warnings} warning"
      : "{passed} passed · {failed} failed · {warnings} warnings";
  return t(key, { passed: c.passed, failed: c.failed, warnings: c.warnings });
}

/** Markdown checkbox line for a rule result in the PR description. */
export function validationTicketLine(result: RuleResult): string {
  const title = result.title || result.id;
  const msg = (result.message ?? "").trim();
  if (result.status === "pass") return t("- [x] {title} — pass", { title });
  if (result.status === "warn") {
    return `${t("- [x] {title} — warning", { title })}${msg ? `: ${msg}` : ""}`;
  }
  if (result.status === "skipped") {
    return `${t("- [ ] {title} — skipped", { title })}${msg ? `: ${msg}` : ""}`;
  }
  return `${t("- [ ] {title} — fail", { title })}${msg ? `: ${msg}` : ""}`;
}

/** Converts a simple glob (`*`, `**`, `?`) to an anchored RegExp. */
export function globToRegExp(glob: string): RegExp {
  let g = (glob ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!g) return /^$/;
  if (g.endsWith("/")) g += "**";
  let out = "^";
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === "*") {
      if (g[i + 1] === "*") {
        i += 1;
        if (g[i + 1] === "/") {
          i += 1;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if ("\\^$+?.()|{}[]".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out);
}

/** True when `filePath` matches any of the glob patterns. */
export function matchesAnyGlob(filePath: string, paths: string[] | null | undefined): boolean {
  if (!paths || paths.length === 0) return false;
  const clean = (filePath ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
  return paths.some((pattern) => {
    try {
      return globToRegExp(pattern).test(clean);
    } catch {
      return false;
    }
  });
}
