// Module-level store for Brief (Explain) runs.
// Runs live outside React and keep streaming when BriefPanel unmounts or the user
// selects another node. One lazy global explain:event listener routes events by requestId.

import { cancelExplain, explainTarget, onExplainEvent } from "./ipc";
import { agentDisplayName, errMsg, genRequestId } from "./format";
import { setBriefPresence } from "./caches";
import { getUiLanguage } from "./appSettings";
import { t } from "../i18n";
import type {
  AgentId,
  AnnotationRecord,
  ExplainEvent,
  LanguageSetting,
  TargetKind,
} from "../types/wire";

const MAX_STREAM_CHARS = 20_000;

export interface BriefRunState {
  requestId: string;
  status: string;
  startedAt: number;
  running: boolean;
  cancelled: boolean;
  error: string | null;
  record: AnnotationRecord | null;
  stream: string;
  lastRunAt: number;
  /** Output language this run/record was generated for ("en" | "zh"). */
  language: LanguageSetting;
}

export interface BriefRunOptions {
  targetKind: TargetKind;
  targetId: string;
  agent: AgentId;
  model?: string | null;
  language?: LanguageSetting | null;
  force?: boolean;
}

export interface BriefRunResult {
  ok: boolean;
  record?: AnnotationRecord;
  error?: string;
  cancelled?: boolean;
}

interface RunEntry {
  key: string;
  requestId: string;
  targetKind: TargetKind;
  targetId: string;
  language: LanguageSetting;
  cancelled: boolean;
  settled: boolean;
  promise: Promise<BriefRunResult>;
  resolve: (result: BriefRunResult) => void;
}

const states = new Map<string, BriefRunState>();
const listenersByKey = new Map<string, Set<() => void>>();
const runningByKey = new Map<string, RunEntry>();
const latestByKey = new Map<string, RunEntry>();
const entriesByRequestId = new Map<string, RunEntry>();

let explainListenerReady = false;
let explainListenerPromise: Promise<void> | null = null;

export function briefRunKey(
  targetKind: TargetKind,
  targetId: string,
  language?: LanguageSetting | null,
): string {
  const lang = language === "en" || language === "zh" ? language : getUiLanguage();
  return `${targetKind}:${targetId}:${lang}`;
}

export function getBriefRunState(key: string): BriefRunState | undefined {
  return states.get(key);
}

export function subscribeBriefRun(key: string, listener: () => void): () => void {
  let set = listenersByKey.get(key);
  if (!set) {
    set = new Set();
    listenersByKey.set(key, set);
  }
  set.add(listener);
  return () => {
    const current = listenersByKey.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listenersByKey.delete(key);
  };
}

function notifyKey(key: string): void {
  const set = listenersByKey.get(key);
  if (!set) return;
  for (const listener of [...set]) listener();
}

function setState(key: string, next: BriefRunState): void {
  states.set(key, next);
  notifyKey(key);
}

function removeRunningEntry(entry: RunEntry): void {
  if (runningByKey.get(entry.key) === entry) runningByKey.delete(entry.key);
  if (entriesByRequestId.get(entry.requestId) === entry) {
    entriesByRequestId.delete(entry.requestId);
  }
}

function settleSuccess(entry: RunEntry, record: AnnotationRecord): void {
  if (entry.settled) return;
  entry.settled = true;
  removeRunningEntry(entry);
  const cur = states.get(entry.key);
  if (cur && cur.requestId === entry.requestId) {
    setState(entry.key, {
      ...cur,
      record,
      running: false,
      cancelled: false,
      error: null,
      status: "done",
      lastRunAt: Date.now(),
    });
  }
  if (entry.targetKind === "node" && entry.targetId) {
    // Presence is cached per language to match the language-qualified annotation cache.
    setBriefPresence(`${entry.targetId}:${entry.language}`, true);
  }
  entry.resolve({ ok: true, record });
}

function settleError(entry: RunEntry, message: string): void {
  if (entry.settled) return;
  if (entry.cancelled) {
    entry.settled = true;
    removeRunningEntry(entry);
    entry.resolve({ ok: false, cancelled: true, error: t("Cancelled") });
    return;
  }
  entry.settled = true;
  removeRunningEntry(entry);
  const msg = message || t("The agent returned an error.");
  const cur = states.get(entry.key);
  if (cur && cur.requestId === entry.requestId) {
    setState(entry.key, {
      ...cur,
      running: false,
      error: msg,
      status: "Failed",
      lastRunAt: Date.now(),
    });
  }
  entry.resolve({ ok: false, error: msg });
}

function handleExplainEvent(ev: ExplainEvent): void {
  if (!ev || !ev.requestId) return;
  const entry = entriesByRequestId.get(ev.requestId);
  if (!entry || entry.settled || entry.cancelled) return;

  if (ev.type === "status") {
    const status = ev.message?.trim();
    if (!status) return;
    const cur = states.get(entry.key);
    if (!cur || cur.requestId !== entry.requestId || cur.status === status) return;
    setState(entry.key, { ...cur, status });
  } else if (ev.type === "chunk") {
    const delta = ev.delta ?? "";
    if (!delta) return;
    const cur = states.get(entry.key);
    if (!cur || cur.requestId !== entry.requestId) return;
    const stream = (cur.stream + delta).slice(-MAX_STREAM_CHARS);
    setState(entry.key, { ...cur, stream });
  } else if (ev.type === "done") {
    if (ev.record) settleSuccess(entry, ev.record);
  } else if (ev.type === "error") {
    settleError(entry, ev.message?.trim() || t("The agent run failed."));
  }
}

