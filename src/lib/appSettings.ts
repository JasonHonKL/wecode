// App-wide settings snapshot (defaultAgent, per-agent models, UI preferences).
// Kept outside React so request builders (BriefPanel, AskPanel) can read the configured
// model for an agent synchronously; components subscribe via useAppSettings().

import { useSyncExternalStore } from "react";
import type { AgentId, Settings, UiSettings } from "../types/wire";

let snapshot: Settings = {};
const listeners = new Set<() => void>();

export function getSettingsSnapshot(): Settings {
  return snapshot;
}

/** Applies HTML attributes used by CSS for text size / reduced motion. */
export function applyUiSettings(ui: UiSettings | undefined): void {
  if (typeof document === "undefined") return;
  const el = document.documentElement;
  const size = ui?.textSize === "compact" || ui?.textSize === "large" ? ui.textSize : "comfortable";
  el.setAttribute("data-text-size", size);
  el.setAttribute("data-reduce-motion", ui?.reduceMotion ? "true" : "false");
}

export function setSettingsSnapshot(next: Settings | null | undefined): void {
  snapshot = next && typeof next === "object" ? next : {};
  applyUiSettings(snapshot.ui);
  for (const listener of [...listeners]) listener();
}

export function subscribeSettings(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useAppSettings(): Settings {
  return useSyncExternalStore(subscribeSettings, getSettingsSnapshot, getSettingsSnapshot);
}

/** The configured model for an agent, or null for the CLI default. */
export function getModelForAgent(agent: string | null | undefined): string | null {
  if (!agent) return null;
  const models = snapshot.models;
  const value = models ? models[agent as AgentId] : undefined;
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed && trimmed.toLowerCase() !== "default" ? trimmed : null;
}

/** Merge a partial update without dropping untouched top-level or nested fields. */
export function mergeSettings(base: Settings, patch: Partial<Settings>): Settings {
  const next: Settings = { ...base, ...patch };
  next.models = { ...(base.models ?? {}), ...(patch.models ?? {}) };
  next.ui = { ...(base.ui ?? {}), ...(patch.ui ?? {}) };
  return next;
}
