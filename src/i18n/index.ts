// Lightweight dependency-free i18n: English source strings are the keys, with a
// Simplified Chinese dictionary in ./zh.ts. Non-React helpers can call `t()`;
// components should call `useI18n()` so they re-render when the UI language changes.

import { useCallback, useSyncExternalStore } from "react";
import { getUiLanguage, subscribeSettings } from "../lib/appSettings";
import type { LanguageSetting } from "../types/wire";
import { zh } from "./zh";
import { zhAgents } from "./zh.agents";
import { zhLearn } from "./zh.learn";
import { zhUi } from "./zh.ui";
import { zhOverview } from "./zh.overview";
import { zhExplain } from "./zh.explain";
import { zhAgentPicker } from "./zh.agentPicker";
import { zhReviewSync } from "./zh.reviewSync";

export type UiLanguage = LanguageSetting;
export type TranslateVars = Record<string, string | number>;

const DICTIONARIES: Record<UiLanguage, Record<string, string>> = {
  en: {},
  zh: { ...zh, ...zhAgents, ...zhLearn, ...zhUi, ...zhOverview, ...zhExplain, ...zhAgentPicker, ...zhReviewSync },
};

export function interpolate(template: string, vars?: TranslateVars): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = vars[name];
    return value === undefined || value === null ? match : String(value);
  });
}

export function translate(lang: UiLanguage, key: string, vars?: TranslateVars): string {
  const dict = DICTIONARIES[lang];
  const template = (dict && dict[key]) ?? key;
  return interpolate(template, vars);
}

/** Global translate using the active UI language (safe in non-React code). */
export function t(key: string, vars?: TranslateVars): string {
  return translate(getUiLanguage(), key, vars);
}

/**
 * Count-aware translate: picks the singular/plural English source key (both must be
 * present in zh.ts when plural differs), and interpolates `{n}` with the formatted count.
 */
export function tCount(
  count: number,
  one: string,
  other: string,
  vars?: TranslateVars,
): string {
  const lang = getUiLanguage();
  const key = lang === "zh" ? other : count === 1 ? one : other;
  const n = Number.isFinite(count) ? Math.round(count).toLocaleString("en-US") : "0";
  return translate(lang, key, { n, ...(vars ?? {}) });
}

/** Subscribes to settings changes and returns a language-bound translator + active language. */
export function useI18n(): {
  t: (key: string, vars?: TranslateVars) => string;
  lang: UiLanguage;
} {
  const lang = useSyncExternalStore(subscribeSettings, getUiLanguage, getUiLanguage);
  const tr = useCallback(
    (key: string, vars?: TranslateVars) => translate(lang, key, vars),
    [lang],
  );
  return { t: tr, lang };
}
