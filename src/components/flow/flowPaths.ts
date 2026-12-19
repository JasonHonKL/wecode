// Pure helpers for following root → leaf paths through a laid-out call flow.
// No React, no DOM — easy to reason about and unit-test.

import { FLOW_CARD_H, FLOW_CARD_W, type FlowLayoutResult } from "./flowLayout";

/** Maximum number of distinct paths we list in the path bar. */
export const FLOW_MAX_PATHS = 24;
const MAX_DFS_STEPS = 50_000;
const MAX_TRUNCATED_COUNT = 999;

export interface FlowPathSet {
  paths: string[][];
  /** Distinct root → leaf paths that exist beyond the listed cap. */
  truncatedCount: number;
}

export type FlowFocus =
  | { kind: "path"; index: number }
  | { kind: "prefix"; path: string[]; fromIndex?: number }
  | { kind: "all" };

export interface FlowFocusState {
  /** False for the "all" focus (every node and edge is at full strength). */
  active: boolean;
  /** Active node ids (empty when `active` is false). */
  nodes: Set<string>;
  /** Active edge keys `${source}->${target}` (empty when `active` is false). */
  edges: Set<string>;
  /** Ordered node ids along the focused path / prefix (empty for "all"). */
  order: string[];
}

export interface FlowBounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function edgeKey(source: string, target: string): string {
  return `${source}->${target}`;
}

/**
 * Enumerates distinct root → leaf node-id paths in the laid-out flow graph.
 * Deterministic: follows `layout.edges` order, never revisits a node inside one
 * path (so cycles terminate), dedupes identical routes and caps the list.
 */
export function computeFlowPaths(layout: FlowLayoutResult): FlowPathSet {
  const rootId = layout.nodes.find((n) => n.isRoot)?.node.id ?? layout.nodes[0]?.node.id;
  if (!rootId) return { paths: [], truncatedCount: 0 };

  const adjacency = new Map<string, string[]>();
  for (const item of layout.nodes) adjacency.set(item.node.id, []);
  for (const edge of layout.edges) {
    const list = adjacency.get(edge.source);
    if (!list || !adjacency.has(edge.target)) continue;
    if (!list.includes(edge.target)) list.push(edge.target);
  }

  const paths: string[][] = [];
  const seen = new Set<string>();
  const stack: string[] = [];
  const onPath = new Set<string>();
  let truncatedCount = 0;
  let steps = 0;

  const visit = (id: string) => {
    if (steps > MAX_DFS_STEPS) return;
    steps += 1;
    stack.push(id);
    onPath.add(id);
    const next = (adjacency.get(id) ?? []).filter((target) => !onPath.has(target));
    if (next.length === 0) {
      const key = stack.join("\u0000");
      if (!seen.has(key)) {
        seen.add(key);
        if (paths.length < FLOW_MAX_PATHS) paths.push(stack.slice());
        else truncatedCount = Math.min(MAX_TRUNCATED_COUNT, truncatedCount + 1);
      }
    } else {
      for (const target of next) {
        if (steps > MAX_DFS_STEPS) break;
        visit(target);
      }
    }
    onPath.delete(id);
    stack.pop();
  };

  visit(rootId);
  return { paths, truncatedCount };
}

/** Index of the first listed path containing `nodeId`, or -1. */
export function pathContainingNode(paths: string[][], nodeId: string): number {
  return paths.findIndex((path) => path.includes(nodeId));
}

/** Root → nodeId slice of a path (empty when the node is not on it). */
export function prefixToNode(path: string[], nodeId: string): string[] {
  const idx = path.indexOf(nodeId);
  return idx < 0 ? [] : path.slice(0, idx + 1);
}

/** Whether `prefix` is a leading segment of `path`. */
export function isPathPrefix(prefix: string[], path: string[]): boolean {
  if (prefix.length === 0 || prefix.length > path.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] !== path[i]) return false;
  }
  return true;
}

/** Index of the first path starting with `prefix`, or -1. */
export function pathWithPrefix(paths: string[][], prefix: string[]): number {
  return paths.findIndex((path) => isPathPrefix(prefix, path));
}

/** Ordered node ids a focus refers to ("all" resolves to an empty list). */
export function resolveFocusOrder(focus: FlowFocus, paths: string[][]): string[] {
  if (focus.kind === "all") return [];
  if (focus.kind === "prefix") return focus.path;
  const idx = focus.index >= 0 && focus.index < paths.length ? focus.index : 0;
  return paths[idx] ?? [];
}

/** Resolves a focus into the sets used for dimming nodes/edges in the graph. */
export function deriveFlowFocus(focus: FlowFocus, paths: string[][]): FlowFocusState {
  if (focus.kind === "all") {
    return { active: false, nodes: new Set(), edges: new Set(), order: [] };
  }
  const order = resolveFocusOrder(focus, paths);
  if (order.length === 0) {
    return { active: false, nodes: new Set(), edges: new Set(), order: [] };
  }
  const nodes = new Set(order);
  const edges = new Set<string>();
  for (let i = 1; i < order.length; i++) {
    edges.add(edgeKey(order[i - 1], order[i]));
  }
  return { active: true, nodes, edges, order };
}

const LABEL_HALF_W = 30;
const LABEL_HALF_H = 9;

/**
 * Bounding box (canvas coordinates) enclosing the given node ids and, when
 * `edgeIds` is given, the pill labels of those `${source}->${target}` edges.
 */
export function flowPathBounds(
  layout: FlowLayoutResult,
  ids: string[],
  edgeIds?: Set<string>,
): FlowBounds | null {
  if (ids.length === 0) return null;
  const wanted = new Set(ids);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const item of layout.nodes) {
    if (!wanted.has(item.node.id)) continue;
    minX = Math.min(minX, item.x);
    minY = Math.min(minY, item.y);
    maxX = Math.max(maxX, item.x + FLOW_CARD_W);
    maxY = Math.max(maxY, item.y + FLOW_CARD_H);
  }
  if (edgeIds && edgeIds.size > 0) {
    for (const edge of layout.edges) {
      if (!edgeIds.has(edgeKey(edge.source, edge.target))) continue;
      minX = Math.min(minX, edge.labelX - LABEL_HALF_W);
      maxX = Math.max(maxX, edge.labelX + LABEL_HALF_W);
      minY = Math.min(minY, edge.labelY - LABEL_HALF_H);
      maxY = Math.max(maxY, edge.labelY + LABEL_HALF_H);
    }
  }
  if (!Number.isFinite(minX)) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/** Stable key describing the focused nodes (used to trigger recentering). */
export function focusKeyOf(focus: FlowFocus, paths: string[][]): string {
  if (focus.kind === "all") return "all";
  if (focus.kind === "prefix") return `prefix:${focus.path.join(">")}`;
  const idx = focus.index >= 0 && focus.index < paths.length ? focus.index : 0;
  return `path:${idx}:${(paths[idx] ?? []).join(">")}`;
}
