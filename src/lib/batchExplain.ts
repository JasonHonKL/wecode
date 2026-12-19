// Module-level store for the one-click "Explain all functions" batch job.
// Runs sequentially through unexplained symbols via the persistent brief run store,
// so progress survives view changes and unmounts.

import { useSyncExternalStore } from "react";
import { detectAgents, getBriefCoverage } from "./ipc";
import { getModelForAgent, getSettingsSnapshot, getUiLanguage } from "./appSettings";
import { briefRunKey, cancelBriefRun, ensureBriefRun } from "./briefRuns";
import { errMsg } from "./format";
import { t } from "../i18n";
import type { AgentId, AgentInfo, BriefCoverage, LanguageSetting } from "../types/wire";

export type BatchExplainPhase = "idle" | "running" | "done" | "stopped" | "error";

export interface BatchExplainFailure {
  id: string;
  name: string;
  filePath: string;
  error: string;
}

export interface BatchExplainState {
  phase: BatchExplainPhase;
  total: number;
  explained: number;
  doneInRun: number;
  currentId: string | null;
  currentName: string | null;
  failures: BatchExplainFailure[];
  error: string | null;
  startedAt: number | null;
}

const INITIAL_STATE: BatchExplainState = {
  phase: "idle",
  total: 0,
  explained: 0,
  doneInRun: 0,
  currentId: null,
  currentName: null,
  failures: [],
  error: null,
  startedAt: null,
};

let state: BatchExplainState = INITIAL_STATE;
const listeners = new Set<() => void>();
let runningRef = false;
let cancelRequestedRef = false;
let currentIdRef: string | null = null;
let batchLanguageRef: LanguageSetting = "en";

export function getBatchExplainState(): BatchExplainState {
  return state;
}

