import { useSyncExternalStore } from "react";
import { errMsg } from "./format";
import { listOpenPrs } from "./ipc";
import type { OpenPullRequest } from "../types/wire";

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

/** Loads open GitHub pull requests for the current project via the backend `gh` bridge. */
export async function refreshOpenPrs(): Promise<void> {
  const seq = ++requestSeq;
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

/** Drops the current list when the open project changes. */
export function resetOpenPrs(): void {
  ++requestSeq;
  state = { prs: [], loading: false, error: null };
  emitChange();
}
