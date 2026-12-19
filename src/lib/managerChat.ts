// Module-level Manager chat state keyed by project root. Survives tab switches
// and keeps in-flight requests alive (only an explicit Cancel aborts them).
// Conversations are grouped into isolated sessions: each request only sends the
// turns of its own session to the Manager — never messages from other sessions.

import { useSyncExternalStore } from "react";
import { errMsg, genRequestId } from "./format";
import { cancelManagerChat, managerChat } from "./ipc";
import { hashAgentsKey } from "./agentsStore";
import type {
  AgentId,
  LanguageSetting,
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

export interface ManagerChatSnapshot {
  root: string;
  activeSessionId: string;
  /** Sessions newest first. */
  sessions: ManagerSessionMeta[];
  /** Turns of the active session only. */
  turns: ManagerStoredTurn[];
  /** In-flight request for the active session (if any). */
  pending: ManagerPending | null;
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

interface InternalState {
  stored: StoredSessions;
  pending: ManagerPending | null;
  notices: Record<string, ManagerNotice | undefined>;
}

const states = new Map<string, InternalState>();
const listeners = new Set<() => void>();
// One stable snapshot object per state version (required by useSyncExternalStore).
const snapshotCache = new WeakMap<InternalState, ManagerChatSnapshot>();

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
    state = { stored: loadStored(key), pending: null, notices: {} };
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

function startManagerRequest(projectRoot: string, opts: RequestOptions): void {
  managerChat({
    requestId: opts.requestId,
    message: opts.message,
    history: opts.history,
    agent: opts.agent,
    model: opts.model ?? null,
    language: opts.language ?? null,
  })
    .then((reply) => {
      const state = getInternal(projectRoot);
      // Ignore stale settlements (cancelled / replaced request).
      if (!state.pending || state.pending.requestId !== opts.requestId) return;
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
          session.id === opts.sessionId
            ? {
                ...session,
                updatedAt: ts,
                turns: [...session.turns, managerTurn].slice(-MAX_TURNS_PER_SESSION),
              }
            : session,
        ),
      };
      const notices = { ...state.notices };
      delete notices[opts.sessionId];
      const next: InternalState = { stored: nextStored, pending: null, notices };
      persistStored(projectRoot, nextStored);
      setInternal(projectRoot, next);
    })
    .catch((e) => {
      const state = getInternal(projectRoot);
      if (!state.pending || state.pending.requestId !== opts.requestId) return;
      const notice: ManagerNotice = {
        kind: "error",
        userTurnId: opts.userTurnId,
        message: opts.message,
        detail: errMsg(e),
        ts: Date.now(),
        sessionId: opts.sessionId,
      };
      setInternal(projectRoot, {
        stored: state.stored,
        pending: null,
        notices: { ...state.notices, [opts.sessionId]: notice },
      });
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
  const next: InternalState = { stored: updated.stored, pending, notices };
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
  setInternal(projectRoot, { stored: state.stored, pending, notices });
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
  setInternal(projectRoot, {
    stored: state.stored,
    pending: null,
    notices: { ...state.notices, [pending.sessionId]: notice },
  });
  void cancelManagerChat(pending.requestId).catch(() => {});
}

export function dismissManagerNotice(projectRoot: string): void {
  const state = getInternal(projectRoot);
  const active = activeSessionOf(state);
  if (!state.notices[active.id]) return;
  const notices = { ...state.notices };
  delete notices[active.id];
  setInternal(projectRoot, { stored: state.stored, pending: state.pending, notices });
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
  setInternal(projectRoot, { stored, pending: null, notices: {} });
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
  setInternal(projectRoot, { stored, pending: null, notices: state.notices });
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
  states.clear();
  emit();
}

