// App-wide settings snapshot (defaultAgent, per-agent models, UI preferences).
// Kept outside React so request builders (BriefPanel, AskPanel) can read the configured
// model for an agent synchronously; components subscribe via useAppSettings().

import { useSyncExternalStore } from "react";
import type { AgentId, LanguageSetting, Settings, ThemeSetting, UiSettings } from "../types/wire";

export type ResolvedTheme = "dark" | "light";

export type UiLanguage = LanguageSetting;

let snapshot: Settings = {};
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of [...listeners]) listener();
}

function normalizeThemePref(value: unknown): ThemeSetting {
  return value === "light" || value === "system" || value === "dark" ? value : "dark";
}

function systemPrefersDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return true;
  }
}

function resolveTheme(pref: ThemeSetting): ResolvedTheme {
  if (pref === "system") return systemPrefersDark() ? "dark" : "light";
  return pref;
}

let themePref: ThemeSetting = "dark";
let resolvedTheme: ResolvedTheme = "dark";
let systemQuery: MediaQueryList | null = null;

function normalizeLanguagePref(value: unknown): UiLanguage | null {
  return value === "en" || value === "zh" ? value : null;
}

function browserLanguage(): UiLanguage {
  try {
    if (typeof navigator !== "undefined") {
      const raw =
        navigator.language ||
        (Array.isArray(navigator.languages) && navigator.languages.length > 0
          ? navigator.languages[0]
          : "");
      if (typeof raw === "string" && raw.toLowerCase().startsWith("zh")) return "zh";
    }
  } catch {
    // navigator may be unavailable — fall back to English.
  }
  return "en";
}

function resolveLanguage(ui: UiSettings | undefined): UiLanguage {
  return normalizeLanguagePref(ui?.language) ?? browserLanguage();
}

let uiLanguage: UiLanguage = browserLanguage();

if (typeof document !== "undefined") {
  document.documentElement.lang = uiLanguage === "zh" ? "zh-CN" : "en";
}

/** Active UI + agent-output language: saved preference, else browser language (zh* → zh), else en. */
export function getUiLanguage(): UiLanguage {
  return uiLanguage;
}

function onSystemSchemeChange(): void {
  // Only react while the user preference is "system"; applyUiSettings re-reads the snapshot.
  if (themePref !== "system") return;
  applyUiSettings(snapshot.ui);
}

function syncSystemThemeListener(pref: ThemeSetting): void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
  if (pref === "system") {
    if (systemQuery) return;
    try {
      systemQuery = window.matchMedia("(prefers-color-scheme: dark)");
      if (typeof systemQuery.addEventListener === "function") {
        systemQuery.addEventListener("change", onSystemSchemeChange);
      } else if (typeof systemQuery.addListener === "function") {
        systemQuery.addListener(onSystemSchemeChange);
      }
    } catch {
      systemQuery = null;
    }
    return;
  }
  if (systemQuery) {
    try {
      if (typeof systemQuery.removeEventListener === "function") {
        systemQuery.removeEventListener("change", onSystemSchemeChange);
      } else if (typeof systemQuery.removeListener === "function") {
        systemQuery.removeListener(onSystemSchemeChange);
      }
    } catch {
      // MediaQueryList may be gone (e.g. torn-down test DOM) — nothing to detach.
    }
    systemQuery = null;
  }
}

export function getSettingsSnapshot(): Settings {
  return snapshot;
}

/** The resolved color theme ("dark" | "light") after applying the preference. */
export function getResolvedTheme(): ResolvedTheme {
  return resolvedTheme;
}

/** Applies HTML attributes used by CSS for theme, text size / reduced motion. */
export function applyUiSettings(ui: UiSettings | undefined): void {
  const pref = normalizeThemePref(ui?.theme);
  themePref = pref;
  syncSystemThemeListener(pref);
  const resolved = resolveTheme(pref);
  const themeChanged = resolved !== resolvedTheme;
  resolvedTheme = resolved;

  const lang = resolveLanguage(ui);
  const langChanged = lang !== uiLanguage;
  uiLanguage = lang;

  if (typeof document !== "undefined") {
    const el = document.documentElement;
    const size = ui?.textSize === "compact" || ui?.textSize === "large" ? ui.textSize : "comfortable";
    const calmMode = Boolean(ui?.calmMode);
    let osPrefersReduced = false;
    try {
      osPrefersReduced =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch {
      osPrefersReduced = false;
    }
    const reducedMotion = calmMode || (ui?.reduceMotion ?? osPrefersReduced);
    el.setAttribute("data-text-size", size);
    // Calm mode also quiets motion, even if Reduce motion is off separately.
    el.setAttribute("data-reduce-motion", reducedMotion ? "true" : "false");
    el.setAttribute("data-calm", calmMode ? "true" : "false");
    el.dataset.theme = resolved;
    el.dataset.themePref = pref;
    el.lang = lang === "zh" ? "zh-CN" : "en";
  }

  // Theme/language-dependent consumers re-read on notification.
  if (themeChanged || langChanged) notifyListeners();
}

export function setSettingsSnapshot(next: Settings | null | undefined): void {
  snapshot = next && typeof next === "object" ? next : {};
  applyUiSettings(snapshot.ui);
  notifyListeners();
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

/** The resolved color theme; re-renders on settings changes and OS color-scheme changes. */
export function useResolvedTheme(): ResolvedTheme {
  return useSyncExternalStore(subscribeSettings, getResolvedTheme, getResolvedTheme);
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
