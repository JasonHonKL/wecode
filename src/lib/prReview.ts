// Pure helpers for the Review view: deterministic localStorage keys, reviewed-state
// persistence, diff totals and "next unreviewed" selection.

import { validationTicketLine } from "./rules";
import { t, tCount } from "../i18n";
import type {
  ReviewOverviewPayload,
  RuleResult,
  SymbolChange,
  WorktreeChangedFile,
} from "../types/wire";

export type ReviewFileStatus = WorktreeChangedFile["status"];

/** Normalizes a project-relative path for comparisons (forward slashes, no leading ./ or trailing /). */
export function normReviewPath(path: string | null | undefined): string {
  return (path ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

/** Stable reviewed-item ids stored in localStorage: `sym:<nodeId>` / `file:<path>`. */
export function symbolReviewId(symbolId: string): string {
  return `sym:${symbolId}`;
}

export function fileReviewId(filePath: string): string {
  return `file:${normReviewPath(filePath)}`;
}

export interface ReviewItem {
  id: string;
  kind: "symbol" | "file";
  path: string;
}

/** Files from the diff that have no changed symbol of their own ("other changed files"). */
export function otherChangedFiles(
  files: WorktreeChangedFile[],
  symbols: SymbolChange[],
): WorktreeChangedFile[] {
  const symbolFiles = new Set<string>();
  for (const s of symbols ?? []) symbolFiles.add(normReviewPath(s?.node?.filePath));
  return [...(files ?? [])]
    .filter((f) => !symbolFiles.has(normReviewPath(f.path)))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** Counts changed symbols by change kind for the quiet summary counts (+a ~m −d). */
export function countChangeKinds(symbols: SymbolChange[]): {
  added: number;
  modified: number;
  deleted: number;
} {
  let added = 0;
  let modified = 0;
  let deleted = 0;
  for (const s of symbols ?? []) {
    if (s.change === "added") added += 1;
    else if (s.change === "deleted") deleted += 1;
    else modified += 1;
  }
  return { added, modified, deleted };
}

/**
 * Picks the next unreviewed changed symbol after `currentId` (wrapping around), or null
 * when every symbol is reviewed / the list is empty.
 */
export function nextUnreviewedSymbol<T extends { node: { id: string } }>(
  symbols: T[],
  reviewed: Set<string>,
  currentId: string | null,
): T | null {
  const count = symbols.length;
  if (count === 0) return null;
  const curIdx = currentId ? symbols.findIndex((s) => s.node.id === currentId) : -1;
  const start = curIdx < 0 ? -1 : curIdx;
  for (let step = 1; step <= count; step++) {
    const idx = (((start + step) % count) + count) % count;
    const candidate = symbols[idx];
    if (!reviewed.has(symbolReviewId(candidate.node.id))) return candidate;
  }
  return null;
}

/** Sentence-case label for a symbol change kind. */
export function changeKindLabel(kind: string): string {
  if (kind === "added") return t("Added");
  if (kind === "deleted") return t("Deleted");
  return t("Modified");
}

const PREFERRED_FOCUS_KINDS = new Set(["function", "method", "class"]);

function compareSymbolsForFocus(a: SymbolChange, b: SymbolChange): number {
  return (
    a.node.filePath.localeCompare(b.node.filePath) ||
    a.node.startLine - b.node.startLine ||
    a.node.name.localeCompare(b.node.name) ||
    a.node.id.localeCompare(b.node.id) ||
    a.change.localeCompare(b.change)
  );
}

/**
 * Picks a meaningful default focus for the Review graph: prefer a modified/added
 * function/method/class with at least one incident edge, then any modified/added
 * symbol with edges, then any symbol with edges, finally the first symbol in sorted order.
 * Isolated deleted constants are never preferred over connected callables.
 */
export function pickDefaultFocusSymbol(
  overview: ReviewOverviewPayload | null | undefined,
): SymbolChange | null {
  const symbols = [...(overview?.symbols ?? [])]
    .filter((s) => Boolean(s && s.node && s.node.id))
    .sort(compareSymbolsForFocus);
  if (symbols.length === 0) return null;

  const withEdges = new Set<string>();
  for (const e of overview?.edges ?? []) {
    if (!e || !e.source || !e.target || e.source === e.target) continue;
    withEdges.add(e.source);
    withEdges.add(e.target);
  }
  const eligible = symbols.filter((s) => withEdges.has(s.node.id));
  const preferred = eligible.find(
    (s) =>
      (s.change === "modified" || s.change === "added") &&
      PREFERRED_FOCUS_KINDS.has(s.node.kind),
  );
  if (preferred) return preferred;
  const changedWithEdges = eligible.find(
    (s) => s.change === "modified" || s.change === "added",
  );
  if (changedWithEdges) return changedWithEdges;
  if (eligible.length > 0) return eligible[0];
  return symbols[0];
}

/** Last path segment of a branch slug, humanized with spaces. */
export function humanizeBranchSlug(branch: string): string {
  const clean = (branch ?? "").trim();
  const parts = clean.split("/").filter(Boolean);
  const slug = parts.length > 0 ? parts[parts.length - 1] : clean;
  return slug.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Suggested commit message built from the branch, e.g. "feat: agent pr paths". */
export function defaultCommitMessage(branch: string): string {
  const clean = (branch ?? "").trim();
  const prefix = clean.includes("/") ? clean.split("/")[0].trim() || "feat" : "feat";
  const slug = humanizeBranchSlug(clean);
  return slug ? `${prefix}: ${slug}` : prefix;
}

/** Suggested PR title built from the branch, e.g. "Agent pr paths". */
export function defaultPrTitle(branch: string): string {
  const slug = humanizeBranchSlug(branch);
  if (!slug) return t("Pull request");
  return slug.charAt(0).toUpperCase() + slug.slice(1);
}

/** Prefilled, editable PR description with a summary + validation checklist. */
export function buildPrDescription(input: {
  filesCount: number;
  symbols: SymbolChange[];
  counts: { added: number; modified: number; deleted: number };
  reviewedCount: number;
  reviewedTotal: number;
  results: RuleResult[];
  base?: string | null;
}): string {
  const { filesCount, symbols, counts, reviewedCount, reviewedTotal, results, base } = input;
  const symCount = symbols.length;
  const names = symbols
    .slice(0, 10)
    .map((s) => `${s.node.qualifiedName || s.node.name} (${statusWord(s.change)})`);
  const more = symCount > 10 ? t(", +{n} more", { n: symCount - 10 }) : "";
  const filePhrase = tCount(filesCount, "{n} file changed", "{n} files changed");
  const symPhrase = tCount(symCount, "{n} symbol changed", "{n} symbols changed");
  const countsPhrase = t(
    "+{added} added, ~{modified} modified, −{deleted} deleted",
    { added: counts.added, modified: counts.modified, deleted: counts.deleted },
  );
  const symbolsPhrase =
    names.length > 0
      ? `${names.join(", ")}${more}`
      : t("none detected");
  const reviewedPhrase = t("{reviewed} of {total} reviewed", {
    reviewed: reviewedCount,
    total: reviewedTotal,
  });
  const lines: string[] = [
    `## ${t("Summary")}`,
    ...(base ? [`- ${t("Compared to {base}", { base })}`] : []),
    `- ${filePhrase} · ${symPhrase} (${countsPhrase})`,
    `- ${t("Changed symbols: {names}", { names: symbolsPhrase })}`,
    `- ${t("Review progress: {progress}", { progress: reviewedPhrase })}`,
    "",
    `## ${t("Validation")}`,
  ];
  if (results.length === 0) {
    lines.push(`- ${t("No rules were run.")}`);
  } else {
    for (const result of results) lines.push(validationTicketLine(result));
  }
  return lines.join("\n");
}

/** Best-effort language id from a file extension when the backend did not provide one. */
export function guessLanguageFromPath(path: string): string {
  const ext = (path.split(".").pop() ?? "").toLowerCase();
  const map: Record<string, string> = {
    ts: "ts",
    mts: "ts",
    cts: "ts",
    tsx: "tsx",
    js: "js",
    mjs: "js",
    cjs: "js",
    jsx: "jsx",
    json: "json",
    md: "markdown",
    mdx: "markdown",
    css: "css",
    scss: "scss",
    html: "html",
    vue: "vue",
    svelte: "svelte",
    py: "python",
    rs: "rust",
    go: "go",
    rb: "ruby",
    yml: "yaml",
    yaml: "yaml",
    toml: "toml",
    sh: "bash",
    sql: "sql",
  };
  return map[ext] ?? "";
}

function hashKey(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c + i * 31;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/** Stable storage key for a worktree review at a given head + base. */
export function reviewStorageKey(worktreePath: string, head: string, base: string): string {
  return `wecode.review.${hashKey(`${worktreePath}\u0000${head}\u0000${base}`)}`;
}

export function loadReviewedPaths(storageKey: string): Set<string> {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === "string"));
  } catch {
    // localStorage can be unavailable or hold malformed data — start from empty.
    return new Set();
  }
}

export function saveReviewedPaths(storageKey: string, paths: Iterable<string>): void {
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(Array.from(paths).sort()));
  } catch {
    // ignore quota / privacy errors
  }
}

