// Node helpers that sit on top of ipc.ts + the module caches.

import { getFileNode, searchNodes, getNode } from "./ipc";
import {
  cacheFileNodeId,
  cacheNodeDetail,
  getCachedFileNodeId,
  getCachedNodeDetail,
} from "./caches";
import { basename } from "./format";
import type { NodeDetail, NodeRef } from "../types/wire";

/** Returns a NodeDetail from cache or fetches it (and caches it). */
export async function fetchNodeDetail(id: string, opts?: { force?: boolean }): Promise<NodeDetail> {
  if (!opts?.force) {
    const cached = getCachedNodeDetail(id);
    if (cached) return cached;
  }
  const detail = await getNode(id);
  cacheNodeDetail(detail);
  return detail;
}

const normPath = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "");

/**
 * Resolves a source file path to its `file` node id.
 * Uses cached ids from NodeDetail first, then asks the backend for an exact
 * lookup (`get_file_node`), then falls back to symbol search by basename.
 */
export async function resolveFileNodeId(filePath: string): Promise<string | null> {
  if (!filePath) return null;
  const cached = getCachedFileNodeId(filePath);
  if (cached) return cached;

  // Exact backend lookup first (fast + unambiguous; may be unavailable on older backends).
  try {
    const exact = await getFileNode(filePath);
    if (exact && typeof exact.id === "string" && exact.id) {
      cacheFileNodeId(filePath, exact.id);
      if (exact.filePath) cacheFileNodeId(exact.filePath, exact.id);
      return exact.id;
    }
  } catch {
    // fall through to search
  }

  const want = normPath(filePath);
  const base = basename(filePath) || filePath;
  const queries = base === filePath ? [filePath] : [base, filePath];
  for (const q of queries) {
    try {
      const hits = await searchNodes(q, 50);
      const list = Array.isArray(hits) ? hits : [];
      const match = list.find((h) => {
        const n = h.node;
        if (n.kind !== "file") return false;
        return (
          n.filePath === filePath ||
          normPath(n.filePath) === want ||
          n.qualifiedName === filePath ||
          n.name === filePath
        );
      });
      if (match) {
        cacheFileNodeId(filePath, match.node.id);
        return match.node.id;
      }
    } catch {
      // try the next query
    }
  }
  return null;
}

/**
 * Nearest `contains` parent of a node (ignoring `exports` and self-edges).
 * Prefers a non-file container (class/interface/etc.) and, if there are
 * several, the tightest enclosing one. Falls back to the file parent.
 */
export function findContainingParent(detail: NodeDetail | null | undefined): NodeRef | null {
  if (!detail?.incoming || !detail.node) return null;
  const seen = new Set<string>([detail.node.id]);
  const parents: NodeRef[] = [];
  for (const rel of detail.incoming) {
    if (rel.edge?.kind !== "contains") continue;
    const n = rel.node;
    if (!n || seen.has(n.id)) continue;
    seen.add(n.id);
    parents.push(n);
  }
  if (parents.length === 0) return null;
  const nonFile = parents.filter((p) => p.kind !== "file");
  const pool = nonFile.length > 0 ? nonFile : parents;
  const span = (n: NodeRef) => Math.max(0, (n.endLine || 0) - (n.startLine || 0));
  pool.sort((a, b) => span(a) - span(b) || a.startLine - b.startLine);
  return pool[0] ?? null;
}

export interface NodeAncestors {
  /** Containing file node id when known. */
  fileId: string | null;
  /** Enclosing non-file containers, outermost first (file excluded). */
  ancestors: NodeRef[];
}

/** Synchronous best-effort ancestors from the detail we already have. */
export function knownAncestors(detail: NodeDetail): NodeAncestors {
  const node = detail.node;
  if (node.kind === "file") return { fileId: node.id, ancestors: [] };
  const parent = findContainingParent(detail);
  let fileId = detail.fileNodeId ?? null;
  const ancestors: NodeRef[] = [];
  if (parent) {
    if (parent.kind === "file") fileId = fileId ?? parent.id;
    else ancestors.push(parent);
  }
  if (!fileId) fileId = getCachedFileNodeId(node.filePath) ?? null;
  return { fileId, ancestors };
}

/**
 * Walks `contains` parents up to the file node (fetching intervening container
 * details from cache/backend) and resolves the file node id when needed.
 * Never throws; stops at cycles, fetch failures, or a depth cap.
 */
export async function resolveAncestors(
  detail: NodeDetail,
  isCancelled?: () => boolean,
): Promise<NodeAncestors> {
  const root = detail.node;
  if (root.kind === "file") return { fileId: root.id, ancestors: [] };

  const ancestorInnerFirst: NodeRef[] = [];
  const seen = new Set<string>([root.id]);
  let fileId: string | null = detail.fileNodeId ?? null;
  let curDetail: NodeDetail | null = detail;

  for (let depth = 0; depth < 8; depth++) {
    if (isCancelled?.()) return { fileId, ancestors: [...ancestorInnerFirst].reverse() };
    const parent = findContainingParent(curDetail);
    if (!parent) break;
    if (parent.kind === "file") {
      fileId = fileId ?? parent.id;
      break;
    }
    if (seen.has(parent.id)) break;
    seen.add(parent.id);
    ancestorInnerFirst.push(parent);
    if (isCancelled?.()) return { fileId, ancestors: [...ancestorInnerFirst].reverse() };
    try {
      curDetail = await fetchNodeDetail(parent.id);
    } catch {
      break;
    }
  }

  if (!fileId) {
    fileId = getCachedFileNodeId(root.filePath) ?? null;
    if (!fileId && !isCancelled?.()) {
      try {
        fileId = await resolveFileNodeId(root.filePath);
      } catch {
        fileId = null;
      }
    }
  }

  return { fileId, ancestors: [...ancestorInnerFirst].reverse() };
}
