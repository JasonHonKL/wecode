// Presentation helpers for entry points and entry → target call flows.

import type { EntryRootKind } from "../types/wire";

export const ENTRY_ROOT_KIND_ORDER: EntryRootKind[] = ["test", "top-level", "root"];

export function rootKindLabel(kind: EntryRootKind): string {
  switch (kind) {
    case "test":
      return "test";
    case "top-level":
      return "top-level";
    default:
      return "root";
  }
}

/** Short explanation shown next to a root-kind pill. */
export function rootKindHint(kind: EntryRootKind): string {
  switch (kind) {
    case "test":
      return "reached from a test file";
    case "top-level":
      return "module-level call";
    default:
      return "caller with no callers";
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
  return `${calls} top-level call${calls === 1 ? "" : "s"} · reaches ${symbols} symbol${symbols === 1 ? "" : "s"}`;
}

export function dependentsLabel(count: number): string {
  const n = Math.max(0, Math.round(count));
  return `${n} dependent${n === 1 ? "" : "s"}`;
}
