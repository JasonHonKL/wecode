// Module-level store for the Agents view (Manager/worker runs). Survives tab switches.
// One lazy global `agent:event` listener keeps runs + live logs in sync across views.

import { useSyncExternalStore } from "react";
import { errMsg, genRequestId } from "./format";
import {
  cancelExplain,
  getAgentRunLog,
  getReviewDiff,
  listAgentRuns,
  onAgentEvent,
  startAgentRun,
  stopAgentRun,
  validateReview,
} from "./ipc";
import type {
  AgentEvent,
  AgentId,
  AgentRun,
  AgentRunStatus,
  LanguageSetting,
  ReviewValidation,
  StartAgentRunRequest,
} from "../types/wire";

export const MAX_RUN_LOG_CHARS = 20_000;

export interface AgentDiffState {
  loading: boolean;
  error: string | null;
  stats: { files: number; additions: number; deletions: number } | null;
}

export interface AgentValidationState {
  loading: boolean;
  error: string | null;
  result: ReviewValidation | null;
  /** In-flight validate_review request id (for cancelExplain). */
  requestId?: string | null;
}

export interface AgentsSnapshot {
  runs: AgentRun[];
  /** Live/loaded log text keyed by run id; missing means not loaded yet. */
  logs: Record<string, string>;
  diffs: Record<string, AgentDiffState>;
  validations: Record<string, AgentValidationState>;
  loading: boolean;
  loaded: boolean;
  error: string | null;
}

const EMPTY_SNAPSHOT: AgentsSnapshot = {
  runs: [],
  logs: {},
  diffs: {},
  validations: {},
  loading: false,
  loaded: false,
  error: null,
};

let snapshot: AgentsSnapshot = EMPTY_SNAPSHOT;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

function patch(partial: Partial<AgentsSnapshot>): void {
  snapshot = { ...snapshot, ...partial };
  emit();
}

