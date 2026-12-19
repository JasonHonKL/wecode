// Module-level Manager chat state keyed by project root. Survives tab switches
// and keeps in-flight requests alive (only an explicit Cancel aborts them).
// Conversations (including optimistic user turns) persist to localStorage.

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
}

export interface ManagerNotice {
  kind: "error" | "cancelled";
  userTurnId: string;
  message: string;
  detail: string | null;
  ts: number;
}

export interface ManagerChatSnapshot {
  root: string;
  turns: ManagerStoredTurn[];
  pending: ManagerPending | null;
  notice: ManagerNotice | null;
}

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

function loadTurns(projectRoot: string): ManagerStoredTurn[] {
  try {
    const raw = window.localStorage.getItem(managerStorageKey(projectRoot));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: ManagerStoredTurn[] = [];
    for (const item of parsed) {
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
    return out.slice(-80);
  } catch {
    return [];
  }
}

function persistTurns(projectRoot: string, turns: ManagerStoredTurn[]): void {
  try {
    window.localStorage.setItem(
      managerStorageKey(projectRoot),
      JSON.stringify(turns.slice(-80)),
    );
  } catch {
    // localStorage can be unavailable — keep the in-memory conversation.
  }
}

const states = new Map<string, ManagerChatSnapshot>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

function getState(projectRoot: string): ManagerChatSnapshot {
  const root = projectRoot || "";
  let state = states.get(root);
  if (!state) {
    state = { root, turns: loadTurns(root), pending: null, notice: null };
    states.set(root, state);
  }
  return state;
}

function setState(projectRoot: string, next: ManagerChatSnapshot): void {
  states.set(projectRoot || "", next);
  emit();
}

export function subscribeManagerChat(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getManagerChatSnapshot(projectRoot: string): ManagerChatSnapshot {
  return getState(projectRoot);
}

/** Subscribe to the Manager chat state for one project root. */
export function useManagerChat(projectRoot: string): ManagerChatSnapshot {
  return useSyncExternalStore(
    subscribeManagerChat,
    () => getManagerChatSnapshot(projectRoot),
    () => getManagerChatSnapshot(projectRoot),
  );
}

function historyFor(turns: ManagerStoredTurn[], beforeIndex?: number): ManagerTurn[] {
  const list = beforeIndex !== undefined ? turns.slice(0, beforeIndex) : turns;
  return list.slice(-8).map((turn) => ({ role: turn.role, content: turn.content }));
}

interface RequestOptions {
  requestId: string;
  message: string;
  history: ManagerTurn[];
  userTurnId: string;
  agent: AgentId;
  model?: string | null;
  language?: LanguageSetting | null;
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
      const state = getState(projectRoot);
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
      const turns = [...state.turns, managerTurn];
      persistTurns(projectRoot, turns);
      setState(projectRoot, { ...state, turns, pending: null, notice: null });
    })
    .catch((e) => {
      const state = getState(projectRoot);
      if (!state.pending || state.pending.requestId !== opts.requestId) return;
      setState(projectRoot, {
        ...state,
        pending: null,
        notice: {
          kind: "error",
          userTurnId: opts.userTurnId,
          message: opts.message,
          detail: errMsg(e),
          ts: Date.now(),
        },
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

/** Optimistically append the user turn and ask the Manager. Returns false if busy/empty. */
export function sendManagerMessage({
  projectRoot,
  message,
  agent,
  model = null,
  language = null,
}: SendManagerMessageArgs): boolean {
  const raw = message.trim();
  if (!raw) return false;
  const state = getState(projectRoot);
  if (state.pending) return false;
  const ts = Date.now();
  const userTurn: ManagerStoredTurn = {
    id: genRequestId(),
    role: "user",
    content: raw,
    ts,
  };
  const history = historyFor(state.turns);
  const turns = [...state.turns, userTurn];
  const requestId = genRequestId();
  const pending: ManagerPending = {
    requestId,
    message: raw,
    startedAt: ts,
    userTurnId: userTurn.id,
  };
  // Persist the optimistic user turn immediately (survives a hard reload).
  persistTurns(projectRoot, turns);
  setState(projectRoot, { ...state, turns, pending, notice: null });
  startManagerRequest(projectRoot, {
    requestId,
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

/** Resend the message attached to the current error/cancelled notice (same user turn). */
export function retryManagerMessage({
  projectRoot,
  agent,
  model = null,
  language = null,
}: RetryManagerArgs): boolean {
  const state = getState(projectRoot);
  if (state.pending || !state.notice) return false;
  const notice = state.notice;
  const idx = state.turns.findIndex((turn) => turn.id === notice.userTurnId);
  if (idx < 0) return false;
  const history = historyFor(state.turns, idx);
  const requestId = genRequestId();
  const pending: ManagerPending = {
    requestId,
    message: notice.message,
    startedAt: Date.now(),
    userTurnId: notice.userTurnId,
  };
  setState(projectRoot, { ...state, pending, notice: null });
  startManagerRequest(projectRoot, {
    requestId,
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
  const state = getState(projectRoot);
  const pending = state.pending;
  if (!pending) return;
  setState(projectRoot, {
    ...state,
    pending: null,
    notice: {
      kind: "cancelled",
      userTurnId: pending.userTurnId,
      message: pending.message,
      detail: null,
      ts: Date.now(),
    },
  });
  void cancelManagerChat(pending.requestId).catch(() => {});
}

export function dismissManagerNotice(projectRoot: string): void {
  const state = getState(projectRoot);
  if (!state.notice) return;
  setState(projectRoot, { ...state, notice: null });
}

/** Update one stored manager turn (e.g. persist a spawned run id) and persist. */
export function updateManagerTurn(
  projectRoot: string,
  turnId: string,
  updater: (turn: ManagerStoredTurn) => ManagerStoredTurn,
): void {
  const state = getState(projectRoot);
  let changed = false;
  const turns = state.turns.map((turn) => {
    if (turn.id !== turnId) return turn;
    const next = updater(turn);
    if (next !== turn) changed = true;
    return next;
  });
  if (!changed) return;
  persistTurns(projectRoot, turns);
  setState(projectRoot, { ...state, turns });
}

/** Test/debug helper: clear in-memory chat states (localStorage is untouched). */
export function resetManagerChatStates(): void {
  states.clear();
  emit();
}
