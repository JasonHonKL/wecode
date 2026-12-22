import { useSyncExternalStore } from "react";
import { errMsg, formatRelativeTime } from "./format";
import { listOpenPrs } from "./ipc";
import { t } from "../i18n";
import type { OpenPullRequest, PullRequestFile } from "../types/wire";

export interface OpenPrsState {
  /** Live open GitHub pull requests for the current project. */
  prs: OpenPullRequest[];
  loading: boolean;
  error: string | null;
}

let state: OpenPrsState = { prs: [], loading: false, error: null };

const listeners = new Set<() => void>();

function emitChange(): void {
  for (const l of [...listeners]) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): OpenPrsState {
  return state;
}

export function getOpenPrsSnapshot(): OpenPrsState {
  return state;
}

export function useOpenPrs(): OpenPrsState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

// Invalidates in-flight requests so a slow response never overwrites newer state.
let requestSeq = 0;
// Throttles stale refreshes (review view mount/worktree change) without changing the snapshot shape.
let lastAttemptAt = 0;
export const OPEN_PRS_STALE_MS = 30_000;

/** Loads open GitHub pull requests for the current project via the backend `gh` bridge. */
export async function refreshOpenPrs(): Promise<void> {
  const seq = ++requestSeq;
  lastAttemptAt = Date.now();
  state = { ...state, loading: true, error: null };
  emitChange();
  try {
    const list = await listOpenPrs();
    if (seq !== requestSeq) return;
    state = {
      ...state,
      prs: Array.isArray(list) ? list : [],
      loading: false,
      error: null,
    };
  } catch (e) {
    if (seq !== requestSeq) return;
    state = {
      ...state,
      loading: false,
      error: errMsg(e),
    };
  }
  emitChange();
}

/**
 * Refreshes when the list was never loaded or is older than `maxAgeMs`. Safe to call
 * on mount / worktree change: skips while a request is already in flight, is throttled
 * so failures don't hammer `gh`, and never throws.
 */
export async function refreshOpenPrsIfStale(maxAgeMs = OPEN_PRS_STALE_MS): Promise<void> {
  if (state.loading) return;
  const now = Date.now();
  const age = maxAgeMs;
  if (lastAttemptAt > 0 && now - lastAttemptAt < age) return;
  await refreshOpenPrs();
}

/**
 * Refreshes open PRs on window focus / visibility / periodic sync. Skips while hidden,
 * already loading, or within a short cooldown so rapid focus events don't spam `gh`.
 */
export function refreshOpenPrsInBackground(): void {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  if (state.loading) return;
  const now = Date.now();
  if (lastAttemptAt > 0 && now - lastAttemptAt < 1_500) return;
  void refreshOpenPrs();
}

/** Drops the current list when the open project changes. */
export function resetOpenPrs(): void {
  ++requestSeq;
  lastAttemptAt = 0;
  state = { prs: [], loading: false, error: null };
  emitChange();
}

/* ==========================================================================
   Pure PR helpers (branch matching, state labels, time, diff totals)
   ========================================================================== */

export function normalizePrBranch(branch: string | null | undefined): string {
  return (branch ?? "").trim().replace(/^refs\/heads\//, "");
}

/** Finds the open PR whose head branch matches the given local branch. */
export function findOpenPrForBranch(
  prs: OpenPullRequest[] | null | undefined,
  branch: string | null | undefined,
): OpenPullRequest | null {
  const want = normalizePrBranch(branch);
  if (!want) return null;
  for (const pr of prs ?? []) {
    if (pr && normalizePrBranch(pr.headBranch) === want) return pr;
  }
  return null;
}

export type PrTone = "ok" | "warn" | "danger" | "muted";

/** Shared pill class for PR tone badges. */
export function prToneClass(tone: PrTone): string {
  if (tone === "ok") return "pill pill--ok";
  if (tone === "warn") return "pill pill--warn";
  if (tone === "danger") return "pill pill--danger";
  return "pill pill--muted";
}

export interface PrBadge {
  label: string;
  tone: PrTone;
}

function humanizePrState(raw: string): string {
  return raw.toLowerCase().replace(/[_-]+/g, " ");
}

/** Translated review-decision badge (Approved / Changes requested / Review required). */
export function prReviewDecisionBadge(value: string | null | undefined): PrBadge | null {
  const key = (value ?? "").trim().toUpperCase();
  if (!key) return null;
  if (key === "APPROVED") return { label: t("Approved"), tone: "ok" };
  if (key === "CHANGES_REQUESTED") return { label: t("Changes requested"), tone: "danger" };
  if (key === "REVIEW_REQUIRED") return { label: t("Review required"), tone: "warn" };
  return { label: humanizePrState(key), tone: "muted" };
}

/** Translated merge/checks state badge from GitHub's `mergeStateStatus`. */
export function prMergeStateBadge(value: string | null | undefined): PrBadge | null {
  const key = (value ?? "").trim().toUpperCase();
  if (!key) return null;
  switch (key) {
    case "CLEAN":
      return { label: t("Ready to merge"), tone: "ok" };
    case "BLOCKED":
      return { label: t("Blocked"), tone: "warn" };
    case "BEHIND":
      return { label: t("Behind base"), tone: "warn" };
    case "DIRTY":
      return { label: t("Has conflicts"), tone: "danger" };
    case "UNSTABLE":
      return { label: t("Checks failing"), tone: "danger" };
    case "PENDING":
    case "HAS_HOOKS":
      return { label: t("Checks pending"), tone: "warn" };
    case "DRAFT":
      return { label: t("Draft"), tone: "muted" };
    case "UNKNOWN":
      // GitHub reports UNKNOWN when mergeability is still being computed — show no badge.
      return null;
    default:
      return { label: humanizePrState(key), tone: "muted" };
  }
}

/** Most salient PR badge for compact chips: draft → review decision → merge state → "Open". */
export function prPrimaryBadge(pr: OpenPullRequest): PrBadge {
  if (pr.isDraft) return { label: t("Draft"), tone: "muted" };
  return (
    prReviewDecisionBadge(pr.reviewDecision) ??
    prMergeStateBadge(pr.mergeStateStatus) ?? { label: t("Open PR"), tone: "muted" }
  );
}

/** Relative "updated" label for a PR's ISO timestamp; falls back to the raw string. */
export function formatPrUpdatedAt(
  updatedAt: string | null | undefined,
  now: number = Date.now(),
): string {
  const raw = (updatedAt ?? "").trim();
  if (!raw) return "";
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw;
  return formatRelativeTime(ms, now);
}

/** Sums additions/deletions across a PR's changed files. */
export function prDiffTotals(files: PullRequestFile[] | null | undefined): {
  files: number;
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  const list = Array.isArray(files) ? files : [];
  for (const f of list) {
    additions += Number.isFinite(f?.additions) ? f.additions : 0;
    deletions += Number.isFinite(f?.deletions) ? f.deletions : 0;
  }
  return { files: list.length, additions, deletions };
}
