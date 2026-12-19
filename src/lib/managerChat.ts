// Module-level Manager chat state keyed by project root. Survives tab switches
// and keeps in-flight requests alive (only an explicit Cancel aborts them).
// Conversations are grouped into isolated sessions: each request only sends the
// turns of its own session to the Manager — never messages from other sessions.

import { useSyncExternalStore } from "react";
import { errMsg, genRequestId } from "./format";
import { cancelManagerChat, managerChat, onManagerEvent } from "./ipc";
import { hashAgentsKey } from "./agentsStore";
import type {
  AgentId,
  LanguageSetting,
  ManagerChatReply,
  ManagerEvent,
  ManagerTask,
  ManagerTurn,
} from "../types/wire";

export interface ManagerTaskRecord {
  title: string;
  prompt: string;
  slug: string | null;
  agent: string | null;
}

export interface ManagerStoredTurn {
  id: string;
  role: "user" | "manager";
  content: string;
  tasks?: ManagerTaskRecord[];
  spawned?: Array<string | null>;
  ts: number;
}

export interface ManagerPending {
  requestId: string;
  message: string;
  startedAt: number;
  userTurnId: string;
  sessionId: string;
}

export interface ManagerNotice {
  kind: "error" | "cancelled";
  userTurnId: string;
  message: string;
  detail: string | null;
  ts: number;
  sessionId: string;
}

/** Persisted session (turns live only inside their session). */
export interface ManagerSession {
  id: string;
  createdAt: number;
  updatedAt: number;
  turns: ManagerStoredTurn[];
}

export interface ManagerSessionMeta {
  id: string;
  /** First user message, collapsed + truncated; empty for an untouched session. */
  title: string;
  createdAt: number;
  updatedAt: number;
  turnCount: number;
}

export interface ManagerLiveView {
  /** Latest backend status line (e.g. "Reading the project…"). */
  statusText: string | null;
  /** Tail of clean raw output, single-line. */
  tail: string;
  /** Total streamed characters (shown when output is too noisy to preview). */
  chars: number;
}

export interface ManagerChatSnapshot {
  root: string;
  activeSessionId: string;
  /** Sessions newest first. */
  sessions: ManagerSessionMeta[];
  /** Turns of the active session only. */
  turns: ManagerStoredTurn[];
  /** In-flight request for the active session (if any). */
  pending: ManagerPending | null;
  /** Throttled live status/activity for the pending request. */
  live: ManagerLiveView | null;
  notice: ManagerNotice | null;
  /** True while any request is in flight for this project (blocks session switching). */
  busy: boolean;
}

const MAX_SESSIONS = 12;
const MAX_TURNS_PER_SESSION = 80;

export function managerStorageKey(projectRoot: string): string {
  return `wecode.agents.manager.${hashAgentsKey(projectRoot || "project")}`;
}

function normalizeTask(raw: unknown): ManagerTaskRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<ManagerTask>;
  const title = String(r.title ?? "").trim();
  const prompt = String(r.prompt ?? "").trim();
  if (!title || !prompt) return null;
  return {
    title,
    prompt,
    slug: typeof r.slug === "string" && r.slug.trim() ? r.slug.trim() : null,
    agent: typeof r.agent === "string" && r.agent.trim() ? r.agent.trim() : null,
  };
}

function normalizeTurns(raw: unknown): ManagerStoredTurn[] {
  if (!Array.isArray(raw)) return [];
  const out: ManagerStoredTurn[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Partial<ManagerStoredTurn>;
    if (r.role !== "user" && r.role !== "manager") continue;
    const content = typeof r.content === "string" ? r.content : "";
    const tasks =
      r.role === "manager" && Array.isArray(r.tasks)
        ? r.tasks.map(normalizeTask).filter((task): task is ManagerTaskRecord => Boolean(task))
        : undefined;
    const spawned = tasks
      ? tasks.map((_, i) => {
          const value = Array.isArray(r.spawned) ? r.spawned[i] : null;
          return typeof value === "string" && value ? value : null;
        })
      : undefined;
    out.push({
      id: typeof r.id === "string" && r.id ? r.id : genRequestId(),
      role: r.role,
      content,
      tasks,
      spawned,
      ts: typeof r.ts === "number" && Number.isFinite(r.ts) ? r.ts : Date.now(),
    });
  }
  return out.slice(-MAX_TURNS_PER_SESSION);
}

