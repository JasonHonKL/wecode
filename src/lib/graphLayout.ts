// Deterministic layered layout for the symbol neighborhood graph (callers left, focus center,
// callees / other references right). Positions are absolute — no force simulation.

import { MarkerType, type Edge as FlowEdge, type Node as FlowNode } from "@xyflow/react";
import type { EdgeKind, ImpactResult, NodeDetail, NodeRef } from "../types/wire";
import { edgeColor, edgeLabel, edgePriority } from "./kindMeta";
import { t } from "../i18n";

export const GRAPH_NODE_W = 212;
export const GRAPH_NODE_H = 68;
const COL_GAP = 78;
const ROW_GAP = 14;
export const GRAPH_NOTE_H = 30;
/** Vertical step used when nudging a dropped node to the nearest free slot (node height + row gap). */
export const GRAPH_NODE_STEP_Y = GRAPH_NODE_H + ROW_GAP;
const NOTE_GAP = 12;
const CAP_NEAR = 12;
const CAP_FAR = 10;
const NUDGE_MAX_STEPS = 80;

export type GraphNodeRole = "focus" | "caller" | "caller-far" | "callee" | "callee-far";

export interface SymbolNodeData extends Record<string, unknown> {
  ref: NodeRef;
  role: GraphNodeRole;
  kinds: EdgeKind[];
  annotated: boolean;
}
export type SymbolFlowNode = FlowNode<SymbolNodeData, "symbol">;

export interface NoteNodeData extends Record<string, unknown> {
  text: string;
}
export type NoteFlowNode = FlowNode<NoteNodeData, "note">;

export type GraphFlowNode = SymbolFlowNode | NoteFlowNode;

export interface GraphLayoutInput {
  detail: NodeDetail;
  depth: 1 | 2;
  impactIncoming: ImpactResult | null;
  impactOutgoing: ImpactResult | null;
  annotatedIds: Record<string, boolean>;
}

export interface GraphLayout {
  nodes: GraphFlowNode[];
  edges: FlowEdge[];
  focusId: string;
  hiddenIncoming: number;
  hiddenOutgoing: number;
  edgeCount: number;
  symbolNodeCount: number;
}

/** One edge kind's occurrences between an ordered (source, target) pair. */
interface RawKindEdge {
  kind: EdgeKind;
  line: number | null;
  count: number;
}

/** All edges between an ordered (source, target) pair, merged across kinds. */
interface RawEdge {
  source: string;
  target: string;
  kinds: Map<EdgeKind, RawKindEdge>;
}

interface Entry {
  ref: NodeRef;
  kinds: EdgeKind[];
  rank: number;
}

type BucketKey = "in2" | "in1" | "out1" | "out2";

interface Column {
  key: BucketKey;
  role: GraphNodeRole;
  entries: Entry[];
  note: string | null;
}

const HIDDEN_INCOMING = new Set<string>(["contains", "exports"]);

function primaryEdgeLabel(edge: RawKindEdge): string {
  const base = edgeLabel(edge.kind);
  if (edge.kind === "calls") {
    if (edge.count > 1) return `${base} ×${edge.count}`;
    return edge.line != null ? `${base} · L${edge.line}` : base;
  }
  return edge.count > 1 ? `${base} ×${edge.count}` : base;
}

/** Merged label for one ordered pair: highest-priority kind (+line/count), then "+other" kinds. */
function mergedEdgeLabel(primary: RawKindEdge, others: RawKindEdge[]): string {
  const base = primaryEdgeLabel(primary);
  if (others.length === 0) return base;
  const extra = others.length === 1 ? edgeLabel(others[0].kind) : t("{n} kinds", { n: others.length });
  return `${base} +${extra}`;
}