export function subscribeBatchExplain(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function patchState(updater: (prev: BatchExplainState) => Partial<BatchExplainState>): void {
  const patch = updater(state);
  state = { ...state, ...patch };
  for (const listener of [...listeners]) listener();
}

type AgentPick =
  | { ok: true; agent: AgentId; model: string | null }
  | { ok: false; error: string };

async function resolveBatchAgent(): Promise<AgentPick> {
  let agents: AgentInfo[];
  try {
    const list = await detectAgents();
    agents = Array.isArray(list) ? list : [];
  } catch (e) {
    return { ok: false, error: errMsg(e) };
  }
  const installed = agents.filter((a) => a && a.installed);
  const pref = getSettingsSnapshot().defaultAgent ?? null;
  const picked =
    (pref ? installed.find((a) => a.id === pref) : undefined) ?? installed[0] ?? null;
  if (!picked) {
    return {
      ok: false,
      error: t("No coding-agent CLI found — install Claude Code, Codex, or opencode."),
    };
  }
  return { ok: true, agent: picked.id, model: getModelForAgent(picked.id) };
}

function candidateName(c: {
  id: string;
  name?: string | null;
  qualifiedName?: string | null;
  filePath?: string | null;
}): string {
  return c.name || c.qualifiedName || c.filePath || c.id;
}

function recordSuccess(id: string): void {
  patchState((prev) => ({
    doneInRun: prev.doneInRun + 1,
    explained: prev.total > 0 ? Math.min(prev.total, prev.explained + 1) : prev.explained + 1,
    failures: prev.failures.some((f) => f.id === id)
      ? prev.failures.filter((f) => f.id !== id)
      : prev.failures,
  }));
}

function addFailure(id: string, name: string, filePath: string, error: string): void {
  const failure: BatchExplainFailure = { id, name, filePath, error };
  patchState((prev) => ({
    failures: prev.failures.some((f) => f.id === id)
      ? prev.failures.map((f) => (f.id === id ? failure : f))
      : [...prev.failures, failure],
  }));
}

/** Starts explaining all unexplained functions/methods/classes/interfaces sequentially. */
export async function startBatchExplain(): Promise<void> {
  if (runningRef) return;
  runningRef = true;
  cancelRequestedRef = false;
  currentIdRef = null;
  const language = getUiLanguage();
  batchLanguageRef = language;

  try {
    const pick = await resolveBatchAgent();
    if (!pick.ok) {
      patchState(() => ({
        phase: "error",
        error: pick.error,
        currentId: null,
        currentName: null,
      }));
      return;
    }
    const { agent, model } = pick;

    patchState(() => ({
      phase: "running",
      doneInRun: 0,
      failures: [],
      error: null,
      currentId: null,
      currentName: null,
      startedAt: Date.now(),
    }));

    let cov: BriefCoverage;
    try {
      cov = await getBriefCoverage(200);
    } catch (e) {
      throw new Error(errMsg(e));
    }
    if (cancelRequestedRef) {
      patchState(() => ({ phase: "stopped", currentId: null, currentName: null, error: null }));
      return;
    }

    patchState(() => ({
      total: Number.isFinite(cov.total) ? cov.total : 0,
      explained: Number.isFinite(cov.explained) ? cov.explained : 0,
    }));

    let consecutiveFailures = 0;
    let lastFailureMessage = "";

    while (!cancelRequestedRef) {
      const remaining = Array.isArray(cov.candidates) ? cov.candidates : [];
      if (remaining.length === 0) break;
      const prevExplained = Number.isFinite(cov.explained) ? cov.explained : 0;

      for (const c of remaining) {
        if (cancelRequestedRef) break;
        currentIdRef = c.id;
        patchState(() => ({ currentId: c.id, currentName: candidateName(c) }));
        const result = await ensureBriefRun({
          targetKind: "node",
          targetId: c.id,
          agent,
          model,
          language,
          force: false,
        });
        if (cancelRequestedRef) break;
        if (result.ok) {
          consecutiveFailures = 0;
          recordSuccess(c.id);
        } else if (result.cancelled) {
          // Someone stopped the current run from the inspector; stop the batch too.
          cancelRequestedRef = true;
          break;
        } else {
          consecutiveFailures += 1;
          lastFailureMessage = result.error || t("The agent run failed.");
          addFailure(c.id, candidateName(c), c.filePath || "", lastFailureMessage);
          if (consecutiveFailures >= 5) {
            throw new Error(lastFailureMessage || t("Too many consecutive failures."));
          }
        }
      }
      if (cancelRequestedRef) break;

      // List exhausted: refresh coverage and continue only if progress was made.
      let next: BriefCoverage;
      try {
        next = await getBriefCoverage(200);
      } catch (e) {
        throw new Error(errMsg(e));
      }
      if (cancelRequestedRef) break;
      const nextCandidates = Array.isArray(next.candidates) ? next.candidates : [];
      const nextTotal = Number.isFinite(next.total) ? next.total : 0;
      const nextExplained = Number.isFinite(next.explained) ? next.explained : 0;
      patchState(() => ({ total: nextTotal, explained: nextExplained }));
      if (nextCandidates.length === 0 || nextExplained >= nextTotal) break;
      if (nextExplained <= prevExplained) {
        throw new Error(
          lastFailureMessage || t("No new explanations were saved — stopping the batch."),
        );
      }
      cov = next;
    }

    patchState(() => ({
      phase: cancelRequestedRef ? "stopped" : "done",
      currentId: null,
      currentName: null,
      error: null,
    }));
  } catch (e) {
    if (cancelRequestedRef) {
      patchState(() => ({ phase: "stopped", currentId: null, currentName: null, error: null }));
    } else {
      patchState(() => ({
        phase: "error",
        error: errMsg(e),
        currentId: null,
        currentName: null,
      }));
    }
  } finally {
    currentIdRef = null;
    runningRef = false;
  }
}

/** Stops the batch and cancels the currently running brief (other runs are untouched). */
export function cancelBatchExplain(): void {
  if (!runningRef) return;
  cancelRequestedRef = true;
  const id = currentIdRef;
  if (id) cancelBriefRun(briefRunKey("node", id, batchLanguageRef));
}

/** Retries only the failed targets from the last batch. */
export async function retryFailedExplain(): Promise<void> {
  if (runningRef) return;
  const failed = state.failures.slice();
  if (failed.length === 0) return;
  runningRef = true;
  cancelRequestedRef = false;
  currentIdRef = null;
  const language = getUiLanguage();
  batchLanguageRef = language;

  try {
    const pick = await resolveBatchAgent();
    if (!pick.ok) {
      patchState(() => ({
        phase: "error",
        error: pick.error,
        currentId: null,
        currentName: null,
      }));
      return;
    }
    const { agent, model } = pick;

    patchState(() => ({
      phase: "running",
      doneInRun: 0,
      failures: [],
      error: null,
      currentId: null,
      currentName: null,
      startedAt: Date.now(),
    }));

    let consecutiveFailures = 0;
    let lastFailureMessage = "";
    let successes = 0;

    try {
      for (const f of failed) {
        if (cancelRequestedRef) break;
        currentIdRef = f.id;
        patchState(() => ({ currentId: f.id, currentName: f.name || f.id }));
        const result = await ensureBriefRun({
          targetKind: "node",
          targetId: f.id,
          agent,
          model,
          language,
          force: false,
        });
        if (cancelRequestedRef) break;
        if (result.ok) {
          consecutiveFailures = 0;
          successes += 1;
          recordSuccess(f.id);
        } else if (result.cancelled) {
          cancelRequestedRef = true;
          break;
        } else {
          consecutiveFailures += 1;
          lastFailureMessage = result.error || t("The agent run failed.");
          addFailure(f.id, f.name || f.id, f.filePath || "", lastFailureMessage);
          if (consecutiveFailures >= 5) {
            throw new Error(lastFailureMessage || t("Too many consecutive failures."));
          }
        }
      }
    } catch (e) {
      if (cancelRequestedRef) {
        patchState(() => ({ phase: "stopped", currentId: null, currentName: null, error: null }));
      } else {
        patchState(() => ({
          phase: "error",
          error: errMsg(e),
          currentId: null,
          currentName: null,
        }));
      }
      return;
    }

    if (cancelRequestedRef) {
      patchState(() => ({ phase: "stopped", currentId: null, currentName: null, error: null }));
      return;
    }

    if (successes > 0) {
      try {
        const cov = await getBriefCoverage(1);
        if (!cancelRequestedRef) {
          patchState((prev) => ({
            total: Number.isFinite(cov.total) ? cov.total : prev.total,
            explained: Number.isFinite(cov.explained) ? cov.explained : prev.explained,
          }));
        }
      } catch {
        // Coverage refresh is best-effort for retries.
      }
    }
    if (cancelRequestedRef) {
      patchState(() => ({ phase: "stopped", currentId: null, currentName: null, error: null }));
      return;
    }
    patchState(() => ({ phase: "done", currentId: null, currentName: null, error: null }));
  } finally {
    currentIdRef = null;
    runningRef = false;
  }
}

/** Clears a batch error (e.g. "no agent" or coverage failure) back to idle. */
export function dismissBatchExplainError(): void {
  if (state.phase !== "error") return;
  patchState(() => ({ phase: "idle", error: null }));
}

export function useBatchExplain() {
  const snapshot = useSyncExternalStore(
    subscribeBatchExplain,
    getBatchExplainState,
    getBatchExplainState,
  );
  return {
    ...snapshot,
    startBatchExplain,
    cancelBatchExplain,
    retryFailedExplain,
    dismissBatchError: dismissBatchExplainError,
  };
}
