// Pure helpers for the Review view: deterministic localStorage keys, reviewed-state
// persistence, diff totals and "next unreviewed" selection.

import { validationTicketLine } from "./rules";
import { t, tCount } from "../i18n";
import type {
  ReviewOverviewPayload,
  RuleResult,
  SymbolChange,
  WorktreeChangedFile,
  WorktreeSyncResult,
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

/** Localized one-line outcome for a Create PR run (never shows raw English engine summaries in zh UI). */
export function worktreeSyncSummary(
  result: Pick<WorktreeSyncResult, "committed" | "pushed" | "branch" | "prUrl" | "prNumber">,
): string {
  const label = result.prNumber
    ? `#${result.prNumber}`
    : result.prUrl
      ? result.prUrl
      : "";
  if (result.prUrl) {
    const pr = label || t("the pull request");
    return result.committed
      ? t("Committed, pushed and opened PR {pr}.", { pr })
      : t("Pushed and opened PR {pr}.", { pr });
  }
  if (result.committed && result.pushed) {
    return t("Committed and pushed `{branch}`.", { branch: result.branch });
  }
  if (result.committed) {
    return t("Committed changes on `{branch}`.", { branch: result.branch });
  }
  if (result.pushed) {
    return t("Pushed `{branch}` (worktree was already clean).", { branch: result.branch });
  }
  return t("Nothing to commit or push.");
}

/** Localized confirmation for a submitted GitHub review event. */
export function prReviewOutcomeSummary(event: string | null | undefined): string {
  switch (event) {
    case "approve":
      return t("Approved the pull request");
    case "request_changes":
      return t("Requested changes");
    case "comment":
      return t("Comment submitted");
    default:
      return t("Review submitted");
  }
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
  /** Optional AI-generated purpose summary (one short paragraph). */
  purposeText?: string | null;
  /** Local private review notes to carry into the PR description. */
  notes?: { label: string; text: string }[];
}): string {
  const {
    filesCount,
    symbols,
    counts,
    reviewedCount,
    reviewedTotal,
    results,
    base,
    purposeText,
    notes,
  } = input;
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
  const purpose = (purposeText ?? "").trim();
  const lines: string[] = [`## ${t("Summary")}`];
  if (purpose) lines.push(purpose, "");
  if (base) lines.push(`- ${t("Compared to {base}", { base })}`);
  lines.push(`- ${filePhrase} · ${symPhrase} (${countsPhrase})`);
  lines.push(`- ${t("Review progress: {progress}", { progress: reviewedPhrase })}`);
  lines.push("", `## ${t("What changed")}`);
  if (symCount > 0) lines.push(`- ${t("Changed symbols: {names}", { names: symbolsPhrase })}`);
  else lines.push(`- ${t("No indexed symbols changed.")}`);

  const noteList = (notes ?? [])
    .map((n) => ({ label: (n?.label ?? "").trim(), text: (n?.text ?? "").trim() }))
    .filter((n) => n.text.length > 0);
  if (noteList.length > 0) {
    lines.push("", `## ${t("Review notes")}`);
    for (const note of noteList) {
      const singleLine = note.text.replace(/\s*\n+\s*/g, " / ");
      lines.push(note.label ? `- **${note.label}**: ${singleLine}` : `- ${singleLine}`);
    }
  }

  lines.push("", `## ${t("Validation")}`);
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

/* ==========================================================================
   Private review notes (local, per worktree/head/base)
   ========================================================================== */

export const REVIEW_NOTE_MAX_CHARS = 2000;

/** Map of review item id (`sym:<id>` / `file:<path>`) → private note text. */
export type ReviewNotesMap = Record<string, string>;

/** Notes live beside the reviewed-state key (same worktree/head/base hash scope). */
export function reviewNotesStorageKey(reviewedStorageKey: string): string {
  return `${reviewedStorageKey}.notes`;
}

/** Normalizes a note: trims, caps at REVIEW_NOTE_MAX_CHARS, and returns "" when empty. */
export function normalizeReviewNote(raw: string | null | undefined): string {
  const clean = String(raw ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!clean) return "";
  if (clean.length <= REVIEW_NOTE_MAX_CHARS) return clean;
  return clean.slice(0, REVIEW_NOTE_MAX_CHARS).trimEnd();
}

/** Loads saved notes, tolerating missing storage, corrupt JSON, and non-string values. */
export function loadReviewNotes(storageKey: string): ReviewNotesMap {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: ReviewNotesMap = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!id || typeof value !== "string") continue;
      const note = normalizeReviewNote(value);
      if (note) out[id] = note;
    }
    return out;
  } catch {
    return {};
  }
}

/** Saves notes; an empty map removes the storage entry instead of leaving `{}` behind. */
export function saveReviewNotes(storageKey: string, notes: ReviewNotesMap): void {
  try {
    const clean: ReviewNotesMap = {};
    for (const [id, value] of Object.entries(notes ?? {})) {
      if (!id) continue;
      const note = normalizeReviewNote(value);
      if (note) clean[id] = note;
    }
    if (Object.keys(clean).length === 0) window.localStorage.removeItem(storageKey);
    else window.localStorage.setItem(storageKey, JSON.stringify(clean));
  } catch {
    // ignore quota / privacy errors
  }
}

/** Keeps only notes whose review items still exist (e.g. after a diff/base change). */
export function pruneReviewNotes(
  notes: ReviewNotesMap | null | undefined,
  validIds: Iterable<string>,
): ReviewNotesMap {
  const valid = new Set(validIds);
  const out: ReviewNotesMap = {};
  for (const [id, value] of Object.entries(notes ?? {})) {
    if (!valid.has(id)) continue;
    const note = normalizeReviewNote(value);
    if (note) out[id] = note;
  }
  return out;
}

