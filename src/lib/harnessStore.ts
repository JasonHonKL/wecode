// Module-level Harness side-panel state (plugin + embedded webview navigation).
// Cached snapshots for useSyncExternalStore; last plugin/url persisted.

import { useSyncExternalStore } from "react";
import { errMsg } from "./format";
import { getHarnessPlugin, getHarnessPlugins } from "./harnessPlugins";
import { harnessAction as invokeHarnessAction, type HarnessWebAction } from "./ipc";

export const HARNESS_STATE_KEY = "wecode.harness";
export const HARNESS_INVALID_URL = "Enter a valid http(s) URL.";

export interface HarnessSnapshot {
  open: boolean;
  pluginId: string;
  url: string | null;
  title: string | null;
  loading: boolean;
  error: string | null;
  /** True when the native embedded webview rejected (browser preview / mock). */
  unavailable: boolean;
  unavailableMessage: string | null;
  /** Increments on explicit Retry to re-attempt the native webview call. */
  attempt: number;
}

export interface HarnessOpenOptions {
  url?: string | null;
  clearUrl?: boolean;
}

const listeners = new Set<() => void>();

/** Normalize a user-entered URL; defaults to https:// and allows only http(s). */
export function normalizeHarnessUrl(input: string): string | null {
  let raw = (input ?? "").trim();
  if (!raw) return null;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) raw = `https://${raw}`;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!url.hostname) return null;
    return url.href;
  } catch {
    return null;
  }
}

function titleForUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

function defaultPluginId(): string {
  if (getHarnessPlugin("web")) return "web";
  return getHarnessPlugins()[0]?.id ?? "web";
}

function loadPersisted(): { pluginId: string; url: string | null } {
  const fallback = { pluginId: defaultPluginId(), url: null as string | null };
  try {
    const raw = window.localStorage.getItem(HARNESS_STATE_KEY);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return fallback;
    const obj = parsed as { pluginId?: unknown; url?: unknown };
    const pluginId =
      typeof obj.pluginId === "string" && getHarnessPlugin(obj.pluginId)
        ? obj.pluginId
        : fallback.pluginId;
    const url =
      typeof obj.url === "string" && obj.url.trim()
        ? normalizeHarnessUrl(obj.url)
        : null;
    return { pluginId, url };
  } catch {
    return fallback;
  }
}

const persisted = loadPersisted();

let snapshot: HarnessSnapshot = {
  open: false,
  pluginId: persisted.pluginId,
  url: persisted.url,
  title: titleForUrl(persisted.url),
  loading: false,
  error: null,
  unavailable: false,
  unavailableMessage: null,
  attempt: 0,
};

function emit(): void {
  for (const listener of [...listeners]) listener();
}

function patch(partial: Partial<HarnessSnapshot>): void {
  let changed = false;
  const prev = snapshot as unknown as Record<string, unknown>;
  const next = partial as unknown as Record<string, unknown>;
  for (const key of Object.keys(next)) {
    if (prev[key] !== next[key]) {
      changed = true;
      break;
    }
  }
  if (!changed) return;
  snapshot = { ...snapshot, ...partial };
  emit();
}

function persist(): void {
  try {
    window.localStorage.setItem(
      HARNESS_STATE_KEY,
      JSON.stringify({ pluginId: snapshot.pluginId, url: snapshot.url }),
    );
  } catch {
    // localStorage can be unavailable — state still lives in memory.
  }
}