export function subscribeAgents(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getAgentsSnapshot(): AgentsSnapshot {
  return snapshot;
}

/** React hook subscribing to the agents store. */
export function useAgentsStore(): AgentsSnapshot {
  return useSyncExternalStore(subscribeAgents, getAgentsSnapshot, getAgentsSnapshot);
}

export function isActiveRunStatus(status: AgentRunStatus): boolean {
  return status === "running" || status === "queued";
}

function isTerminalStatus(status: AgentRunStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

/** Running/queued first, then newest createdAt first. */
export function sortAgentRuns(runs: AgentRun[]): AgentRun[] {
  return [...runs].sort((a, b) => {
    const aa = isActiveRunStatus(a.status) ? 0 : 1;
    const ba = isActiveRunStatus(b.status) ? 0 : 1;
    return aa - ba || (b.createdAt ?? 0) - (a.createdAt ?? 0) || a.id.localeCompare(b.id);
  });
}

/** Translation key for a run status label; wrap with t() in components. */
export function runStatusKey(status: AgentRunStatus | string | null | undefined): string {
  switch (status) {
    case "running":
      return "Working";
    case "queued":
      return "Queued";
    case "succeeded":
      return "Done";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Stopped";
    default:
      return "Queued";
  }
}

export function capRunLog(text: string, max = MAX_RUN_LOG_CHARS): string {
  if (!text) return "";
  if (text.length <= max) return text;
  return text.slice(text.length - max);
}

/** Deterministic short hash for localStorage keys (manager conversation). */
export function hashAgentsKey(input: string): string {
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

/* ------------------------------- event stream ------------------------------ */

let listenerStarted = false;

function ensureAgentListener(): void {
  if (listenerStarted || typeof window === "undefined") return;
  listenerStarted = true;
  onAgentEvent((ev) => applyAgentEvent(ev)).catch(() => {
    // Event bridge unavailable (plain browser preview) — promises still settle.
    listenerStarted = false;
  });
}

function upsertRun(run: AgentRun): void {
  if (!run || !run.id) return;
  const existing = snapshot.runs.find((r) => r.id === run.id);
  const merged: AgentRun = existing ? { ...existing, ...run } : run;
  const next = existing
    ? snapshot.runs.map((r) => (r.id === run.id ? merged : r))
    : [...snapshot.runs, merged];
  patch({ runs: sortAgentRuns(next), loaded: true });
}

function appendLogChunk(runId: string, delta: string): void {
  if (!runId || !delta) return;
  const current = snapshot.logs[runId] ?? "";
  patch({ logs: { ...snapshot.logs, [runId]: capRunLog(current + delta) } });
}

export function applyAgentEvent(ev: AgentEvent | null | undefined): void {
  if (!ev || !ev.runId) return;
  if (ev.run) upsertRun(ev.run);
  if (ev.type === "chunk") {
    if (ev.delta) appendLogChunk(ev.runId, ev.delta);
    return;
  }
  if (ev.type === "status") {
    // Some backends only send status text; create a placeholder run only if unknown.
    return;
  }
  if (ev.type === "done" || ev.type === "error") {
    if (!ev.run) {
      // No final run payload — reconcile via list.
      void refreshRuns();
      return;
    }
    const existing = snapshot.runs.find((r) => r.id === ev.runId);
    if (existing && !isTerminalStatus(ev.run.status) && ev.type === "error") {
      upsertRun({ ...ev.run, status: "failed" });
    }
    // Clear loading validation for finished runs (any in-flight result settles normally).
  }
}

/* --------------------------------- actions -------------------------------- */

let refreshSeq = 0;
let refreshInFlight: Promise<void> | null = null;

/** Fetch persisted runs and reconcile with live state. */
export function refreshRuns(): Promise<void> {
  ensureAgentListener();
  if (refreshInFlight) return refreshInFlight;
  const seq = ++refreshSeq;
  patch({ loading: true, error: null });
  refreshInFlight = (async () => {
    try {
      const list = await listAgentRuns();
      if (seq !== refreshSeq) return;
      const fetched = Array.isArray(list) ? list.filter((r) => r && r.id) : [];
      const localById = new Map(snapshot.runs.map((r) => [r.id, r]));
      const merged = fetched.map((run) => {
        const local = localById.get(run.id);
        if (!local) return run;
        // A local terminal state is newer than a stale "running" list snapshot.
        if (isTerminalStatus(local.status) && !isTerminalStatus(run.status)) return local;
        return { ...local, ...run };
      });
      patch({ runs: sortAgentRuns(merged), loading: false, loaded: true, error: null });
    } catch (e) {
      if (seq !== refreshSeq) return;
      patch({ loading: false, loaded: true, error: errMsg(e) });
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

export async function startRun(request: StartAgentRunRequest): Promise<AgentRun> {
  ensureAgentListener();
  const run = await startAgentRun(request);
  if (run && run.id) upsertRun(run);
  return run;
}

export async function stopRun(runId: string): Promise<void> {
  const existing = snapshot.runs.find((r) => r.id === runId);
  const wasActive = Boolean(existing && isActiveRunStatus(existing.status));
  if (existing && wasActive) {
    // Optimistic stop so the card settles immediately; event/list reconciles.
    upsertRun({
      ...existing,
      status: "cancelled",
      finishedAt: existing.finishedAt ?? Date.now(),
      error: existing.error ?? null,
    });
  }
  try {
    await stopAgentRun(runId);
  } catch (e) {
    if (existing && wasActive) upsertRun(existing);
    throw e;
  }
  void refreshRuns();
}

const logLoads = new Map<string, Promise<void>>();

/** Fetch the persisted log tail and merge it with any live chunks already received. */
export function loadLog(runId: string): Promise<void> {
  if (!runId) return Promise.resolve();
  const inFlight = logLoads.get(runId);
  if (inFlight) return inFlight;
  const req = (async () => {
    try {
      const fetchedRaw = await getAgentRunLog(runId, MAX_RUN_LOG_CHARS);
      const fetched = typeof fetchedRaw === "string" ? fetchedRaw : "";
      const current = snapshot.logs[runId];
      if (current === undefined) {
        patch({ logs: { ...snapshot.logs, [runId]: capRunLog(fetched) } });
      } else {
        let merged: string;
        if (fetched.startsWith(current)) merged = fetched;
        else if (current.startsWith(fetched)) merged = current;
        else merged = fetched.length >= current.length ? fetched : current;
        patch({ logs: { ...snapshot.logs, [runId]: capRunLog(merged) } });
      }
    } catch {
      // Keep live text if any; mark loaded with empty text so the UI stops spinning forever.
      if (snapshot.logs[runId] === undefined) {
        patch({ logs: { ...snapshot.logs, [runId]: "" } });
      }
    } finally {
      logLoads.delete(runId);
    }
  })();
  logLoads.set(runId, req);
  return req;
}

const diffLoads = new Set<string>();

/** Load changed-file stats for a finished run (from getReviewDiff). */
export async function loadDiffStats(run: AgentRun, force = false): Promise<void> {
  if (!run?.id || !run.worktreePath) return;
  const current = snapshot.diffs[run.id];
  if (!force && current && (current.loading || current.stats || current.error)) return;
  if (diffLoads.has(run.id)) return;
  diffLoads.add(run.id);
  patch({
    diffs: {
      ...snapshot.diffs,
      [run.id]: {
        loading: true,
        error: null,
        stats: current?.stats ?? null,
      },
    },
  });
  try {
    const payload = await getReviewDiff(run.worktreePath);
    const list = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.files)
        ? payload.files
        : [];
    let additions = 0;
    let deletions = 0;
    for (const f of list) {
      additions += Number.isFinite(f.additions) ? f.additions : 0;
      deletions += Number.isFinite(f.deletions) ? f.deletions : 0;
    }
    patch({
      diffs: {
        ...snapshot.diffs,
        [run.id]: {
          loading: false,
          error: null,
          stats: { files: list.length, additions, deletions },
        },
      },
    });
  } catch (e) {
    patch({
      diffs: {
        ...snapshot.diffs,
        [run.id]: {
          loading: false,
          error: errMsg(e),
          stats: current?.stats ?? null,
        },
      },
    });
  } finally {
    diffLoads.delete(run.id);
  }
}

export interface RunChecksOptions {
  agent: AgentId;
  model?: string | null;
  language?: LanguageSetting | null;
}

/** Ask the local agent to check this run's worktree against the project's rules. */
export async function runChecks(runId: string, opts: RunChecksOptions): Promise<void> {
  const run = snapshot.runs.find((r) => r.id === runId);
  if (!run || !opts?.agent) return;
  if (snapshot.validations[runId]?.loading) return;
  const requestId = genRequestId();
  patch({
    validations: {
      ...snapshot.validations,
      [runId]: { loading: true, error: null, result: null, requestId },
    },
  });
  try {
    const result = await validateReview({
      requestId,
      worktreePath: run.worktreePath,
      agent: opts.agent,
      model: opts.model ?? null,
      language: opts.language ?? null,
    });
    patch({
      validations: {
        ...snapshot.validations,
        [runId]: { loading: false, error: null, result: result ?? null, requestId: null },
      },
    });
  } catch (e) {
    // Keep the cancelled state quiet if the user cancelled the request.
    if (snapshot.validations[runId]?.requestId !== requestId) return;
    patch({
      validations: {
        ...snapshot.validations,
        [runId]: { loading: false, error: errMsg(e), result: null, requestId: null },
      },
    });
  }
}

/** Cancel an in-flight Run checks request for a run. */
export function cancelChecks(runId: string): void {
  const state = snapshot.validations[runId];
  if (!state?.loading) return;
  const requestId = state.requestId ?? null;
  if (requestId) void cancelExplain(requestId).catch(() => {});
  patch({
    validations: {
      ...snapshot.validations,
      [runId]: { loading: false, error: null, result: state.result ?? null, requestId: null },
    },
  });
}

/** Ensure the global event listener is attached (used by views/tests). */
export function ensureAgentsConnected(): void {
  ensureAgentListener();
}
