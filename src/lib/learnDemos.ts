// Graph helpers, geometry and live-project models for the Learn view's
// interactive demos and labs. Every node and edge shown comes from the indexed
// project graph (no sample data).

import type { CallFlowPayload, LearnGraphPayload, NodeKind } from "../types/wire";

export interface DemoNode {
  id: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DemoEdge {
  id: string;
  source: string;
  target: string;
  kind: string;
  bend?: number;
}

export interface DemoFlowEdge {
  source: string;
  target: string;
  kind: string;
}

function r(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Shortens a straight (or bent) edge so its ends sit just outside the node boxes. */
export function trimEdge(
  a: DemoNode,
  b: DemoNode,
): { x1: number; y1: number; x2: number; y2: number; ux: number; uy: number } {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const exit = (w: number, h: number) => {
    const tx = Math.abs(ux) > 1e-4 ? w / 2 / Math.abs(ux) : Infinity;
    const ty = Math.abs(uy) > 1e-4 ? h / 2 / Math.abs(uy) : Infinity;
    return Math.min(tx, ty);
  };
  const gap = 4;
  const t1 = exit(a.w, a.h) + gap;
  const t2 = exit(b.w, b.h) + gap;
  return {
    x1: a.x + ux * t1,
    y1: a.y + uy * t1,
    x2: b.x - ux * t2,
    y2: b.y - uy * t2,
    ux,
    uy,
  };
}

/** SVG path `d` for an edge between two positioned nodes (positive bend curves to one side). */
export function edgePath(a: DemoNode, b: DemoNode, bend = 0): string {
  const { x1, y1, x2, y2, ux, uy } = trimEdge(a, b);
  if (!bend) return `M ${r(x1)} ${r(y1)} L ${r(x2)} ${r(y2)}`;
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  const cx = mx - uy * bend;
  const cy = my + ux * bend;
  return `M ${r(x1)} ${r(y1)} Q ${r(cx)} ${r(cy)} ${r(x2)} ${r(y2)}`;
}

/** Sorted unique direct callers of `id` over "calls" edges (self-calls count). */
export function demoCallers(edges: DemoFlowEdge[], id: string): string[] {
  const callers = new Set<string>();
  for (const edge of edges) {
    if (edge.kind === "calls" && edge.target === id) callers.add(edge.source);
  }
  return Array.from(callers).sort();
}

/** Map of node id → hop depth (1..maxDepth) reachable from `start` over "calls" edges only. */
export function demoReachableLayers(
  edges: DemoFlowEdge[],
  start: string,
  maxDepth: number,
): Record<string, number> {
  if (maxDepth <= 0) return {};
  const next = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.kind !== "calls") continue;
    const list = next.get(edge.source) ?? [];
    list.push(edge.target);
    next.set(edge.source, list);
  }
  const layers: Record<string, number> = {};
  let frontier = [start];
  for (let depth = 1; depth <= maxDepth; depth++) {
    const upcoming: string[] = [];
    for (const node of frontier) {
      for (const target of next.get(node) ?? []) {
        if (target === start || layers[target] !== undefined) continue;
        layers[target] = depth;
        upcoming.push(target);
      }
    }
    if (upcoming.length === 0) break;
    frontier = upcoming;
  }
  return layers;
}

export interface ShortestPathInfo {
  path: string[] | null;
  /** True when more than one shortest path exists (alphabetical tie-break picked one). */
  tie: boolean;
  /** Discovery order of a sorted-neighbour BFS (for the Play animation). */
  exploredOrder: string[];
}