/** Shallow equality for two note maps (key order insensitive). */
export function reviewNotesEqual(
  a: ReviewNotesMap | null | undefined,
  b: ReviewNotesMap | null | undefined,
): boolean {
  const left = a ?? {};
  const right = b ?? {};
  const ak = Object.keys(left);
  const bk = Object.keys(right);
  if (ak.length !== bk.length) return false;
  return ak.every((key) => Object.prototype.hasOwnProperty.call(right, key) && left[key] === right[key]);
}

/** Number of non-empty notes. */
export function countReviewNotes(notes: ReviewNotesMap | null | undefined): number {
  return Object.values(notes ?? {}).filter((value) => normalizeReviewNote(value).length > 0).length;
}

/** Human-readable note targets (label + text) in the given review-item order. */
export function reviewNoteEntries(
  notes: ReviewNotesMap | null | undefined,
  items: { id: string; label: string }[],
): { label: string; text: string }[] {
  const out: { label: string; text: string }[] = [];
  for (const item of items ?? []) {
    const note = normalizeReviewNote(notes?.[item.id]);
    if (note) out.push({ label: item.label, text: note });
  }
  return out;
}

/* ==========================================================================
   New worktree helpers
   ========================================================================== */

/** Derives a safe worktree slug from a branch name (feat/foo-bar → feat-foo-bar). */
export function slugFromBranch(branch: string | null | undefined): string {
  const clean = (branch ?? "").trim().toLowerCase();
  if (!clean) return "";
  const joined = clean
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join("-")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return joined || "worktree";
}

/** Client-side validation for the New worktree branch field (returns an error string or null). */
export function validateNewWorktreeBranch(branch: string | null | undefined): string | null {
  const clean = (branch ?? "").trim();
  if (!clean) return t("Enter a branch name");
  if (clean.startsWith("-")) return t("Branch name can’t start with “-”.");
  if (/\s/.test(clean)) return t("Branch names can’t contain spaces.");
  if (!/^[A-Za-z0-9._/-]+$/.test(clean)) {
    return t("Use letters, numbers, -, _, / or . in branch names.");
  }
  if (clean.includes("..") || clean.startsWith("/") || clean.endsWith("/")) {
    return t("That branch name isn’t valid.");
  }
  return null;
}

/** Validates the optional starting base branch (empty means "use default"). */
export function validateOptionalBaseBranch(base: string | null | undefined): string | null {
  const clean = (base ?? "").trim();
  if (!clean) return null;
  if (clean.startsWith("-")) return t("Base branch can’t start with “-”.");
  if (/\s/.test(clean)) return t("Branch names can’t contain spaces.");
  return null;
}

/* ==========================================================================
   Create PR options + result helpers
   ========================================================================== */

export const MAX_PR_LIST_ITEMS = 20;

function splitCommaInput(input: string | null | undefined): string[] {
  return String(input ?? "")
    .split(/[,\n]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** Splits comma-separated labels/topics into trimmed, de-duplicated values, capped at `max`. */
export function parseCsvList(input: string | null | undefined, max = MAX_PR_LIST_ITEMS): string[] {
  const limit = Math.max(0, Math.floor(Number.isFinite(max) ? max : MAX_PR_LIST_ITEMS));
  if (limit === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of splitCommaInput(input)) {
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(part);
    if (out.length >= limit) break;
  }
  return out;
}

/** Parses GitHub reviewer usernames: optional leading "@" stripped, trimmed, deduped, capped. */
export function parseReviewerList(input: string | null | undefined, max = MAX_PR_LIST_ITEMS): string[] {
  const limit = Math.max(0, Math.floor(Number.isFinite(max) ? max : MAX_PR_LIST_ITEMS));
  if (limit === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of splitCommaInput(input)) {
    const value = part.replace(/^@+/, "").trim();
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
    if (out.length >= limit) break;
  }
  return out;
}

/** Returns the first entry that starts with "-" (a CLI flag lookalike), or null. */
export function findFlagLikeListEntry(input: string | null | undefined): string | null {
  for (const part of splitCommaInput(input)) {
    const value = part.replace(/^@+/, "");
    if (value.startsWith("-")) return part;
  }
  return null;
}

/** Parses a GitHub pull request number out of its URL (`…/pull/42`), or null. */
export function parsePrNumberFromUrl(url: string | null | undefined): number | null {
  const match = /\/pull\/(\d+)(?:[/?#]|$)/i.exec(String(url ?? "").trim());
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** PR number from a sync result: explicit `prNumber` first, then the PR URL. */
export function resultPrNumber(
  result: Pick<WorktreeSyncResult, "prNumber" | "prUrl"> | null | undefined,
): number | null {
  const n = result?.prNumber;
  if (typeof n === "number" && Number.isFinite(n) && n > 0) return Math.round(n);
  return parsePrNumberFromUrl(result?.prUrl);
}

/** Copies text to the clipboard with a legacy execCommand fallback. Never throws. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  const value = String(text ?? "");
  if (!value) return false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // fall through to the legacy path
  }
  try {
    if (typeof document === "undefined" || !document.body) return false;
    const area = document.createElement("textarea");
    area.value = value;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.left = "-9999px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.focus();
    area.select();
    const ok =
      typeof document.execCommand === "function" ? Boolean(document.execCommand("copy")) : false;
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}