export function computeGraphLayout(input: GraphLayoutInput): GraphLayout {
  const { detail, depth, impactIncoming, impactOutgoing, annotatedIds } = input;
  const focus = detail.node;
  const focusId = focus.id;
  const useTwo = depth === 2;

  // 1. Collect every node ref we might render.
  const refs = new Map<string, NodeRef>();
  refs.set(focusId, focus);
  for (const r of detail.incoming ?? []) if (r.node.id !== focusId) refs.set(r.node.id, r.node);
  for (const r of detail.outgoing ?? []) if (r.node.id !== focusId) refs.set(r.node.id, r.node);
  if (useTwo) {
    for (const n of impactIncoming?.nodes ?? []) if (n.node.id !== focusId) refs.set(n.node.id, n.node);
    for (const n of impactOutgoing?.nodes ?? []) if (n.node.id !== focusId) refs.set(n.node.id, n.node);
  }

  // 2. Aggregate edges by ordered (source, target) pair, merging every kind into one entry.
  //    Detail edges come first (they carry line numbers); 2-hop impact edges fill in the rest.
  const edges = new Map<string, RawEdge>();
  const addKindEdge = (source: string, target: string, kind: EdgeKind, line: number | null) => {
    const key = `${source}|${target}`;
    let edge = edges.get(key);
    if (!edge) {
      edge = { source, target, kinds: new Map() };
      edges.set(key, edge);
    }
    const existing = edge.kinds.get(kind);
    if (existing) {
      existing.count += 1;
      if (existing.line == null && line != null) existing.line = line;
    } else {
      edge.kinds.set(kind, { kind, line, count: 1 });
    }
  };
  const addDetail = (related: NodeDetail["incoming"], incoming: boolean) => {
    for (const rel of related ?? []) {
      const kind = rel.edge.kind;
      if (kind === "contains") continue;
      if (incoming && HIDDEN_INCOMING.has(kind)) continue;
      const neighborId = rel.node.id;
      if (!neighborId || neighborId === focusId) continue;
      const source = incoming ? neighborId : focusId;
      const target = incoming ? focusId : neighborId;
      if (source === target) continue;
      addKindEdge(source, target, kind, rel.edge.line ?? null);
    }
  };
  addDetail(detail.incoming, true);
  addDetail(detail.outgoing, false);

  if (useTwo) {
    const addImpact = (impact: ImpactResult | null) => {
      if (!impact) return;
      const known = new Set<string>([focusId, ...(impact.nodes ?? []).map((n) => n.node.id)]);
      for (const e of impact.edges ?? []) {
        if (e.kind === "contains" || e.kind === "exports") continue;
        if (!e.source || !e.target || e.source === e.target) continue;
        if (!known.has(e.source) || !known.has(e.target)) continue;
        const pair = edges.get(`${e.source}|${e.target}`);
        if (pair?.kinds.has(e.kind)) continue;
        addKindEdge(e.source, e.target, e.kind, e.line ?? null);
      }
    };
    addImpact(impactIncoming);
    addImpact(impactOutgoing);
  }

  // 3. Classify nodes into columns based on edge involvement.
  const kindSets = new Map<string, Set<EdgeKind>>();
  for (const e of edges.values()) {
    for (const kind of e.kinds.keys()) {
      for (const id of [e.source, e.target]) {
        if (id === focusId || !refs.has(id)) continue;
        let set = kindSets.get(id);
        if (!set) {
          set = new Set<EdgeKind>();
          kindSets.set(id, set);
        }
        set.add(kind);
      }
    }
  }

  const detailIncomingIds = new Set((detail.incoming ?? []).map((r) => r.node.id));
  const detailOutgoingIds = new Set((detail.outgoing ?? []).map((r) => r.node.id));
  const impactInDepth = new Map<string, number>();
  const impactOutDepth = new Map<string, number>();
  if (useTwo) {
    for (const n of impactIncoming?.nodes ?? []) impactInDepth.set(n.node.id, n.depth);
    for (const n of impactOutgoing?.nodes ?? []) impactOutDepth.set(n.node.id, n.depth);
  }

  const buckets: Record<BucketKey, Entry[]> = { in2: [], in1: [], out1: [], out2: [] };
  for (const [id, set] of kindSets) {
    const ref = refs.get(id);
    if (!ref) continue;
    const kinds = Array.from(set).sort((a, b) => edgePriority(a) - edgePriority(b));
    let rank = 99;
    for (const k of kinds) rank = Math.min(rank, edgePriority(k));
    const entry: Entry = { ref, kinds, rank };
    if (detailIncomingIds.has(id)) {
      buckets.in1.push(entry);
    } else if (detailOutgoingIds.has(id)) {
      buckets.out1.push(entry);
    } else if (useTwo && impactInDepth.has(id)) {
      (impactInDepth.get(id) === 1 ? buckets.in1 : buckets.in2).push(entry);
    } else if (useTwo && impactOutDepth.has(id)) {
      (impactOutDepth.get(id) === 1 ? buckets.out1 : buckets.out2).push(entry);
    }
  }

  const sorter = (a: Entry, b: Entry) =>
    a.rank - b.rank ||
    a.ref.name.localeCompare(b.ref.name, undefined, { sensitivity: "base" }) ||
    a.ref.filePath.localeCompare(b.ref.filePath) ||
    a.ref.id.localeCompare(b.ref.id);
  for (const key of Object.keys(buckets) as BucketKey[]) buckets[key].sort(sorter);

  // 4. Cap each column and record "+N more" notes.
  const trunc: Record<BucketKey, number> = { in2: 0, in1: 0, out1: 0, out2: 0 };
  const cap = (key: BucketKey, limit: number): Entry[] => {
    const list = buckets[key];
    if (list.length > limit) {
      trunc[key] = list.length - limit;
      return list.slice(0, limit);
    }
    return list;
  };
  const in2 = cap("in2", CAP_FAR);
  const in1 = cap("in1", CAP_NEAR);
  const out1 = cap("out1", CAP_NEAR);
  const out2 = cap("out2", CAP_FAR);

  const leftCols: Column[] = [];
  if (in2.length > 0) {
    leftCols.push({
      key: "in2",
      role: "caller-far",
      entries: in2,
      note: trunc.in2 ? t("+{n} more upstream", { n: trunc.in2 }) : null,
    });
  }
  if (in1.length > 0) {
    leftCols.push({
      key: "in1",
      role: "caller",
      entries: in1,
      note: trunc.in1 ? t("+{n} more callers — see Symbol view", { n: trunc.in1 }) : null,
    });
  }
  const rightCols: Column[] = [];
  if (out1.length > 0) {
    rightCols.push({
      key: "out1",
      role: "callee",
      entries: out1,
      note: trunc.out1 ? t("+{n} more callees — see Symbol view", { n: trunc.out1 }) : null,
    });
  }
  if (out2.length > 0) {
    rightCols.push({
      key: "out2",
      role: "callee-far",
      entries: out2,
      note: trunc.out2 ? t("+{n} more downstream", { n: trunc.out2 }) : null,
    });
  }

  // 5. Geometry: columns left → right, each vertically centered around the focus row.
  //    Every column occupies a disjoint x band (width GRAPH_NODE_W, separated by COL_GAP),
  //    and rows inside a column are separated by ROW_GAP; notes hang NOTE_GAP below the
  //    column's last row, so no two node rects can intersect.
  const colWidth = GRAPH_NODE_W + COL_GAP;
  const rowH = GRAPH_NODE_H + ROW_GAP;
  const allCols = [...leftCols, ...rightCols];
  const maxRows = Math.max(1, ...allCols.map((c) => c.entries.length));
  const totalH = maxRows * GRAPH_NODE_H + (maxRows - 1) * ROW_GAP;
  const centerY = totalH / 2;
  const colTop = (count: number) => centerY - (count * GRAPH_NODE_H + Math.max(0, count - 1) * ROW_GAP) / 2;
  const colBottom = (count: number) => centerY + (count * GRAPH_NODE_H + Math.max(0, count - 1) * ROW_GAP) / 2;

  const nodes: GraphFlowNode[] = [];
  const placed = new Set<string>();

  const pushColumn = (colIndex: number, col: Column) => {
    const x = colIndex * colWidth;
    const top = colTop(col.entries.length);
    col.entries.forEach((entry, i) => {
      placed.add(entry.ref.id);
      const data: SymbolNodeData = {
        ref: entry.ref,
        role: col.role,
        kinds: entry.kinds,
        annotated: annotatedIds[entry.ref.id] === true,
      };
      nodes.push({
        id: entry.ref.id,
        type: "symbol",
        position: { x, y: top + i * rowH },
        data,
        draggable: true,
        selectable: false,
        focusable: true,
        width: GRAPH_NODE_W,
        height: GRAPH_NODE_H,
        measured: { width: GRAPH_NODE_W, height: GRAPH_NODE_H },
        className: `graph-node-role-${col.role}`,
      });
    });
    if (col.note && col.entries.length > 0) {
      const noteData: NoteNodeData = { text: col.note };
      nodes.push({
        id: `note:${col.key}`,
        type: "note",
        position: { x, y: colBottom(col.entries.length) + NOTE_GAP },
        data: noteData,
        draggable: false,
        selectable: false,
        connectable: false,
        focusable: false,
        width: GRAPH_NODE_W,
        height: GRAPH_NOTE_H,
        measured: { width: GRAPH_NODE_W, height: GRAPH_NOTE_H },
      });
    }
  };

  leftCols.forEach((c, i) => pushColumn(i, c));
  const focusCol = leftCols.length;
  placed.add(focusId);
  const focusData: SymbolNodeData = {
    ref: focus,
    role: "focus",
    kinds: [],
    annotated: annotatedIds[focusId] === true,
  };
  nodes.push({
    id: focusId,
    type: "symbol",
    position: { x: focusCol * colWidth, y: centerY - GRAPH_NODE_H / 2 },
    data: focusData,
    draggable: true,
    selectable: false,
    focusable: true,
    width: GRAPH_NODE_W,
    height: GRAPH_NODE_H,
    measured: { width: GRAPH_NODE_W, height: GRAPH_NODE_H },
    className: "graph-node-role-focus",
  });
  rightCols.forEach((c, i) => pushColumn(focusCol + 1 + i, c));

  // 6. One edge per ordered (source, target) pair between placed nodes.
  const mergedEdges: { source: string; target: string; primary: RawKindEdge; others: RawKindEdge[]; count: number }[] =
    [];
  for (const e of edges.values()) {
    if (!placed.has(e.source) || !placed.has(e.target)) continue;
    const list = Array.from(e.kinds.values()).sort((a, b) => edgePriority(a.kind) - edgePriority(b.kind));
    if (list.length === 0) continue;
    mergedEdges.push({
      source: e.source,
      target: e.target,
      primary: list[0],
      others: list.slice(1),
      count: list.reduce((sum, k) => sum + k.count, 0),
    });
  }
  mergedEdges.sort(
    (a, b) =>
      edgePriority(a.primary.kind) - edgePriority(b.primary.kind) ||
      a.source.localeCompare(b.source) ||
      a.target.localeCompare(b.target),
  );

  const flowEdges: FlowEdge[] = [];
  for (const e of mergedEdges) {
    const color = edgeColor(e.primary.kind);
    flowEdges.push({
      id: `${e.source}->${e.target}`,
      source: e.source,
      target: e.target,
      type: "default",
      label: mergedEdgeLabel(e.primary, e.others),
      data: {
        kinds: [e.primary.kind, ...e.others.map((k) => k.kind)],
        count: e.count,
      },
      style: {
        stroke: color,
        strokeWidth: e.primary.kind === "calls" ? 1.6 : 1.3,
        opacity: 0.92,
      },
      labelStyle: {
        fill: color,
        fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
        fontSize: 10,
        fontWeight: 500,
      },
      labelBgStyle: { fill: "var(--paper-2)", fillOpacity: 0.94, stroke: "var(--hairline)", strokeWidth: 1 },
      labelBgPadding: [6, 3],
      labelBgBorderRadius: 3,
      markerEnd: { type: MarkerType.ArrowClosed, color, width: 16, height: 16 },
      selectable: false,
      focusable: false,
      deletable: false,
    });
  }

  return {
    nodes,
    edges: flowEdges,
    focusId,
    hiddenIncoming: trunc.in1 + trunc.in2,
    hiddenOutgoing: trunc.out1 + trunc.out2,
    edgeCount: flowEdges.length,
    symbolNodeCount: nodes.reduce((n, node) => n + (node.type === "symbol" ? 1 : 0), 0),
  };
}

