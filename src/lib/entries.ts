// Presentation helpers for entry points and entry → target call flows.

import type { EntryRootKind } from "../types/wire";
import { t, tCount } from "../i18n";

export const ENTRY_ROOT_KIND_ORDER: EntryRootKind[] = ["test", "top-level", "root"];

export function rootKindLabel(kind: EntryRootKind): string {
  switch (kind) {
    case "test":
      return t("test");
    case "top-level":
      return t("top-level");
    default:
      return t("root");
  }
}

/** Short explanation shown next to a root-kind pill. */
export function rootKindHint(kind: EntryRootKind): string {
  switch (kind) {
    case "test":
      return t("Reached from a test file");
    case "top-level":
      return t("Module-level call");
    default:
      return t("Upstream caller with no callers");
  }
}

export function rootKindRank(kind: EntryRootKind): number {
  const idx = ENTRY_ROOT_KIND_ORDER.indexOf(kind);
  return idx >= 0 ? idx : ENTRY_ROOT_KIND_ORDER.length;
}

/** "3 top-level calls · reaches 9 symbols" meta line for an entry file row. */
export function entryFileMeta(callCount: number, reaches: number): string {
  const calls = Math.max(0, Math.round(callCount));
  const symbols = Math.max(0, Math.round(reaches));
  const callsText = tCount(calls, "{n} top-level call", "{n} top-level calls");
  const reachesText =
    symbols === 1
      ? t("reaches {n} symbol", { n: "1" })
      : t("reaches {n} symbols", { n: symbols.toLocaleString("en-US") });
  return `${callsText} · ${reachesText}`;
}

export function dependentsLabel(count: number): string {
  const n = Math.max(0, Math.round(count));
  return tCount(n, "{n} dependent", "{n} dependents");
}
