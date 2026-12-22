// Module-level Review session state so leaving the Review tab (e.g. opening a
// neighbor in Symbol view or the full graph) and returning restores the same
// worktree, focused change, Focus/All mode, overview cache and explanation batch.

import { useSyncExternalStore } from "react";
import { genRequestId } from "./format";
import { cancelExplain, explainChange, getChangeAnnotation } from "./ipc";
import type {
  AgentId,
  AnnotationRecord,
  LanguageSetting,
  ReviewOverviewPayload,
} from "../types/wire";

export interface ReviewBatchFailed {
  symbolId: string;
  name: string;
}

export interface ReviewBatchState {
  worktreePath: string;
  /** Effective base ref used for this batch (null = auto-detected). */
  baseBranch: string | null;
  status: "running" | "done";
  total: number;
  processed: number;
  explained: number;
  skipped: number;
  failed: ReviewBatchFailed[];
  currentName: string | null;
  currentSymbolId: string | null;
  cancelled: boolean;
}

export interface ReviewAnnotationEvent {
  symbolId: string;
  record: AnnotationRecord;
  tick: number;
}

export interface ReviewSessionSnapshot {
  worktreePath: string | null;
  /** Explicit base branch selected for the active worktree (null = auto-detect). */
  baseBranch: string | null;
  focus: { path: string; id: string } | null;
  graphMode: "focus" | "all";
  /** Whether the change map graph section is collapsed (restored across tab switches). */
  graphCollapsed: boolean;
  explainedWorktreePath: string | null;
  explainedIds: Set<string>;
  batch: ReviewBatchState | null;
  lastAnnotation: ReviewAnnotationEvent | null;
}

const EMPTY_IDS = new Set<string>();

let snapshot: ReviewSessionSnapshot = {
  worktreePath: null,
  baseBranch: null,
  focus: null,
  graphMode: "focus",
  graphCollapsed: false,
  explainedWorktreePath: null,
  explainedIds: EMPTY_IDS,
  batch: null,
  lastAnnotation: null,
};

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

function patch(partial: Partial<ReviewSessionSnapshot>): void {
  snapshot = { ...snapshot, ...partial };
  emit();
}

export function subscribeReviewSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getReviewSessionSnapshot(): ReviewSessionSnapshot {
  return snapshot;
}

export function useReviewSession(): ReviewSessionSnapshot {
  return useSyncExternalStore(subscribeReviewSession, getReviewSessionSnapshot, getReviewSessionSnapshot);
}

/* ----------------------------- persisted fields ---------------------------- */

export function rememberReviewWorktree(worktreePath: string | null): void {
  if (snapshot.worktreePath === worktreePath) return;
  // Switching worktrees (or clearing) drops scoped batch/explanation state.
  cancelBatchInternal();
  batchSeq += 1;
  batchCancelled = true;
  activeBatchRequestId = null;
  snapshot = {
    ...snapshot,
    worktreePath,
    baseBranch: null,
    focus: worktreePath && snapshot.focus?.path === worktreePath ? snapshot.focus : null,
    graphMode: "focus",
    graphCollapsed: false,
    explainedWorktreePath: worktreePath,
    explainedIds: EMPTY_IDS,
    batch: null,
    lastAnnotation: null,
  };
  emit();
}

export function rememberReviewBaseBranch(baseBranch: string | null): void {
  if (snapshot.baseBranch === baseBranch) return;
  patch({ baseBranch });
}

export function rememberReviewFocus(focus: { path: string; id: string } | null): void {
  const cur = snapshot.focus;
  if (cur === focus) return;
  if (cur && focus && cur.path === focus.path && cur.id === focus.id) return;
  if (!cur && !focus) return;
  patch({ focus });
}

export function rememberReviewGraphMode(mode: "focus" | "all"): void {
  if (snapshot.graphMode === mode) return;
  patch({ graphMode: mode });
}

export function rememberReviewGraphCollapsed(collapsed: boolean): void {
  if (snapshot.graphCollapsed === collapsed) return;
  patch({ graphCollapsed: collapsed });
}

/* ------------------------------- overview cache ----------------------------- */

const MAX_CACHED_OVERVIEWS = 8;
const overviewCache = new Map<string, ReviewOverviewPayload>();

