// Deterministic layered left → right layout for a branching call flow (CallFlowPayload).
// Pure functions only — no React, no DOM — so it is easy to reason about and test.

import { edgeColor, edgeLabel, edgePriority } from "../../lib/kindMeta";
import type { CallFlowPayload, EdgeInfo, EdgeKind, NodeRef } from "../../types/wire";

// Compact cards + tighter columns so a 3–4 step path stays legible when fitted
// into a typical viewport (including with the inspector open).
export const FLOW_CARD_W = 194;
export const FLOW_CARD_H = 60;
export const FLOW_COL_GAP = 62;
export const FLOW_ROW_GAP = 14;
export const FLOW_PAD_X = 20;
export const FLOW_PAD_TOP = 20;
export const FLOW_PAD_BOTTOM = 20;

const LANE_FIRST_GAP = 18;
const LANE_PITCH = 20;
/** Horizontal clearance from a column edge to the vertical gutter used by lane edges. */
const LANE_GUTTER = 14;
const MAX_DEPTH_COL = 24;
const MIN_CANVAS_W = 420;
const MIN_CANVAS_H = 164;

/** Short pill text that fits inside FLOW_COL_GAP (full details live in the title). */
function compactEdgeLabel(edges: EdgeInfo[]): string {
  const first = edges[0];
  const base = edgeLabel(first.kind);
  const line = first.line != null ? ` L${first.line}` : "";
  return edges.length > 1 ? `${base} ×${edges.length}` : `${base}${line}`;
}

export type FlowEdgeRouting = "forward" | "lane";

export interface FlowLayoutNode {
  node: NodeRef;
  depth: number;
  col: number;
  x: number;
  y: number;
  isRoot: boolean;
}

export interface FlowLayoutEdge {
  id: string;
  source: string;
  target: string;
  /** Dominant (highest-priority) edge kind for the pair. */
  kind: EdgeKind;
  /** All parallel edges between the pair, ordered by priority then line. */
  edges: EdgeInfo[];
  color: string;
  routing: FlowEdgeRouting;
  /** SVG path `d`. */
  path: string;
  /** Sampled polyline (forward beziers) or corner points (lane routes) in canvas coordinates. */
  points: Array<{ x: number; y: number }>;
  label: string;
  labelX: number;
  labelY: number;
}

export interface FlowLayoutResult {
  nodes: FlowLayoutNode[];
  edges: FlowLayoutEdge[];
  width: number;
  height: number;
  maxCol: number;
  /** Raw number of non-self-loop call edges represented in the graph. */
  edgeCount: number;
}

interface EdgeGroup {
  source: string;
  target: string;
  edges: EdgeInfo[];
}

function compareNodes(a: NodeRef, b: NodeRef): number {
  return (
    a.name.localeCompare(b.name) ||
    a.filePath.localeCompare(b.filePath) ||
    a.startLine - b.startLine ||
    a.id.localeCompare(b.id)
  );
}

function compareEdgeGroups(
  a: EdgeGroup,
  b: EdgeGroup,
  pos: Map<string, { x: number; y: number }>,
  depthById: Map<string, number>,
): number {
  return (
    depthById.get(a.source)! - depthById.get(b.source)! ||
    pos.get(a.source)!.y - pos.get(b.source)!.y ||
    depthById.get(a.target)! - depthById.get(b.target)! ||
    pos.get(a.target)!.y - pos.get(b.target)!.y ||
    a.source.localeCompare(b.source) ||
    a.target.localeCompare(b.target)
  );
}

interface FlowPoint {
  x: number;
  y: number;
}