export function subscribeHarness(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getHarnessSnapshot(): HarnessSnapshot {
  return snapshot;
}

export function useHarness(): HarnessSnapshot {
  return useSyncExternalStore(subscribeHarness, getHarnessSnapshot, getHarnessSnapshot);
}

/** Apply an explicit URL change while keeping unavailable/error bookkeeping consistent. */
function applyUrl(nextUrl: string | null, extra: Partial<HarnessSnapshot> = {}): void {
  const urlChanged = nextUrl !== snapshot.url;
  const patchObj: Partial<HarnessSnapshot> = { ...extra };
  if (urlChanged) {
    patchObj.url = nextUrl;
    patchObj.title = titleForUrl(nextUrl);
    patchObj.error = null;
    patchObj.loading = nextUrl !== null && !snapshot.unavailable;
    if (nextUrl === null) {
      patchObj.loading = false;
      patchObj.error = null;
    }
  }
  patch(patchObj);
  if (urlChanged) persist();
}

export function openHarness(urlOrPluginId?: string, opts?: HarnessOpenOptions): void {
  const arg = (urlOrPluginId ?? "").trim();
  let nextPluginId = snapshot.pluginId;
  let nextUrl = snapshot.url;

  if (arg) {
    if (getHarnessPlugin(arg)) {
      nextPluginId = arg;
      // Switching plugin tabs only changes the start page/active tab; keep a loaded URL.
      if (!snapshot.url) nextUrl = null;
    } else {
      const normalized = normalizeHarnessUrl(arg);
      if (!normalized) {
        patch({ open: true, error: HARNESS_INVALID_URL });
        return;
      }
      nextUrl = normalized;
    }
  }
  if (opts && "url" in opts) {
    if (opts.url === null) nextUrl = null;
    else if (typeof opts.url === "string") {
      const normalized = normalizeHarnessUrl(opts.url);
      if (!normalized) {
        patch({ open: true, error: HARNESS_INVALID_URL });
        return;
      }
      nextUrl = normalized;
    }
  }
  if (opts?.clearUrl) nextUrl = null;

  const pluginChanged = nextPluginId !== snapshot.pluginId;
  patch({ open: true, pluginId: nextPluginId, error: nextUrl === snapshot.url ? null : snapshot.error });
  if (pluginChanged) persist();
  if (nextUrl !== snapshot.url) {
    applyUrl(nextUrl, { open: true });
  }
}

/** Open a URL in the Harness side panel (called by quick links, docs rows, other views). */
export function openHarnessUrl(url: string): void {
  openHarness(url);
}

export function closeHarness(): void {
  if (!snapshot.open) return;
  patch({ open: false, loading: false, error: null });
}

export function toggleHarness(): void {
  if (snapshot.open) closeHarness();
  else openHarness();
}

export function setHarnessPlugin(pluginId: string): void {
  const plugin = getHarnessPlugin(pluginId);
  if (!plugin) return;
  if (snapshot.pluginId === pluginId) return;
  patch({ pluginId: plugin.id, error: null });
  persist();
}

/** Show the active plugin's start page (clears the loaded URL, closes the webview). */
export function showHarnessStart(): void {
  if (snapshot.url === null) return;
  applyUrl(null);
}

/** Navigate the panel to a user-entered URL. Returns false when invalid. */
export function navigateHarness(input: string): boolean {
  const normalized = normalizeHarnessUrl(input);
  if (!normalized) {
    patch({ error: HARNESS_INVALID_URL });
    return false;
  }
  patch({ open: true, error: null });
  applyUrl(normalized);
  return true;
}

function runHarnessAction(action: HarnessWebAction): void {
  const cur = snapshot;
  if (!cur.open || !cur.url || cur.unavailable) return;
  invokeHarnessAction(action).catch((e) => {
    patch({ error: errMsg(e) });
  });
}

export function harnessBack(): void {
  runHarnessAction("back");
}

export function harnessForward(): void {
  runHarnessAction("forward");
}

export function harnessReload(): void {
  runHarnessAction("reload");
}

/* ------------------------- bridge status (from panel) ---------------------- */

export function harnessMarkReady(): void {
  if (!snapshot.loading && !snapshot.error && !snapshot.unavailable) return;
  patch({ loading: false, error: null, unavailable: false, unavailableMessage: null });
}

export function harnessMarkUnavailable(message: string): void {
  patch({
    loading: false,
    unavailable: true,
    unavailableMessage: message,
    error: null,
  });
}

export function harnessMarkError(message: string): void {
  patch({ loading: false, error: message });
}

export function clearHarnessError(): void {
  if (snapshot.error) patch({ error: null });
}

export function retryHarness(): void {
  if (!snapshot.url) return;
  patch({
    unavailable: false,
    unavailableMessage: null,
    error: null,
    loading: true,
    attempt: snapshot.attempt + 1,
  });
}