function overviewCacheKey(worktreePath: string, baseBranch?: string | null): string {
  return `${worktreePath}\u0000${baseBranch ?? ""}`;
}

export function getCachedReviewOverview(
  worktreePath: string,
  baseBranch?: string | null,
): ReviewOverviewPayload | null {
  return overviewCache.get(overviewCacheKey(worktreePath, baseBranch)) ?? null;
}

export function cacheReviewOverview(
  worktreePath: string,
  overview: ReviewOverviewPayload,
  baseBranch?: string | null,
): void {
  if (!worktreePath) return;
  const key = overviewCacheKey(worktreePath, baseBranch);
  if (overviewCache.has(key)) overviewCache.delete(key);
  overviewCache.set(key, overview);
  while (overviewCache.size > MAX_CACHED_OVERVIEWS) {
    const oldest = overviewCache.keys().next().value;
    if (oldest === undefined) break;
    overviewCache.delete(oldest);
  }
}

export function invalidateReviewOverviewCache(worktreePath?: string | null): void {
  if (!worktreePath) {
    overviewCache.clear();
    return;
  }
  const prefix = `${worktreePath}\u0000`;
  for (const key of [...overviewCache.keys()]) {
    if (key.startsWith(prefix)) overviewCache.delete(key);
  }
}

/* ------------------------------ scroll position ----------------------------- */

const scrollPositions = new Map<string, number>();

export function rememberReviewScroll(worktreePath: string, top: number): void {
  if (!worktreePath) return;
  scrollPositions.set(worktreePath, Math.max(0, top));
}

export function getReviewScroll(worktreePath: string): number {
  return scrollPositions.get(worktreePath) ?? 0;
}

/* ---------------------------- explanations / batch -------------------------- */

let annotationTick = 0;
let batchSeq = 0;
let batchCancelled = false;
let activeBatchRequestId: string | null = null;

function bumpAnnotation(
  worktreePath: string,
  symbolId: string,
  record: AnnotationRecord,
  seq?: number,
): void {
  if (seq !== undefined && seq !== batchSeq) return;
  if (snapshot.worktreePath !== worktreePath) return;
  annotationTick += 1;
  let nextIds = snapshot.explainedIds;
  if (record?.fresh && !nextIds.has(symbolId)) {
    nextIds = new Set(nextIds);
    nextIds.add(symbolId);
  }
  patch({
    explainedWorktreePath: worktreePath,
    explainedIds: nextIds,
    lastAnnotation: { symbolId, record, tick: annotationTick },
  });
}

/** Record an annotation discovered outside the batch (e.g. focused detail load). */
export function recordReviewAnnotation(symbolId: string, record: AnnotationRecord): void {
  if (!record || !snapshot.worktreePath) return;
  bumpAnnotation(snapshot.worktreePath, symbolId, record);
}

function cancelBatchInternal(): void {
  if (!snapshot.batch || snapshot.batch.status !== "running") return;
  batchCancelled = true;
  batchSeq += 1;
  const id = activeBatchRequestId;
  activeBatchRequestId = null;
  if (id) void cancelExplain(id).catch(() => {});
  patch({
    batch: {
      ...snapshot.batch,
      status: "done",
      cancelled: true,
      currentName: null,
      currentSymbolId: null,
    },
  });
}

/** Cancel the in-flight Explain all changes batch (keeps partial results). */
export function cancelReviewBatch(): void {
  cancelBatchInternal();
}

/** Dismiss a finished batch summary banner. */
export function dismissReviewBatch(): void {
  if (!snapshot.batch || snapshot.batch.status === "running") return;
  patch({ batch: null });
}

export interface ReviewBatchTarget {
  id: string;
  name: string;
}

export interface RunReviewBatchArgs {
  worktreePath: string;
  baseBranch?: string | null;
  targets: ReviewBatchTarget[];
  agent: AgentId;
  model?: string | null;
  language?: LanguageSetting | null;
}

