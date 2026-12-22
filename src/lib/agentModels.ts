// Shared, session-cached model suggestions per coding agent.
// Backed by the `listAgentModels` IPC command; components subscribe through
// `useAgentModels` (useSyncExternalStore) or `subscribeAgentModels`.

import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { AgentId } from "../types/wire";
import { listAgentModels } from "./ipc";
import { errMsg } from "./format";

export interface AgentModelsState {
  status: "idle" | "loading" | "ready" | "error";
  models: string[];
  error: string | null;
  loadedAt: number | null;
}

const IDLE_STATE: AgentModelsState = {
  status: "idle",
  models: [],
  error: null,
  loadedAt: null,
};

interface InFlightRequest {
  token: object;
  promise: Promise<AgentModelsState>;
}

let states = new Map<AgentId, AgentModelsState>();
let inFlight = new Map<AgentId, InFlightRequest>();
let listeners = new Map<AgentId, Set<() => void>>();
/** Incremented on test reset so stale in-flight requests don't write state. */
let epoch = 0;

/** Trims, drops non-strings/empties and dedupes while preserving CLI order. */
export function normalizeModelList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const value = item.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/** Current state for an agent (a stable idle constant until first load). */
export function getAgentModels(agent: AgentId): AgentModelsState {
  return states.get(agent) ?? IDLE_STATE;
}

/** Subscribes to state changes for a single agent. */
export function subscribeAgentModels(agent: AgentId, listener: () => void): () => void {
  let set = listeners.get(agent);
  if (!set) {
    set = new Set();
    listeners.set(agent, set);
  }
  set.add(listener);
  return () => {
    const current = listeners.get(agent);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listeners.delete(agent);
  };
}

function setState(agent: AgentId, next: AgentModelsState): void {
  states.set(agent, next);
  const set = listeners.get(agent);
  if (!set) return;
  for (const listener of [...set]) {
    try {
      listener();
    } catch {
      // A broken subscriber must not prevent other subscribers from updating.
    }
  }
}

/**
 * Loads model suggestions for an agent. Always resolves (never rejects).
 * - Dedupes concurrent calls for the same agent.
 * - Caches successful results for the session unless `force` is set.
 * - Retries automatically when the previous attempt failed or was reset.
 */
export function loadAgentModels(
  agent: AgentId,
  opts?: { force?: boolean },
): Promise<AgentModelsState> {
  try {
    const force = Boolean(opts?.force);
    const pending = inFlight.get(agent);
    if (pending) return pending.promise;

    const current = getAgentModels(agent);
    if (!force && current.status === "ready") return Promise.resolve(current);

    const startEpoch = epoch;
    const token = {};
    const isCurrentRequest = () => inFlight.get(agent)?.token === token;
    // Keep any previously loaded models visible during a forced refresh.
    setState(agent, {
      status: "loading",
      models: current.models,
      error: null,
      loadedAt: current.loadedAt,
    });

    let settled = false;
    const request = (async (): Promise<AgentModelsState> => {
      let raw: unknown;
      try {
        raw = await listAgentModels(agent);
      } catch (error) {
        if (isCurrentRequest()) inFlight.delete(agent);
        if (startEpoch !== epoch) {
          settled = true;
          return getAgentModels(agent);
        }
        const failed: AgentModelsState = {
          status: "error",
          models: [],
          error: errMsg(error),
          loadedAt: null,
        };
        settled = true;
        setState(agent, failed);
        return failed;
      }
      if (isCurrentRequest()) inFlight.delete(agent);
      if (startEpoch !== epoch) {
        settled = true;
        return getAgentModels(agent);
      }
      const ready: AgentModelsState = {
        status: "ready",
        models: normalizeModelList(raw),
        error: null,
        loadedAt: Date.now(),
      };
      settled = true;
      setState(agent, ready);
      return ready;
    })();

    // A synchronous throw settles the request before it is registered; don't leak it.
    if (!settled) inFlight.set(agent, { token, promise: request });
    return request;
  } catch (error) {
    // Defensive: uphold the never-rejects contract even if something unexpected throws.
    const failed: AgentModelsState = {
      status: "error",
      models: [],
      error: errMsg(error),
      loadedAt: null,
    };
    try {
      setState(agent, failed);
    } catch {
      // Ignore store failures in the fallback path.
    }
    return Promise.resolve(failed);
  }
}

/** Quietly warms suggestions for agents that aren't ready yet; never throws. */
export function preloadAgentModels(agents: AgentId[]): void {
  for (const agent of new Set(agents)) {
    const status = getAgentModels(agent).status;
    if (status === "idle" || status === "error") {
      void loadAgentModels(agent).catch(() => {
        // loadAgentModels never rejects; swallow defensively.
      });
    }
  }
}

/** React hook: subscribes to an agent's model state and kicks off its first load. */
export function useAgentModels(agent: AgentId | null): AgentModelsState {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!agent) return () => {};
      return subscribeAgentModels(agent, listener);
    },
    [agent],
  );
  const getSnapshot = useCallback(
    () => (agent ? getAgentModels(agent) : IDLE_STATE),
    [agent],
  );
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (!agent) return;
    if (getAgentModels(agent).status === "idle") {
      void loadAgentModels(agent);
    }
  }, [agent]);

  return state;
}

/** Clears all cached state, listeners and in-flight requests (for tests). */
export function resetAgentModelsForTests(): void {
  epoch += 1;
  states = new Map();
  inFlight = new Map();
  listeners = new Map();
}
