import type { ViewId } from "../types/ui";

const KEY_PREFIX = "wecode.lastView.v1:";

/** Restores the last view the user visited in this project (helps resume after interruptions). */
export function loadLastView(root: string, allowed: readonly ViewId[]): ViewId | null {
  if (!root || typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(KEY_PREFIX + root);
    if (!raw) return null;
    return (allowed as readonly string[]).includes(raw) ? (raw as ViewId) : null;
  } catch {
    return null;
  }
}

/** Persists the last view for this project. Storage failures are non-fatal. */
export function saveLastView(root: string, view: ViewId): void {
  if (!root || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(KEY_PREFIX + root, view);
  } catch {
    // ignore quota/privacy errors
  }
}