function normalizeSession(raw: unknown): ManagerSession | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<ManagerSession>;
  const id = typeof r.id === "string" && r.id.trim() ? r.id.trim() : genRequestId();
  const turns = normalizeTurns(r.turns);
  const now = Date.now();
  const createdAt =
    typeof r.createdAt === "number" && Number.isFinite(r.createdAt) ? r.createdAt : now;
  const updatedAt =
    typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt)
      ? r.updatedAt
      : turns.length > 0
        ? turns[turns.length - 1].ts
        : createdAt;
  return { id, createdAt, updatedAt, turns };
}

interface StoredSessions {
  activeId: string;
  sessions: ManagerSession[];
}

function freshSession(now: number): ManagerSession {
  return { id: genRequestId(), createdAt: now, updatedAt: now, turns: [] };
}

function loadStored(projectRoot: string): StoredSessions {
  const now = Date.now();
  try {
    const raw = window.localStorage.getItem(managerStorageKey(projectRoot));
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      // Legacy format: a bare array of turns → wrap in one session.
      if (Array.isArray(parsed)) {
        const turns = normalizeTurns(parsed);
        const first = turns[0]?.ts ?? now;
        const last = turns[turns.length - 1]?.ts ?? now;
        return {
          activeId: "legacy",
          sessions: [{ id: "legacy", createdAt: first, updatedAt: last, turns }],
        };
      }
      if (parsed && typeof parsed === "object") {
        const obj = parsed as { activeId?: unknown; sessions?: unknown };
        const sessions = Array.isArray(obj.sessions)
          ? obj.sessions
              .map(normalizeSession)
              .filter((s): s is ManagerSession => Boolean(s))
              .slice(0, MAX_SESSIONS)
          : [];
        if (sessions.length > 0) {
          const activeId =
            typeof obj.activeId === "string" && sessions.some((s) => s.id === obj.activeId)
              ? obj.activeId
              : sessions[0].id;
          return { activeId, sessions };
        }
      }
    }
  } catch {
    // Corrupt or unavailable storage → start fresh below.
  }
  const session = freshSession(now);
  return { activeId: session.id, sessions: [session] };
}

function persistStored(projectRoot: string, stored: StoredSessions): void {
  try {
    window.localStorage.setItem(managerStorageKey(projectRoot), JSON.stringify(stored));
  } catch {
    // localStorage can be unavailable — keep the in-memory conversation.
  }
}

interface ManagerLiveInternal {
  requestId: string;
  statusText: string | null;
  raw: string;
  chars: number;
  lastEventAt: number;
}

interface InternalState {
  stored: StoredSessions;
  pending: ManagerPending | null;
  notices: Record<string, ManagerNotice | undefined>;
  live: ManagerLiveInternal | null;
}

const states = new Map<string, InternalState>();
const listeners = new Set<() => void>();
// One stable snapshot object per state version (required by useSyncExternalStore).
const snapshotCache = new WeakMap<InternalState, ManagerChatSnapshot>();

/* --------------------- live manager:event stream (lazy) -------------------- */

const LIVE_FLUSH_MS = 110;
const liveTimers = new Map<string, number>();
let managerListenerStarted = false;

function ensureManagerListener(): void {
  if (managerListenerStarted || typeof window === "undefined") return;
  managerListenerStarted = true;
  onManagerEvent((ev) => handleManagerEvent(ev)).catch(() => {
    // Event bridge unavailable (plain browser preview) — request promises still settle.
    managerListenerStarted = false;
  });
}