/* -------------------------------------------------------------------------- */
/* Geometry helpers — overlap checks, position merging + drop nudging         */
/* -------------------------------------------------------------------------- */

export interface NodePosition {
  x: number;
  y: number;
}

type NodeWithPosition = Pick<GraphFlowNode, "position" | "id">;

/**
 * Merge saved (user-dragged) positions into a freshly computed node list by id.
 * Existing nodes the user moved keep their saved position; new nodes (no saved entry)
 * keep the computed layout position; saved ids that no longer exist are ignored.
 */
export function mergeLayoutPositions<T extends NodeWithPosition>(
  nodes: readonly T[],
  saved: ReadonlyMap<string, NodePosition> | undefined,
): T[] {
  if (!saved || saved.size === 0) {
    return nodes.map((node) => ({ ...node, position: { x: node.position.x, y: node.position.y } }));
  }
  return nodes.map((node) => {
    const pos = saved.get(node.id);
    return {
      ...node,
      position: pos ? { x: pos.x, y: pos.y } : { x: node.position.x, y: node.position.y },
    };
  });
}

export interface GraphRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

type PositionedNode = Pick<GraphFlowNode, "position" | "type">;

export function graphNodeSize(type: GraphFlowNode["type"]): { width: number; height: number } {
  return { width: GRAPH_NODE_W, height: type === "note" ? GRAPH_NOTE_H : GRAPH_NODE_H };
}

