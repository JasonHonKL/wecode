// Sample data, graph helpers and geometry for the Learn view's interactive
// demos. The lab demos are illustrative and independent from the learner's
// editor code; the roadmap demos prefer real project data and fall back to the
// small samples below.

import type { CallFlowPayload, NodeKind } from "../types/wire";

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

// ---------------------------------------------------------------------------
// Fixed sample graph used by the four lab demos
// ---------------------------------------------------------------------------
// 6 nodes, 8 "calls" edges (including a duplicate caller ui → validate twice,
// a 2-hop branch, a cycle validate → normalize → save → retry → validate, and
// a shortest-path tie via normalize vs log) plus one non-call (imports) edge.

export const LAB_DEMO_NODES: DemoNode[] = [
  { id: "ui", label: "ui", x: 46, y: 78, w: 54, h: 28 },
  { id: "validate", label: "validate", x: 156, y: 114, w: 86, h: 28 },
  { id: "normalize", label: "normalize", x: 288, y: 52, w: 94, h: 28 },
  { id: "log", label: "log", x: 288, y: 164, w: 54, h: 28 },
  { id: "save", label: "save", x: 414, y: 114, w: 58, h: 28 },
  { id: "retry", label: "retry", x: 488, y: 192, w: 58, h: 28 },
];

export const LAB_DEMO_EDGES: DemoEdge[] = [
  { id: "e1", source: "ui", target: "validate", kind: "calls", bend: 13 },
  { id: "e2", source: "ui", target: "validate", kind: "calls", bend: -13 },
  { id: "e3", source: "ui", target: "save", kind: "imports", bend: -46 },
  { id: "e4", source: "validate", target: "normalize", kind: "calls" },
  { id: "e5", source: "validate", target: "log", kind: "calls" },
  { id: "e6", source: "normalize", target: "save", kind: "calls" },
  { id: "e7", source: "log", target: "save", kind: "calls" },
  { id: "e8", source: "save", target: "retry", kind: "calls" },
  { id: "e9", source: "retry", target: "validate", kind: "calls", bend: -70 },
];

export const LAB_DEMO_CALLS: DemoFlowEdge[] = LAB_DEMO_EDGES.filter((e) => e.kind === "calls").map(
  (e) => ({ source: e.source, target: e.target, kind: e.kind }),
);

export function demoNodeById(id: string): DemoNode | undefined {
  return LAB_DEMO_NODES.find((node) => node.id === id);
}

export function demoEdgeD(edge: DemoEdge): string {
  const a = demoNodeById(edge.source);
  const b = demoNodeById(edge.target);
  if (!a || !b) return "";
  return edgePath(a, b, edge.bend ?? 0);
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
// Roadmap demo models (real project data with small sample fallbacks)
// ---------------------------------------------------------------------------

export interface ShapeGraphNode extends DemoNode {
  real: boolean;
}

export interface ShapeGraphEdge extends DemoEdge {}

export interface ShapeGraph {
  nodes: ShapeGraphNode[];
  edges: ShapeGraphEdge[];
  isSample: boolean;
}

const SAMPLE_SHAPE: { nodes: { id: string; label: string }[]; edges: { source: string; target: string }[] } = {
  nodes: [
    { id: "sample:main.tsx", label: "main.tsx" },
    { id: "sample:bootstrap", label: "bootstrap" },
    { id: "sample:mountApp", label: "mountApp" },
    { id: "sample:App", label: "App" },
    { id: "sample:GraphView", label: "GraphView" },
    { id: "sample:Overview", label: "Overview" },
  ],
  edges: [
    { source: "sample:main.tsx", target: "sample:bootstrap" },
    { source: "sample:bootstrap", target: "sample:mountApp" },
    { source: "sample:mountApp", target: "sample:App" },
    { source: "sample:App", target: "sample:GraphView" },
    { source: "sample:App", target: "sample:Overview" },
  ],
};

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
  return Math.min(124, Math.max(54, 22 + textUnits(label) * 7.4));
}

/** Lays nodes out left → right by BFS depth inside a 560 × 190 SVG box. */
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
  const startOrder = [
    ...roots.map((n) => n.id),
    ...rawNodes.map((n) => n.id),
  ];
  const depth = new Map<string, number>();
  for (const start of startOrder) {
    if (depth.has(start)) continue;
    if (start !== startOrder[0] && !roots.some((r) => r.id === start)) {
      // Only start a new BFS tree from remaining roots; other components get depth 0 later.
    }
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
  const marginX = maxDepth === 0 ? SHAPE_W / 2 : 62;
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
  return { nodes: Array.from(nodeMap.values()), edges, isSample: false };
}