/** Shortest path over "calls" edges with lexicographic tie-breaking, plus BFS discovery order. */
export function demoShortestPathInfo(
  edges: DemoFlowEdge[],
  from: string,
  to: string,
): ShortestPathInfo {
  const next = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.kind !== "calls") continue;
    const list = next.get(edge.source) ?? [];
    list.push(edge.target);
    next.set(edge.source, list);
  }
  for (const list of next.values()) {
    list.sort();
    for (let i = list.length - 1; i > 0; i--) {
      if (list[i] === list[i - 1]) list.splice(i, 1);
    }
  }
  if (from === to) {
    return { path: [from], tie: false, exploredOrder: [from] };
  }
  const dist = new Map<string, number>([[from, 0]]);
  const ways = new Map<string, number>([[from, 1]]);
  const parent = new Map<string, string>();
  const exploredOrder: string[] = [];
  const queue: string[] = [from];
  let found = false;
  while (queue.length > 0) {
    const node = queue.shift() as string;
    exploredOrder.push(node);
    for (const target of next.get(node) ?? []) {
      if (!dist.has(target)) {
        dist.set(target, (dist.get(node) as number) + 1);
        parent.set(target, node);
        queue.push(target);
        if (target === to) found = true;
      }
      if (dist.get(target) === (dist.get(node) as number) + 1) {
        ways.set(target, Math.min(2, (ways.get(target) ?? 0) + (ways.get(node) ?? 0)));
      }
    }
    if (found && node === to) break;
    // Keep exploring only until the layer that contains `to` has been processed.
    if (found && queue.length > 0 && (dist.get(queue[0]) as number) > (dist.get(to) as number)) {
      break;
    }
  }
  if (!dist.has(to)) return { path: null, tie: false, exploredOrder };
  const path: string[] = [];
  let cursor: string | undefined = to;
  while (cursor !== undefined) {
    path.push(cursor);
    if (cursor === from) break;
    cursor = parent.get(cursor);
  }
  path.reverse();
  // Only keep the exploration up to the target discovery for a snappy animation.
  const targetIdx = exploredOrder.indexOf(to);
  const trimmedExplored = targetIdx >= 0 ? exploredOrder.slice(0, targetIdx + 1) : exploredOrder;
  return { path, tie: (ways.get(to) ?? 0) > 1, exploredOrder: trimmedExplored };
}

export interface DemoHubRank {
  id: string;
  callers: string[];
  count: number;
}

/** Targets with at least one other caller, ranked by distinct caller count then id. */
export function demoHubRanking(edges: DemoFlowEdge[], limit: number): DemoHubRank[] {
  if (limit <= 0) return [];
  const callersByTarget = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (edge.kind !== "calls" || edge.source === edge.target) continue;
    const set = callersByTarget.get(edge.target) ?? new Set<string>();
    set.add(edge.source);
    callersByTarget.set(edge.target, set);
  }
  return Array.from(callersByTarget.entries())
    .filter(([, callers]) => callers.size > 0)
    .map(([id, callers]) => ({ id, callers: Array.from(callers).sort(), count: callers.size }))
    .sort((a, b) => b.count - a.count || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, limit);
}

// ---------------------------------------------------------------------------
// Live project graph → demo / lab models (no sample data)
// ---------------------------------------------------------------------------

export interface ShapeGraphNode extends DemoNode {
  real: boolean;
}

export interface ShapeGraphEdge extends DemoEdge {}

export interface ShapeGraph {
  nodes: ShapeGraphNode[];
  edges: ShapeGraphEdge[];
}

const SHAPE_W = 620;
const SHAPE_H = 190;

function textUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    units += /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch) ? 1.85 : 1;
  }
  return units;
}

function nodeWidth(label: string): number {
  return Math.min(124, Math.max(48, 22 + textUnits(label) * 7.4));
}