/** Run Explain all changes in the background so it survives leaving the Review tab. */
export async function runReviewBatch({
  worktreePath,
  baseBranch = null,
  targets,
  agent,
  model = null,
  language = null,
}: RunReviewBatchArgs): Promise<void> {
  if (!worktreePath || targets.length === 0) return;
  if (snapshot.batch?.status === "running") {
    if (snapshot.batch.worktreePath === worktreePath) return;
    cancelBatchInternal();
  }
  if (snapshot.worktreePath !== worktreePath) return;

  const seq = ++batchSeq;
  batchCancelled = false;
  activeBatchRequestId = null;

  const initialBatch: ReviewBatchState = {
    worktreePath,
    baseBranch,
    status: "running",
    total: targets.length,
    processed: 0,
    explained: 0,
    skipped: 0,
    failed: [],
    currentName: targets[0]?.name ?? null,
    currentSymbolId: targets[0]?.id ?? null,
    cancelled: false,
  };
  patch({
    batch: initialBatch,
    explainedWorktreePath: worktreePath,
    explainedIds:
      snapshot.explainedWorktreePath === worktreePath ? snapshot.explainedIds : EMPTY_IDS,
    lastAnnotation: null,
  });

  let processed = 0;
  let explained = 0;
  let skipped = 0;
  const failures: ReviewBatchFailed[] = [];

  const isStale = () =>
    seq !== batchSeq || batchCancelled || snapshot.worktreePath !== worktreePath;
  const updateBatch = (partial: Partial<ReviewBatchState>): void => {
    if (isStale() || !snapshot.batch || snapshot.batch.worktreePath !== worktreePath) return;
    patch({ batch: { ...snapshot.batch, ...partial } });
  };

  for (const target of targets) {
    if (isStale()) break;
    const symbolId = target.id;
    let needExplain = true;
    try {
      const cached = await getChangeAnnotation(worktreePath, symbolId, language, baseBranch);
      if (isStale()) break;
      if (cached && cached.fresh) {
        skipped += 1;
        needExplain = false;
        bumpAnnotation(worktreePath, symbolId, cached, seq);
      }
    } catch {
      // Cache lookup failed — fall through and generate a fresh explanation.
    }
    if (needExplain) {
      if (isStale()) break;
      const requestId = genRequestId();
      activeBatchRequestId = requestId;
      updateBatch({ currentName: target.name, currentSymbolId: symbolId });
      try {
        const rec = await explainChange({
          requestId,
          worktreePath,
          symbolId,
          agent,
          model,
          language,
          baseBranch,
          force: false,
        });
        if (isStale()) break;
        explained += 1;
        bumpAnnotation(worktreePath, symbolId, rec, seq);
      } catch {
        if (isStale()) break;
        failures.push({ symbolId, name: target.name });
      } finally {
        if (activeBatchRequestId === requestId) activeBatchRequestId = null;
      }
    }
    processed += 1;
    updateBatch({ processed, explained, skipped, failed: [...failures] });
  }

  if (seq === batchSeq && snapshot.batch && snapshot.batch.worktreePath === worktreePath) {
    patch({
      batch: {
        ...snapshot.batch,
        status: "done",
        processed,
        explained,
        skipped,
        failed: [...failures],
        currentName: null,
        currentSymbolId: null,
        cancelled: batchCancelled || seq !== batchSeq,
      },
    });
  }
}

/** Drop base-dependent derived state (overview explanations, batch, hooks) after a base change. */
export function resetReviewBaseState(): void {
  cancelBatchInternal();
  batchSeq += 1;
  batchCancelled = true;
  activeBatchRequestId = null;
  patch({
    explainedWorktreePath: snapshot.worktreePath,
    explainedIds: EMPTY_IDS,
    batch: null,
    lastAnnotation: null,
  });
}

/** Clear all preserved Review state (project switch, reindex reset). */
export function resetReviewSession(): void {
  batchCancelled = true;
  batchSeq += 1;
  const id = activeBatchRequestId;
  activeBatchRequestId = null;
  if (id) void cancelExplain(id).catch(() => {});
  overviewCache.clear();
  scrollPositions.clear();
  snapshot = {
    worktreePath: null,
    baseBranch: null,
    focus: null,
    graphMode: "focus",
    graphCollapsed: false,
    explainedWorktreePath: null,
    explainedIds: EMPTY_IDS,
    batch: null,
    lastAnnotation: null,
  };
  emit();
}