export function sampleShapeGraph(): ShapeGraph {
  const graph = layoutShapeGraph(
    SAMPLE_SHAPE.nodes.map((n) => ({ ...n, real: false })),
    SAMPLE_SHAPE.edges,
  );
  graph.isSample = true;
  return graph;
}

/** Builds the step-1 mini graph from a real call flow (falls back to the sample). */
export function buildShapeGraph(flow: CallFlowPayload | null): ShapeGraph {
  if (!flow || !Array.isArray(flow.nodes) || flow.nodes.length < 2) return sampleShapeGraph();
  const sorted = [...flow.nodes].sort(
    (a, b) => a.depth - b.depth || a.node.name.localeCompare(b.node.name),
  );
  const picked = sorted.slice(0, 9);
  const included = new Set(picked.map((n) => n.node.id));
  const rawNodes = picked.map((n) => ({
    id: n.node.id,
    label: (n.node.name || n.node.qualifiedName || "?").slice(0, 14),
    real: true,
  }));
  const rawEdges = (flow.edges ?? [])
    .filter((e) => included.has(e.source) && included.has(e.target))
    .map((e) => ({ source: e.source, target: e.target }));
  if (rawNodes.length < 2) return sampleShapeGraph();
  const graph = layoutShapeGraph(rawNodes, rawEdges);
  if (graph.edges.length === 0) return sampleShapeGraph();
  return graph;
}

export interface FlowStep {
  id: string;
  label: string;
  kind: NodeKind | "function" | "file";
  real: boolean;
}

export interface FlowChain {
  steps: FlowStep[];
  isSample: boolean;
}

const SAMPLE_FLOW: FlowStep[] = [
  { id: "sample:main.tsx", label: "main.tsx", kind: "file", real: false },
  { id: "sample:bootstrap", label: "bootstrap", kind: "function", real: false },
  { id: "sample:mountApp", label: "mountApp", kind: "function", real: false },
  { id: "sample:GraphView", label: "GraphView", kind: "function", real: false },
];

/** Picks a short root → … → leaf chain (up to 4 cards) from a real call flow. */
export function buildFlowChain(flow: CallFlowPayload | null): FlowChain {
  if (!flow || !Array.isArray(flow.nodes) || flow.nodes.length < 2) {
    return { steps: SAMPLE_FLOW, isSample: true };
  }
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
    if (visiting.has(id)) return [id];
    visiting.add(id);
    let best: string[] = [];
    for (const target of adj.get(id) ?? []) {
      const child = bestFrom(target, visiting);
      if (child.length > best.length) best = child;
      if (best.length >= 4) break;
    }
    visiting.delete(id);
    const result = [id, ...best].slice(0, 4);
    memo.set(id, result);
    return result;
  };
  const chain = bestFrom(rootId, new Set());
  if (chain.length < 2) return { steps: SAMPLE_FLOW, isSample: true };
  const steps: FlowStep[] = chain.map((id) => {
    const node = byId.get(id);
    if (!node) return { id, label: id.slice(0, 12), kind: "function", real: true };
    return {
      id,
      label: node.node.name || node.node.qualifiedName || id.slice(0, 12),
      kind: node.node.kind,
      real: true,
    };
  });
  return { steps, isSample: false };
}

export interface DemoHub {
  id: string;
  name: string;
  dependents: number;
  real: boolean;
  sampleCallees?: { id: string; name: string }[];
}

export const SAMPLE_HUBS: DemoHub[] = [
  {
    id: "sample:formatDate",
    name: "formatDate",
    dependents: 6,
    real: false,
    sampleCallees: [
      { id: "", name: "pad" },
      { id: "", name: "toISO" },
      { id: "", name: "locale" },
    ],
  },
  {
    id: "sample:loadSettings",
    name: "loadSettings",
    dependents: 4,
    real: false,
    sampleCallees: [
      { id: "", name: "readFile" },
      { id: "", name: "parse" },
    ],
  },
  {
    id: "sample:parseQuery",
    name: "parseQuery",
    dependents: 3,
    real: false,
    sampleCallees: [
      { id: "", name: "decode" },
      { id: "", name: "split" },
    ],
  },
];