export function nodeRect(node: PositionedNode): GraphRect {
  const size = graphNodeSize(node.type);
  return { x: node.position.x, y: node.position.y, width: size.width, height: size.height };
}

/** True when two rects overlap, or (with `minGap`) come closer than `minGap` on both axes. */
export function rectsOverlap(a: GraphRect, b: GraphRect, minGap = 0): boolean {
  return (
    a.x < b.x + b.width + minGap &&
    b.x < a.x + a.width + minGap &&
    a.y < b.y + b.height + minGap &&
    b.y < a.y + a.height + minGap
  );
}

/**
 * Nearest non-overlapping drop position for `dragged`: keeps x, walks y outward from the
 * dropped spot in GRAPH_NODE_STEP_Y increments (one row plus gap), trying down before up.
 * Stops after NUDGE_MAX_STEPS in each direction so the result is always predictable.
 */
export function resolveDropPosition(
  dragged: PositionedNode & { id: string },
  nodes: readonly (PositionedNode & { id: string })[],
): { x: number; y: number } {
  const x = dragged.position.x;
  const baseY = dragged.position.y;
  const size = graphNodeSize(dragged.type);
  const others = nodes.filter((n) => n.id !== dragged.id).map(nodeRect);
  const fits = (y: number) => {
    const rect: GraphRect = { x, y, width: size.width, height: size.height };
    return !others.some((other) => rectsOverlap(rect, other));
  };
  if (fits(baseY)) return { x, y: baseY };
  for (let step = 1; step <= NUDGE_MAX_STEPS; step++) {
    const down = baseY + step * GRAPH_NODE_STEP_Y;
    if (fits(down)) return { x, y: down };
    const up = baseY - step * GRAPH_NODE_STEP_Y;
    if (fits(up)) return { x, y: up };
  }
  return { x, y: baseY };
}