export interface DiffTotals {
  files: number;
  additions: number;
  deletions: number;
}

export function diffTotals(files: WorktreeChangedFile[]): DiffTotals {
  let additions = 0;
  let deletions = 0;
  for (const f of files) {
    additions += Number.isFinite(f.additions) ? f.additions : 0;
    deletions += Number.isFinite(f.deletions) ? f.deletions : 0;
  }
  return { files: files.length, additions, deletions };
}

/**
 * Picks the next unreviewed file after `fromPath` (wrapping around). Returns null
 * when every file is reviewed or the list is empty.
 */
export function nextUnreviewedPath(
  files: WorktreeChangedFile[],
  reviewed: Set<string>,
  fromPath: string | null,
): string | null {
  if (files.length === 0) return null;
  const startIdx = fromPath ? files.findIndex((f) => f.path === fromPath) : -1;
  if (startIdx >= 0) {
    for (let step = 1; step <= files.length; step++) {
      const candidate = files[(startIdx + step) % files.length];
      if (!reviewed.has(candidate.path)) return candidate.path;
    }
    return null;
  }
  const first = files.find((f) => !reviewed.has(f.path));
  return first ? first.path : null;
}

export function statusLetter(status: ReviewFileStatus): "A" | "M" | "D" {
  if (status === "added") return "A";
  if (status === "deleted") return "D";
  return "M";
}

export function statusWord(status: ReviewFileStatus): string {
  if (status === "added") return t("added");
  if (status === "deleted") return t("deleted");
  return t("modified");
}

/** First 7 characters of a commit hash, or the full string when shorter/empty. */
export function shortHash(hash: string | null | undefined, len = 7): string {
  const clean = (hash ?? "").trim();
  if (!clean) return "—";
  return clean.length > len ? clean.slice(0, len) : clean;
}

/** True when the user prefers reduced motion (mirrors the html data attribute). */
export function prefersReducedMotion(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.getAttribute("data-reduce-motion") === "true";
}