function fmt(n: number): string {
  const r = Math.round(n * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

/** Orthogonal polyline with softly rounded corners. */
function roundedOrthoPath(points: FlowPoint[], radius = 8): string {
  // Collapse duplicate / collinear points first.
  const pts: FlowPoint[] = [];
  for (const p of points) {
    const last = pts[pts.length - 1];
    if (last && Math.abs(last.x - p.x) < 0.01 && Math.abs(last.y - p.y) < 0.01) continue;
    while (pts.length >= 2) {
      const a = pts[pts.length - 2];
      const b = pts[pts.length - 1];
      const sameX = Math.abs(a.x - b.x) < 0.01 && Math.abs(b.x - p.x) < 0.01;
      const sameY = Math.abs(a.y - b.y) < 0.01 && Math.abs(b.y - p.y) < 0.01;
      if (sameX || sameY) pts.pop();
      else break;
    }
    pts.push(p);
  }
  if (pts.length === 0) return "";
  let d = `M ${fmt(pts[0].x)} ${fmt(pts[0].y)}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1];
    const cur = pts[i];
    const next = pts[i + 1];
    const lenIn = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    const lenOut = Math.hypot(next.x - cur.x, next.y - cur.y);
    const r = Math.min(radius, lenIn / 2, lenOut / 2);
    if (r < 0.5) {
      d += ` L ${fmt(cur.x)} ${fmt(cur.y)}`;
      continue;
    }
    const inX = cur.x + ((prev.x - cur.x) / lenIn) * r;
    const inY = cur.y + ((prev.y - cur.y) / lenIn) * r;
    const outX = cur.x + ((next.x - cur.x) / lenOut) * r;
    const outY = cur.y + ((next.y - cur.y) / lenOut) * r;
    d += ` L ${fmt(inX)} ${fmt(inY)} Q ${fmt(cur.x)} ${fmt(cur.y)} ${fmt(outX)} ${fmt(outY)}`;
  }
  const last = pts[pts.length - 1];
  return `${d} L ${fmt(last.x)} ${fmt(last.y)}`;
}

/** Cubic bezier that leaves the right side of `source` and enters the left side of `target`. */
function forwardPath(
  source: { x: number; y: number },
  target: { x: number; y: number },
): { d: string; labelX: number; labelY: number; points: FlowPoint[] } {
  const x0 = source.x + FLOW_CARD_W;
  const y0 = source.y + FLOW_CARD_H / 2;
  const x3 = target.x - 2;
  const y3 = target.y + FLOW_CARD_H / 2;
  const span = Math.max(36, (x3 - x0) * 0.5);
  const c1x = x0 + span;
  const c2x = x3 - span;
  const points: FlowPoint[] = [];
  const STEPS = 16;
  for (let i = 0; i <= STEPS; i++) {
    const t = i / STEPS;
    const u = 1 - t;
    points.push({
      x: u * u * u * x0 + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * x3,
      y: u * u * u * y0 + 3 * u * u * t * y0 + 3 * u * t * t * y3 + t * t * t * y3,
    });
  }
  return {
    d: `M ${x0} ${y0} C ${c1x} ${y0}, ${c2x} ${y3}, ${x3} ${y3}`,
    labelX: (x0 + x3) / 2,
    labelY: (y0 + y3) / 2,
    points,
  };
}

/**
 * Route below every card through the inter-column gutters (backward calls,
 * same-column calls and multi-column jumps). Leaves the source's right edge into
 * the vertical gutter right of its column, drops to a lane below all cards,
 * travels horizontally to the gutter left of the target's column, rises to the
 * target's vertical centre and enters the target's left edge — so the path never
 * passes through cards stacked in the same column.
 */
function lanePath(
  source: { x: number; y: number },
  target: { x: number; y: number },
  laneY: number,
): { d: string; labelX: number; labelY: number; points: FlowPoint[] } {
  const y0 = source.y + FLOW_CARD_H / 2;
  const y3 = target.y + FLOW_CARD_H / 2;
  const sx = source.x + FLOW_CARD_W;
  const g1 = source.x + FLOW_CARD_W + LANE_GUTTER;
  const g2 = target.x - LANE_GUTTER;
  const tx = target.x;
  const points: FlowPoint[] = [
    { x: sx, y: y0 },
    { x: g1, y: y0 },
    { x: g1, y: laneY },
    { x: g2, y: laneY },
    { x: g2, y: y3 },
    { x: tx, y: y3 },
  ];
  return {
    d: roundedOrthoPath(points),
    labelX: (g1 + g2) / 2,
    labelY: laneY,
    points,
  };
}

export function layoutCallFlow(payload: CallFlowPayload): FlowLayoutResult {
  const root = payload.root;
  const nodeById = new Map<string, NodeRef>();
  const depthById = new Map<string, number>();
  nodeById.set(root.id, root);
  depthById.set(root.id, 0);

  // 1. Collect unique nodes with their minimum depth (root pinned at depth 0).
  for (const item of payload.nodes ?? []) {
    const node = item?.node;
    if (!node || !node.id) continue;
    if (!nodeById.has(node.id)) nodeById.set(node.id, node);
    if (node.id === root.id) continue;
    const raw = Number(item.depth);
    const d = Number.isFinite(raw) ? Math.min(MAX_DEPTH_COL, Math.max(1, Math.round(raw))) : 1;
    const prev = depthById.get(node.id);
    if (prev == null || d < prev) depthById.set(node.id, d);
  }

  // 2. Aggregate parallel edges per ordered pair; drop self-loops and dangling edges.
  const groups = new Map<string, EdgeGroup>();
  let edgeCount = 0;
  for (const e of payload.edges ?? []) {
    if (!e || !e.source || !e.target || e.source === e.target) continue;
    if (!depthById.has(e.source) || !depthById.has(e.target)) continue;
    edgeCount += 1;
    const key = `${e.source}\u0000${e.target}`;
    const existing = groups.get(key);
    if (existing) existing.edges.push(e);
    else groups.set(key, { source: e.source, target: e.target, edges: [e] });
  }
  const groupList = Array.from(groups.values());
  for (const g of groupList) {
    g.edges.sort(
      (a, b) =>
        edgePriority(a.kind) - edgePriority(b.kind) ||
        (a.line ?? Number.MAX_SAFE_INTEGER) - (b.line ?? Number.MAX_SAFE_INTEGER) ||
        a.kind.localeCompare(b.kind),
    );
  }

  // Undirected-ish parent links used to order and align each column.
  const parentsOf = new Map<string, string[]>();
  for (const g of groupList) {
    const list = parentsOf.get(g.target);
    if (list) list.push(g.source);
    else parentsOf.set(g.target, [g.source]);
  }

  // 3. Place columns left → right.
  const maxDepth = Math.max(0, ...Array.from(depthById.values()));
  const cols: string[][] = Array.from({ length: maxDepth + 1 }, () => []);
  for (const [id, d] of depthById) cols[d].push(id);

  const colX = (col: number) => FLOW_PAD_X + col * (FLOW_CARD_W + FLOW_COL_GAP);
  const pitch = FLOW_CARD_H + FLOW_ROW_GAP;
  const pos = new Map<string, { x: number; y: number }>();
  const orderedCols: string[][] = [];

  for (let col = 0; col <= maxDepth; col++) {
    const ids = cols[col];
    if (col === 0) {
      ids.sort((a, b) =>
        a === root.id ? -1 : b === root.id ? 1 : compareNodes(nodeById.get(a)!, nodeById.get(b)!),
      );
      for (let i = 0; i < ids.length; i++) {
        pos.set(ids[i], { x: colX(0), y: FLOW_PAD_TOP + i * pitch });
      }
      orderedCols.push(ids);
      continue;
    }

    // Desired y: average center of parents in the previous column (fall back to any earlier parent).
    const desiredById = new Map<string, { hasParent: boolean; desired: number }>();
    for (const id of ids) {
      const parents = (parentsOf.get(id) ?? []).filter(
        (p) => depthById.get(p)! < col && pos.has(p),
      );
      const prevCol = parents.filter((p) => depthById.get(p) === col - 1);
      const use = prevCol.length > 0 ? prevCol : parents;
      if (use.length === 0) {
        desiredById.set(id, { hasParent: false, desired: FLOW_PAD_TOP });
        continue;
      }
      let sum = 0;
      for (const p of use) sum += pos.get(p)!.y + FLOW_CARD_H / 2;
      desiredById.set(id, { hasParent: true, desired: sum / use.length - FLOW_CARD_H / 2 });
    }

    ids.sort((a, b) => {
      const ma = desiredById.get(a)!;
      const mb = desiredById.get(b)!;
      return (
        Number(mb.hasParent) - Number(ma.hasParent) ||
        ma.desired - mb.desired ||
        compareNodes(nodeById.get(a)!, nodeById.get(b)!)
      );
    });

    // Greedy down-pass enforces a minimum gap; up-pass tightens without changing order.
    const ys: number[] = new Array(ids.length);
    for (let i = 0; i < ids.length; i++) {
      const want = desiredById.get(ids[i])!.desired;
      ys[i] = i === 0 ? want : Math.max(want, ys[i - 1] + pitch);
    }
    for (let i = ids.length - 2; i >= 0; i--) {
      ys[i] = Math.min(ys[i], ys[i + 1] - pitch);
    }
    // Center the placed block around the average desired position, never above the top pad.
    let desiredSum = 0;
    for (const id of ids) desiredSum += desiredById.get(id)!.desired;
    const meanDesiredCenter = desiredSum / ids.length + FLOW_CARD_H / 2;
    const meanPlacedCenter = (ys[0] + ys[ids.length - 1]) / 2 + FLOW_CARD_H / 2;
    let shift = meanDesiredCenter - meanPlacedCenter;
    shift = Math.max(shift, FLOW_PAD_TOP - ys[0]);
    for (let i = 0; i < ids.length; i++) {
      pos.set(ids[i], { x: colX(col), y: ys[i] + shift });
    }
    orderedCols.push(ids);
  }

  // 4. Materialise nodes.
  const nodes: FlowLayoutNode[] = [];
  for (let col = 0; col < orderedCols.length; col++) {
    for (const id of orderedCols[col]) {
      const p = pos.get(id)!;
      nodes.push({
        node: nodeById.get(id)!,
        depth: depthById.get(id)!,
        col: depthById.get(id)!,
        x: p.x,
        y: p.y,
        isRoot: id === root.id,
      });
    }
  }
  nodes.sort((a, b) => a.col - b.col || a.y - b.y || compareNodes(a.node, b.node));

  // 5. Route edges: column-adjacent edges as beziers, all others below the cards.
  const forwardGroups: EdgeGroup[] = [];
  const laneGroups: EdgeGroup[] = [];
  for (const g of groupList) {
    const sc = depthById.get(g.source)!;
    const tc = depthById.get(g.target)!;
    if (tc === sc + 1) forwardGroups.push(g);
    else laneGroups.push(g);
  }
  forwardGroups.sort((a, b) => compareEdgeGroups(a, b, pos, depthById));
  laneGroups.sort((a, b) => compareEdgeGroups(a, b, pos, depthById));

  let contentBottom = FLOW_PAD_TOP + FLOW_CARD_H;
  let contentRight = FLOW_PAD_X + FLOW_CARD_W;
  for (const n of nodes) {
    contentBottom = Math.max(contentBottom, n.y + FLOW_CARD_H);
    contentRight = Math.max(contentRight, n.x + FLOW_CARD_W);
  }

  const edges: FlowLayoutEdge[] = [];
  for (const g of forwardGroups) {
    const primary = g.edges[0];
    const geo = forwardPath(pos.get(g.source)!, pos.get(g.target)!);
    edges.push({
      id: `${g.source}->${g.target}`,
      source: g.source,
      target: g.target,
      kind: primary.kind,
      edges: g.edges,
      color: edgeColor(primary.kind),
      routing: "forward",
      path: geo.d,
      points: geo.points,
      label: compactEdgeLabel(g.edges),
      labelX: geo.labelX,
      labelY: geo.labelY,
    });
  }

  let lastLaneY = contentBottom;
  laneGroups.forEach((g, i) => {
    const primary = g.edges[0];
    const laneY = contentBottom + LANE_FIRST_GAP + i * LANE_PITCH;
    lastLaneY = laneY;
    const geo = lanePath(pos.get(g.source)!, pos.get(g.target)!, laneY);
    edges.push({
      id: `${g.source}->${g.target}`,
      source: g.source,
      target: g.target,
      kind: primary.kind,
      edges: g.edges,
      color: edgeColor(primary.kind),
      routing: "lane",
      path: geo.d,
      points: geo.points,
      label: compactEdgeLabel(g.edges),
      labelX: geo.labelX,
      labelY: geo.labelY,
    });
  });

  const width = Math.max(MIN_CANVAS_W, contentRight + FLOW_PAD_X);
  const height = Math.max(
    MIN_CANVAS_H,
    laneGroups.length > 0 ? lastLaneY + 18 + 18 : contentBottom + FLOW_PAD_BOTTOM,
  );

  return { nodes, edges, width, height, maxCol: maxDepth, edgeCount };
}