function ensureExplainListener(): Promise<void> {
  if (explainListenerReady) return Promise.resolve();
  if (!explainListenerPromise) {
    explainListenerPromise = onExplainEvent(handleExplainEvent)
      .then(() => {
        explainListenerReady = true;
      })
      .catch((e) => {
        explainListenerPromise = null;
        throw e;
      });
  }
  return explainListenerPromise;
}

function beginRun(opts: BriefRunOptions): RunEntry {
  const language: LanguageSetting =
    opts.language === "en" || opts.language === "zh" ? opts.language : getUiLanguage();
  const key = briefRunKey(opts.targetKind, opts.targetId, language);
  const existing = runningByKey.get(key);
  if (existing && !existing.settled) {
    if (!opts.force) return existing;
    cancelBriefRun(key);
  }

  const requestId = genRequestId();
  const startedAt = Date.now();
  let resolveFn!: (result: BriefRunResult) => void;
  const promise = new Promise<BriefRunResult>((resolve) => {
    resolveFn = resolve;
  });
  const entry: RunEntry = {
    key,
    requestId,
    targetKind: opts.targetKind,
    targetId: opts.targetId,
    language,
    cancelled: false,
    settled: false,
    promise,
    resolve: resolveFn,
  };

  runningByKey.set(key, entry);
  latestByKey.set(key, entry);
  entriesByRequestId.set(requestId, entry);

  const prev = states.get(key);
  const agentLabel = agentDisplayName(opts.agent);
  setState(key, {
    requestId,
    status: agentLabel
      ? t("Asking {agent}…", { agent: agentLabel })
      : t("Starting agent…"),
    startedAt,
    running: true,
    cancelled: false,
    error: null,
    record: prev?.record ?? null,
    stream: "",
    lastRunAt: startedAt,
    language,
  });

  const model = opts.model ?? null;
  const force = Boolean(opts.force);

  void (async () => {
    try {
      await ensureExplainListener();
    } catch {
      // Event bridge unavailable (plain browser preview): the promise still settles.
    }
    if (entry.settled) return;
    try {
      const record = await explainTarget({
        requestId,
        targetKind: opts.targetKind,
        targetId: opts.targetId,
        agent: opts.agent,
        model,
        language,
        force,
      });
      settleSuccess(entry, record);
    } catch (e) {
      settleError(entry, errMsg(e));
    }
  })();

  return entry;
}

/** Starts a brief run (or reuses an in-flight one for the same target unless `force`). */
export function startBriefRun(opts: BriefRunOptions): void {
  beginRun(opts);
}

/**
 * Ensures a brief run happens and resolves with its result.
 * Reuses an existing in-flight run for the same target unless `force` is set.
 */
export function ensureBriefRun(opts: BriefRunOptions): Promise<BriefRunResult> {
  return beginRun(opts).promise;
}

/** Waits for the latest run for a key (or resolves from the stored state if none is active). */
export function waitForBriefRun(key: string): Promise<BriefRunResult> {
  const latest = latestByKey.get(key);
  if (latest) return latest.promise;
  const state = states.get(key);
  if (state?.record) return Promise.resolve({ ok: true, record: state.record });
  if (state?.error) return Promise.resolve({ ok: false, error: state.error });
  return Promise.resolve({
    ok: false,
    error: t("No explanation run is active for this target."),
  });
}

/** Cancels the in-flight run for a key (if any). Never touches other targets. */
export function cancelBriefRun(key: string): void {
  const entry = runningByKey.get(key);
  if (!entry || entry.settled) return;
  entry.cancelled = true;
  entry.settled = true;
  removeRunningEntry(entry);
  void cancelExplain(entry.requestId).catch(() => {});
  const cur = states.get(key);
  if (cur && cur.requestId === entry.requestId) {
    setState(key, {
      ...cur,
      running: false,
      cancelled: true,
      status: "cancelled",
      error: null,
      lastRunAt: Date.now(),
    });
  }
  entry.resolve({ ok: false, cancelled: true, error: t("Cancelled") });
}

/** Clears a failed run's error from the store (record, if any, is kept). */
export function dismissBriefRunError(key: string): void {
  const cur = states.get(key);
  if (!cur || !cur.error || cur.running) return;
  setState(key, { ...cur, error: null, status: cur.record ? "done" : "idle" });
}

/** Most recent completed record kept by the store for a target (if any). */
export function getLatestBriefRecord(
  targetKind: TargetKind,
  targetId: string,
  language?: LanguageSetting | null,
): AnnotationRecord | null {
  return states.get(briefRunKey(targetKind, targetId, language))?.record ?? null;
}
