// Lightweight anchor/target naming helpers for Ask conversations that outlive the
// currently inspected node. Names are remembered in-memory per target and nodes
// resolve lazily through the cached node detail.

import { getCachedNodeDetail } from "./caches";
import { fetchNodeDetail } from "./nodes";
import { basename } from "./format";
import { normalizeFolderPath } from "./tree";
import { t } from "../i18n";
import type { TargetKind } from "../types/wire";

export const UNKNOWN_ANCHOR_FALLBACK = "previous symbol";

const rememberedNames = new Map<string, string>();
const pendingNodeNames = new Map<string, Promise<string | null>>();

export function targetKey(kind: TargetKind, id: string): string {
  return `${kind}:${id}`;
}

export function normalizeTargetId(kind: TargetKind, id: string): string {
  return kind === "folder" ? normalizeFolderPath(id) : id;
}

/** Folder anchor label: basename of the path, or the path itself for the project root. */
export function folderAnchorLabel(path: string): string {
  const p = normalizeFolderPath(path);
  if (p === "." || p === "/") return p;
  return basename(p) || p;
}

/** Compact display name for a target (node name; folder basename / project name for root). */
export function compactTargetLabel(kind: TargetKind, id: string, name?: string | null): string {
  const clean = (name ?? "").trim();
  if (kind === "folder") {
    const p = normalizeFolderPath(id);
    if (p === ".") return clean || ".";
    return basename(p) || clean || p;
  }
  return clean || t("this symbol");
}

export function rememberTargetName(
  kind: TargetKind,
  id: string,
  name: string | null | undefined,
): void {
  const clean = (name ?? "").trim();
  if (!clean) return;
  const nid = normalizeTargetId(kind, id);
  const label =
    kind === "folder" && clean.includes("/")
      ? basename(clean.replace(/\\/g, "/")) || clean
      : clean;
  rememberedNames.set(targetKey(kind, nid), label);
}

/** Sync lookup: remembered name, cached node detail (nodes), or derived folder label. */
export function getKnownTargetName(kind: TargetKind, id: string): string | null {
  const nid = normalizeTargetId(kind, id);
  const key = targetKey(kind, nid);
  const remembered = rememberedNames.get(key);
  if (remembered) return remembered;
  if (kind === "node") {
    const cached = getCachedNodeDetail(nid)?.node?.name?.trim();
    if (cached) {
      rememberedNames.set(key, cached);
      return cached;
    }
    return null;
  }
  return folderAnchorLabel(nid);
}

/** Async resolution for node anchors not in cache; falls back to "previous symbol". */
export async function resolveTargetName(kind: TargetKind, id: string): Promise<string> {
  const known = getKnownTargetName(kind, id);
  if (known) return known;
  if (kind !== "node") return folderAnchorLabel(id);
  const nid = normalizeTargetId(kind, id);
  const key = targetKey(kind, nid);
  let pending = pendingNodeNames.get(key);
  if (!pending) {
    pending = fetchNodeDetail(nid)
      .then((detail) => {
        const name = detail.node?.name?.trim() || null;
        if (name) rememberedNames.set(key, name);
        return name;
      })
      .catch(() => null)
      .finally(() => {
        pendingNodeNames.delete(key);
      });
    pendingNodeNames.set(key, pending);
  }
  const resolved = await pending;
  return resolved || UNKNOWN_ANCHOR_FALLBACK;
}