function cleanLiveTail(raw: string): string {
  if (!raw) return "";
  let text = raw.replace(/[\u0000-\u0008\u000b-\u001f]/g, " ");
  text = text.replace(/[{}\[\]"]/g, " ");
  text = text.replace(
    /\b(?:reply|tasks|title|prompt|slug|agent|purpose|response|message|content|text|output|name|reason|status|kind)\b\s*:/gi,
    " ",
  );
  text = text.replace(/\b(?:true|false|null)\b/gi, " ");
  text = text.replace(/\\[nrt]/g, " ");
  text = text.replace(/\\u[0-9a-fA-F]{4}/g, " ");
  text = text.replace(/\s+/g, " ").trim();
  text = text.replace(/^[\s,;:\-]+|[\s,;:\-]+$/g, "");
  if (!text) return "";
  const letters = (text.match(/[A-Za-z\u00c0-\u024f\u4e00-\u9fff]/g) ?? []).length;
  if (letters < 2) return "";
  // Still noisy JSON-ish fragments? Fall back to the char-count activity line.
  const separators = (text.match(/[,;]/g) ?? []).length;
  if (separators > 2) return "";
  return text.length > 110 ? `…${text.slice(-110).trimStart()}` : text;
}

function clearLiveTimer(key: string): void {
  const timer = liveTimers.get(key);
  if (timer !== undefined && typeof window !== "undefined") {
    window.clearTimeout(timer);
    liveTimers.delete(key);
  } else {
    liveTimers.delete(key);
  }
}

function scheduleLiveFlush(key: string, requestId: string): void {
  if (liveTimers.has(key)) return;
  if (typeof window === "undefined") return;
  const timer = window.setTimeout(() => {
    liveTimers.delete(key);
    const cur = states.get(key);
    if (!cur || !cur.pending || cur.pending.requestId !== requestId) return;
    if (!cur.live || cur.live.requestId !== requestId) return;
    // New state object → useSyncExternalStore sees the throttled update.
    setInternal(key, { ...cur, live: { ...cur.live } });
  }, LIVE_FLUSH_MS);
  liveTimers.set(key, timer);
}

function updateLiveState(
  key: string,
  requestId: string,
  update: (live: ManagerLiveInternal) => void,
): void {
  const cur = states.get(key);
  if (!cur || !cur.pending || cur.pending.requestId !== requestId) return;
  let live = cur.live && cur.live.requestId === requestId
    ? cur.live
    : { requestId, statusText: null, raw: "", chars: 0, lastEventAt: Date.now() };
  update(live);
  live.lastEventAt = Date.now();
  if (cur.live !== live) cur.live = live;
  scheduleLiveFlush(key, requestId);
}

function handleManagerEvent(ev: ManagerEvent | null | undefined): void {
  if (!ev || !ev.requestId) return;
  let key: string | null = null;
  for (const [candidateKey, candidate] of states) {
    if (candidate.pending && candidate.pending.requestId === ev.requestId) {
      key = candidateKey;
      break;
    }
  }
  if (key === null) return; // stale / cancelled / unknown request
  if (ev.type === "done") {
    if (ev.reply) {
      settleManagerSuccess(key, ev.requestId, ev.reply);
    } else {
      clearLiveTimer(key);
      const cur = states.get(key);
      if (cur && cur.pending?.requestId === ev.requestId && cur.live) {
        setInternal(key, { ...cur, live: null });
      }
    }
    return;
  }
  if (ev.type === "error") {
    settleManagerError(key, ev.requestId, ev.message || "unknown error");
    return;
  }
  if (ev.type === "status") {
    const message = typeof ev.message === "string" ? ev.message.trim() : "";
    if (!message) return;
    updateLiveState(key, ev.requestId, (live) => {
      live.statusText = message;
    });
    return;
  }
  if (ev.type === "chunk" && ev.delta) {
    const delta = String(ev.delta);
    updateLiveState(key, ev.requestId, (live) => {
      live.raw = (live.raw + delta).slice(-4000);
      live.chars += delta.length;
    });
  }
}

function emit(): void {
  for (const listener of [...listeners]) listener();
}

function rootKey(projectRoot: string): string {
  return projectRoot || "";
}

function getInternal(projectRoot: string): InternalState {
  const key = rootKey(projectRoot);
  let state = states.get(key);
  if (!state) {
    state = { stored: loadStored(key), pending: null, notices: {}, live: null };
    states.set(key, state);
  }
  return state;
}

function setInternal(projectRoot: string, next: InternalState): void {
  states.set(rootKey(projectRoot), next);
  emit();
}

function activeSessionOf(state: InternalState): ManagerSession {
  const found = state.stored.sessions.find((s) => s.id === state.stored.activeId);
  return found ?? state.stored.sessions[0];
}

function sessionTitle(session: ManagerSession): string {
  const firstUser = session.turns.find((turn) => turn.role === "user" && turn.content.trim());
  if (!firstUser) return "";
  const flat = firstUser.content.replace(/\s+/g, " ").trim();
  return flat.length > 44 ? `${flat.slice(0, 44).trimEnd()}…` : flat;
}

export function subscribeManagerChat(listener: () => void): () => void {
  ensureManagerListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getManagerChatSnapshot(projectRoot: string): ManagerChatSnapshot {
  const state = getInternal(projectRoot);
  const cached = snapshotCache.get(state);
  if (cached) return cached;
  const active = activeSessionOf(state);
  const pending = state.pending && state.pending.sessionId === active.id ? state.pending : null;
  const notice = state.notices[active.id] ?? null;
  const liveInternal =
    state.live && pending && state.live.requestId === pending.requestId ? state.live : null;
  const snapshot: ManagerChatSnapshot = {
    root: rootKey(projectRoot),
    activeSessionId: active.id,
    sessions: state.stored.sessions.map((session) => ({
      id: session.id,
      title: sessionTitle(session),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      turnCount: session.turns.length,
    })),
    turns: active.turns,
    pending,
    live: liveInternal
      ? {
          statusText: liveInternal.statusText,
          tail: cleanLiveTail(liveInternal.raw),
          chars: liveInternal.chars,
        }
      : null,
    notice,
    busy: Boolean(state.pending),
  };
  snapshotCache.set(state, snapshot);
  return snapshot;
}

/** Subscribe to the Manager chat state for one project root. */
export function useManagerChat(projectRoot: string): ManagerChatSnapshot {
  return useSyncExternalStore(
    subscribeManagerChat,
    () => getManagerChatSnapshot(projectRoot),
    () => getManagerChatSnapshot(projectRoot),
  );
}

/** Only the active session's own turns are ever sent as history. */
function historyFor(turns: ManagerStoredTurn[], beforeIndex?: number): ManagerTurn[] {
  const list = beforeIndex !== undefined ? turns.slice(0, beforeIndex) : turns;
  return list.slice(-8).map((turn) => ({ role: turn.role, content: turn.content }));
}

interface RequestOptions {
  requestId: string;
  sessionId: string;
  message: string;
  history: ManagerTurn[];
  userTurnId: string;
  agent: AgentId;
  model?: string | null;
  language?: LanguageSetting | null;
}

function patchSession(
  state: InternalState,
  sessionId: string,
  update: (session: ManagerSession) => ManagerSession,
): InternalState {
  return {
    ...state,
    stored: {
      ...state.stored,
      sessions: state.stored.sessions.map((s) => (s.id === sessionId ? update(s) : s)),
    },
  };
}

function settleManagerSuccess(key: string, requestId: string, reply: ManagerChatReply): void {
  const state = getInternal(key);
  // Ignore stale settlements (cancelled / replaced request).
  if (!state.pending || state.pending.requestId !== requestId) return;
  const pending = state.pending;
  clearLiveTimer(key);
  const tasks = (Array.isArray(reply?.tasks) ? reply.tasks : [])
    .map(normalizeTask)
    .filter((task): task is ManagerTaskRecord => Boolean(task));
  const replyText = String(reply?.reply ?? "").trim();
  const ts = Date.now();
  const managerTurn: ManagerStoredTurn = {
    id: genRequestId(),
    role: "manager",
    content: replyText,
    tasks,
    spawned: tasks.map(() => null),
    ts: ts + 1,
  };
  const nextStored: StoredSessions = {
    ...state.stored,
    sessions: state.stored.sessions.map((session) =>
      session.id === pending.sessionId
        ? {
            ...session,
            updatedAt: ts,
            turns: [...session.turns, managerTurn].slice(-MAX_TURNS_PER_SESSION),
          }
        : session,
    ),
  };
  const notices = { ...state.notices };
  delete notices[pending.sessionId];
  const next: InternalState = { stored: nextStored, pending: null, notices, live: null };
  persistStored(key, nextStored);
  setInternal(key, next);
}

function settleManagerError(key: string, requestId: string, detail: string): void {
  const state = getInternal(key);
  if (!state.pending || state.pending.requestId !== requestId) return;
  const pending = state.pending;
  clearLiveTimer(key);
  const notice: ManagerNotice = {
    kind: "error",
    userTurnId: pending.userTurnId,
    message: pending.message,
    detail,
    ts: Date.now(),
    sessionId: pending.sessionId,
  };
  setInternal(key, {
    stored: state.stored,
    pending: null,
    notices: { ...state.notices, [pending.sessionId]: notice },
    live: null,
  });
}

function startManagerRequest(projectRoot: string, opts: RequestOptions): void {
  ensureManagerListener();
  const key = rootKey(projectRoot);
  managerChat({
    requestId: opts.requestId,
    message: opts.message,
    history: opts.history,
    agent: opts.agent,
    model: opts.model ?? null,
    language: opts.language ?? null,
  })
    .then((reply) => {
      settleManagerSuccess(key, opts.requestId, reply);
    })
    .catch((e) => {
      settleManagerError(key, opts.requestId, errMsg(e));
    });
}

export interface SendManagerMessageArgs {
  projectRoot: string;
  message: string;
  agent: AgentId;
  model?: string | null;
  language?: LanguageSetting | null;
}

/** Optimistically append the user turn to the active session and ask the Manager. */
export function sendManagerMessage({
  projectRoot,
  message,
  agent,
  model = null,
  language = null,
}: SendManagerMessageArgs): boolean {
  const raw = message.trim();
  if (!raw) return false;
  const state = getInternal(projectRoot);
  if (state.pending) return false;
  const active = activeSessionOf(state);
  const ts = Date.now();
  const userTurn: ManagerStoredTurn = {
    id: genRequestId(),
    role: "user",
    content: raw,
    ts,
  };
  const history = historyFor(active.turns);
  const requestId = genRequestId();
  const pending: ManagerPending = {
    requestId,
    message: raw,
    startedAt: ts,
    userTurnId: userTurn.id,
    sessionId: active.id,
  };
  const updated = patchSession(state, active.id, (session) => ({
    ...session,
    updatedAt: ts,
    turns: [...session.turns, userTurn].slice(-MAX_TURNS_PER_SESSION),
  }));
  const notices = { ...updated.notices };
  delete notices[active.id];
  const next: InternalState = { stored: updated.stored, pending, notices, live: null };
  // Persist the optimistic user turn immediately (survives a hard reload).
  persistStored(projectRoot, next.stored);
  setInternal(projectRoot, next);
  startManagerRequest(projectRoot, {
    requestId,
    sessionId: active.id,
    message: raw,
    history,
    userTurnId: userTurn.id,
    agent,
    model,
    language,
  });
  return true;
}

export interface RetryManagerArgs {
  projectRoot: string;
  agent: AgentId;
  model?: string | null;
  language?: LanguageSetting | null;
}

/** Resend the message attached to the active session's error/cancelled notice. */
export function retryManagerMessage({
  projectRoot,
  agent,
  model = null,
  language = null,
}: RetryManagerArgs): boolean {
  const state = getInternal(projectRoot);
  if (state.pending) return false;
  const active = activeSessionOf(state);
  const notice = state.notices[active.id];
  if (!notice) return false;
  const idx = active.turns.findIndex((turn) => turn.id === notice.userTurnId);
  if (idx < 0) return false;
  const history = historyFor(active.turns, idx);
  const requestId = genRequestId();
  const pending: ManagerPending = {
    requestId,
    message: notice.message,
    startedAt: Date.now(),
    userTurnId: notice.userTurnId,
    sessionId: active.id,
  };
  const notices = { ...state.notices };
  delete notices[active.id];
  setInternal(projectRoot, { stored: state.stored, pending, notices, live: null });
  startManagerRequest(projectRoot, {
    requestId,
    sessionId: active.id,
    message: notice.message,
    history,
    userTurnId: notice.userTurnId,
    agent,
    model,
    language,
  });
  return true;
}

/** Explicitly cancel the in-flight Manager request; keeps the user turn + cancelled note. */
export function cancelManagerPending(projectRoot: string): void {
  const state = getInternal(projectRoot);
  const pending = state.pending;
  if (!pending) return;
  const notice: ManagerNotice = {
    kind: "cancelled",
    userTurnId: pending.userTurnId,
    message: pending.message,
    detail: null,
    ts: Date.now(),
    sessionId: pending.sessionId,
  };
  clearLiveTimer(rootKey(projectRoot));
  setInternal(projectRoot, {
    stored: state.stored,
    pending: null,
    notices: { ...state.notices, [pending.sessionId]: notice },
    live: null,
  });
  void cancelManagerChat(pending.requestId).catch(() => {});
}

export function dismissManagerNotice(projectRoot: string): void {
  const state = getInternal(projectRoot);
  const active = activeSessionOf(state);
  if (!state.notices[active.id]) return;
  const notices = { ...state.notices };
  delete notices[active.id];
  setInternal(projectRoot, {
    stored: state.stored,
    pending: state.pending,
    notices,
    live: state.live,
  });
}

/** Start a fresh, empty session. The Manager never sees turns from other sessions. */
export function newManagerSession(projectRoot: string): string | null {
  const state = getInternal(projectRoot);
  if (state.pending) return null;
  const now = Date.now();
  const session = freshSession(now);
  const sessions = [session, ...state.stored.sessions].slice(0, MAX_SESSIONS);
  const stored: StoredSessions = { activeId: session.id, sessions };
  persistStored(projectRoot, stored);
  setInternal(projectRoot, { stored, pending: null, notices: {}, live: null });
  return session.id;
}

/** Switch to another stored session (blocked while a request is in flight). */
export function selectManagerSession(projectRoot: string, sessionId: string): boolean {
  const state = getInternal(projectRoot);
  if (state.pending) return false;
  if (!state.stored.sessions.some((s) => s.id === sessionId)) return false;
  if (state.stored.activeId === sessionId) return true;
  const stored: StoredSessions = { ...state.stored, activeId: sessionId };
  persistStored(projectRoot, stored);
  setInternal(projectRoot, { stored, pending: null, notices: state.notices, live: null });
  return true;
}

/** Update one stored manager turn in the active session (e.g. persist a spawned run id). */
export function updateManagerTurn(
  projectRoot: string,
  turnId: string,
  updater: (turn: ManagerStoredTurn) => ManagerStoredTurn,
): void {
  const state = getInternal(projectRoot);
  const active = activeSessionOf(state);
  let changed = false;
  const turns = active.turns.map((turn) => {
    if (turn.id !== turnId) return turn;
    const next = updater(turn);
    if (next !== turn) changed = true;
    return next;
  });
  if (!changed) return;
  const updated = patchSession(state, active.id, (session) => ({ ...session, turns }));
  persistStored(projectRoot, updated.stored);
  setInternal(projectRoot, updated);
}

/** Test/debug helper: clear in-memory chat states (localStorage is untouched). */
export function resetManagerChatStates(): void {
  for (const timer of liveTimers.values()) {
    if (typeof window !== "undefined") window.clearTimeout(timer);
  }
  liveTimers.clear();
  states.clear();
  emit();
}