/** Lays real nodes out left → right by BFS depth inside a 620 × 190 SVG box. */
export function layoutShapeGraph(
  rawNodes: { id: string; label: string; real: boolean }[],
  rawEdges: { source: string; target: string }[],
): ShapeGraph {
  const ids = new Set(rawNodes.map((n) => n.id));
  const adj = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const n of rawNodes) indegree.set(n.id, 0);
  for (const e of rawEdges) {
    if (!ids.has(e.source) || !ids.has(e.target)) continue;
    const list = adj.get(e.source) ?? [];
    list.push(e.target);
    adj.set(e.source, list);
    indegree.set(e.target, (indegree.get(e.target) ?? 0) + 1);
  }
  const roots = rawNodes.filter((n) => (indegree.get(n.id) ?? 0) === 0);
  const startOrder = [...roots.map((n) => n.id), ...rawNodes.map((n) => n.id)];
  const depth = new Map<string, number>();
  for (const start of startOrder) {
    if (depth.has(start)) continue;
    depth.set(start, 0);
    const queue = [start];
    while (queue.length > 0) {
      const cur = queue.shift() as string;
      const d = depth.get(cur) as number;
      for (const target of adj.get(cur) ?? []) {
        if (depth.has(target)) continue;
        depth.set(target, d + 1);
        queue.push(target);
      }
    }
  }
  for (const n of rawNodes) {
    if (!depth.has(n.id)) depth.set(n.id, 0);
  }
  const maxDepth = Math.max(0, ...Array.from(depth.values()));
  const columns: { id: string; label: string; real: boolean }[][] = Array.from(
    { length: maxDepth + 1 },
    () => [],
  );
  for (const n of rawNodes) columns[depth.get(n.id) ?? 0].push(n);
  const marginX = maxDepth === 0 ? SHAPE_W / 2 : 64;
  const stepX = maxDepth === 0 ? 0 : (SHAPE_W - marginX * 2) / maxDepth;
  const nodeMap = new Map<string, ShapeGraphNode>();
  for (let col = 0; col < columns.length; col++) {
    const items = columns[col];
    const count = items.length;
    const gap = Math.min(36, (SHAPE_H - 48) / Math.max(1, count));
    for (let i = 0; i < count; i++) {
      const item = items[i];
      const w = nodeWidth(item.label);
      const x = r(marginX + col * stepX);
      const y = Math.round(SHAPE_H / 2 + (i - (count - 1) / 2) * gap);
      nodeMap.set(item.id, {
        id: item.id,
        label: item.label,
        x: Math.min(SHAPE_W - w / 2 - 4, Math.max(w / 2 + 4, x)),
        y,
        w,
        h: 26,
        real: item.real,
      });
    }
  }
  const seen = new Set<string>();
  const edges: ShapeGraphEdge[] = [];
  for (const e of rawEdges) {
    if (!ids.has(e.source) || !ids.has(e.target) || e.source === e.target) continue;
    const key = `${e.source}->${e.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ id: key, source: e.source, target: e.target, kind: "calls" });
  }
  return { nodes: Array.from(nodeMap.values()), edges };
}

function shapeFromFlow(flow: CallFlowPayload | null): ShapeGraph | null {
  if (!flow || !Array.isArray(flow.nodes) || flow.nodes.length < 2) return null;
  const byId = new Map(flow.nodes.map((n) => [n.node.id, n]));
  const allEdges = (flow.edges ?? []).filter(
    (e) =>
      byId.has(e.source) &&
      byId.has(e.target) &&
      e.source !== e.target &&
      (e.kind === "calls" || e.kind === "instantiates"),
  );
  if (allEdges.length === 0) return null;
  const degree = new Map<string, number>();
  for (const e of allEdges) {
    degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
    degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
  }
  const candidates = Array.from(byId.values())
    .filter((n) => degree.has(n.node.id))
    .sort(
      (a, b) =>
        a.depth - b.depth ||
        (degree.get(b.node.id) ?? 0) - (degree.get(a.node.id) ?? 0) ||
        a.node.name.localeCompare(b.node.name),
    );
  const picked = new Map<string, (typeof candidates)[number]>();
  if (flow.root?.id && byId.has(flow.root.id)) picked.set(flow.root.id, byId.get(flow.root.id)!);
  for (const item of candidates) {
    if (picked.size >= 8) break;
    picked.set(item.node.id, item);
  }
  const rawNodes = Array.from(picked.values()).map((item) => ({
    id: item.node.id,
    label: item.node.name || item.node.qualifiedName || item.node.id,
    real: true,
  }));
  const rawEdges = allEdges.filter((e) => picked.has(e.source) && picked.has(e.target));
  if (rawNodes.length < 2 || rawEdges.length === 0) return null;
  const graph = layoutShapeGraph(rawNodes, rawEdges);
  return graph.edges.length > 0 ? graph : null;
}

function shapeFromLive(live: LearnGraphPayload | null): ShapeGraph | null {
  if (!live || live.nodes.length < 2) return null;
  const nodes = live.nodes.slice(0, 8);
  const ids = new Set(nodes.map((n) => n.id));
  const calls = live.edges.filter(
    (e) => e.kind === "calls" && ids.has(e.source) && ids.has(e.target) && e.source !== e.target,
  );
  if (calls.length === 0) return null;
  const rawNodes = nodes.map((n) => ({
    id: n.id,
    label: n.name || n.qualifiedName || n.id,
    real: true,
  }));
  const graph = layoutShapeGraph(rawNodes, calls);
  return graph.edges.length > 0 ? graph : null;
}

/** Builds the step-1 mini graph from live project data (real flow or real Learn slice). */
export function buildShapeGraph(
  flow: CallFlowPayload | null,
  live: LearnGraphPayload | null,
): ShapeGraph | null {
  return shapeFromFlow(flow) ?? shapeFromLive(live);
}

export interface FlowStep {
  id: string;
  label: string;
  kind: NodeKind | "function" | "file";
  real: boolean;
  filePath?: string;
  startLine?: number;
  endLine?: number;
}

export interface FlowChain {
  steps: FlowStep[];
}

function flowChainFromFlow(flow: CallFlowPayload | null): FlowChain | null {
  if (!flow || !Array.isArray(flow.nodes) || flow.nodes.length < 2) return null;
  const byId = new Map(flow.nodes.map((n) => [n.node.id, n]));
  const adj = new Map<string, string[]>();
  for (const e of flow.edges ?? []) {
    if (!byId.has(e.source) || !byId.has(e.target) || e.source === e.target) continue;
    const list = adj.get(e.source) ?? [];
    if (!list.includes(e.target)) list.push(e.target);
    adj.set(e.source, list);
  }
  const rootId = byId.has(flow.root?.id) ? flow.root.id : flow.nodes[0].node.id;
  const memo = new Map<string, string[]>();
  const bestFrom = (id: string, visiting: Set<string>): string[] => {
    const cached = memo.get(id);
    if (cached) return cached;
    if (visiting.has(id)) return [];
    visiting.add(id);
    let best: string[] = [];
    for (const target of adj.get(id) ?? []) {
      const child = bestFrom(target, visiting);
      if (child.length > best.length) best = child;
      if (best.length >= 3) break;
    }
    visiting.delete(id);
    const result = [id, ...best].slice(0, 4);
    memo.set(id, result);
    return result;
  };
  const chain = bestFrom(rootId, new Set());
  if (chain.length < 2) return null;
  return {
    steps: chain.map((id) => {
      const item = byId.get(id);
      return {
        id,
        label: item?.node.name || item?.node.qualifiedName || id.slice(0, 12),
        kind: (item?.node.kind ?? "function") as NodeKind,
        real: Boolean(item),
        filePath: item?.node.filePath,
        startLine: item?.node.startLine,
        endLine: item?.node.endLine,
      };
    }),
  };
}

function flowChainFromLive(live: LearnGraphPayload | null): FlowChain | null {
  if (!live || live.nodes.length < 2) return null;
  const byId = new Map(live.nodes.map((n) => [n.id, n]));
  const adj = new Map<string, string[]>();
  const incoming = new Set<string>();
  for (const e of live.edges) {
    if (e.kind !== "calls" || !byId.has(e.source) || !byId.has(e.target) || e.source === e.target) continue;
    const list = adj.get(e.source) ?? [];
    if (!list.includes(e.target)) list.push(e.target);
    adj.set(e.source, list);
    incoming.add(e.target);
  }
  const roots = live.nodes.filter((n) => !incoming.has(n.id) && (adj.get(n.id)?.length ?? 0) > 0);
  const starts = roots.length > 0 ? roots : live.nodes.filter((n) => (adj.get(n.id)?.length ?? 0) > 0);
  const memo = new Map<string, string[]>();
  const bestFrom = (id: string, visiting: Set<string>): string[] => {
    const cached = memo.get(id);
    if (cached) return cached;
    if (visiting.has(id)) return [];
    visiting.add(id);
    let best: string[] = [];
    for (const target of adj.get(id) ?? []) {
      const child = bestFrom(target, visiting);
      if (child.length > best.length) best = child;
      if (best.length >= 3) break;
    }
    visiting.delete(id);
    const result = [id, ...best].slice(0, 4);
    memo.set(id, result);
    return result;
  };
  let chain: string[] = [];
  for (const start of starts) {
    const candidate = bestFrom(start.id, new Set());
    if (candidate.length > chain.length) chain = candidate;
  }
  if (chain.length < 2) {
    const edge = live.edges.find(
      (e) => e.kind === "calls" && byId.has(e.source) && byId.has(e.target) && e.source !== e.target,
    );
    if (edge) chain = [edge.source, edge.target];
  }
  if (chain.length < 2) return null;
  return {
    steps: chain.map((id) => {
      const node = byId.get(id);
      return {
        id,
        label: node?.name || node?.qualifiedName || id,
        kind: (node?.kind ?? "function") as NodeKind,
        real: Boolean(node),
        filePath: node?.filePath,
        startLine: node?.startLine,
        endLine: node?.endLine,
      };
    }),
  };
}

/** Picks a short real root → … → leaf chain (up to 4 cards) from the flow or live slice. */
export function buildFlowChain(
  flow: CallFlowPayload | null,
  live: LearnGraphPayload | null,
): FlowChain | null {
  return flowChainFromFlow(flow) ?? flowChainFromLive(live);
}

// ---------------------------------------------------------------------------
// Live graph → lab graph model (labels are unique real symbol names)
// ---------------------------------------------------------------------------

export interface LiveLabEdge {
  source: string;
  target: string;
  kind: string;
}

export interface LiveLabGraph {
  /** Positioned demo nodes; `id` is the unique real symbol label. */
  nodes: DemoNode[];
  /** Every real edge between selected nodes (calls + non-calls). */
  edges: DemoEdge[];
  /** Real `calls` edges keyed by symbol label. */
  calls: DemoFlowEdge[];
  /** Real edges for the lab tests (JSON-friendly). */
  labEdges: LiveLabEdge[];
  hasNonCalls: boolean;
}

/** Turns a live LearnGraphPayload into positioned graph models for demos and labs. */
export function buildLiveLabGraph(payload: LearnGraphPayload | null): LiveLabGraph | null {
  if (!payload || payload.nodes.length < 2 || payload.edges.length === 0) return null;
  const used = new Set<string>();
  const labelOf = new Map<string, string>();
  for (const node of payload.nodes) {
    const base = (node.name || node.qualifiedName || node.id).trim() || "symbol";
    let label = base;
    let n = 2;
    while (used.has(label)) {
      label = `${base} ${n}`;
      n += 1;
    }
    used.add(label);
    labelOf.set(node.id, label);
  }
  const seen = new Set<string>();
  const labEdges: LiveLabEdge[] = [];
  for (const edge of payload.edges) {
    const source = labelOf.get(edge.source);
    const target = labelOf.get(edge.target);
    if (!source || !target || source === target) continue;
    const kind = String(edge.kind || "calls");
    const key = `${source}\u0000${target}\u0000${kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    labEdges.push({ source, target, kind });
  }
  const callEdges = labEdges.filter((e) => e.kind === "calls");
  if (callEdges.length === 0) return null;

  const rawNodes = Array.from(labelOf.values()).map((label) => ({
    id: label,
    label,
    real: true,
  }));
  const shape = layoutShapeGraph(rawNodes, callEdges);
  const nodeById = new Map(shape.nodes.map((node) => [node.id, node]));
  const nodes: DemoNode[] = shape.nodes.map((node) => ({
    id: node.id,
    label: node.label,
    x: node.x,
    y: node.y,
    w: node.w,
    h: node.h,
  }));

  const pairCount = new Map<string, number>();
  const edges: DemoEdge[] = [];
  for (const edge of labEdges) {
    const a = nodeById.get(edge.source);
    const b = nodeById.get(edge.target);
    if (!a || !b) continue;
    let bend = 0;
    if (b.x < a.x - 6) bend = 48;
    else if (Math.abs(b.x - a.x) <= 6) bend = 38;
    const pairKey = `${edge.source}->${edge.target}`;
    const ordinal = pairCount.get(pairKey) ?? 0;
    pairCount.set(pairKey, ordinal + 1);
    if (ordinal > 0) bend = (ordinal % 2 === 1 ? 1 : -1) * 18 * Math.ceil(ordinal / 2);
    edges.push({
      id: `${edge.source}->${edge.target}:${edge.kind}:${ordinal}`,
      source: edge.source,
      target: edge.target,
      kind: edge.kind,
      bend,
    });
  }
  return {
    nodes,
    edges,
    calls: callEdges.map((e) => ({ source: e.source, target: e.target, kind: e.kind })),
    labEdges,
    hasNonCalls: labEdges.some((e) => e.kind !== "calls"),
  };
}
