// Deterministic layered layout for the symbol neighborhood graph (callers left, focus center,
// callees / other references right). Positions are absolute — no force simulation.

import { MarkerType, type Edge as FlowEdge, type Node as FlowNode } from "@xyflow/react";
import type { EdgeKind, ImpactResult, NodeDetail, NodeRef } from "../types/wire";
import { edgeColor, edgeLabel, edgePriority } from "./kindMeta";

export const GRAPH_NODE_W = 212;
export const GRAPH_NODE_H = 68;
const COL_GAP = 78;
const ROW_GAP = 14;
const NOTE_H = 30;
const CAP_NEAR = 12;
const CAP_FAR = 10;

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

interface RawEdge {
  source: string;
  target: string;
  kind: EdgeKind;
  line: number | null;
  count: number;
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

  // 2. Aggregate edges by (source, target, kind) — detail edges first (they carry line numbers).
  const edges = new Map<string, RawEdge>();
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
      const key = `${source}|${target}|${kind}`;
      const existing = edges.get(key);
      if (existing) {
        existing.count += 1;
        if (existing.line == null && rel.edge.line != null) existing.line = rel.edge.line;
      } else {
        edges.set(key, { source, target, kind, line: rel.edge.line ?? null, count: 1 });
      }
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
        const key = `${e.source}|${e.target}|${e.kind}`;
        if (edges.has(key)) continue;
        edges.set(key, { source: e.source, target: e.target, kind: e.kind, line: e.line ?? null, count: 1 });
      }
    };
    addImpact(impactIncoming);
    addImpact(impactOutgoing);
  }

  // 3. Classify nodes into columns based on edge involvement.
  const kindSets = new Map<string, Set<EdgeKind>>();
  for (const e of edges.values()) {
    for (const id of [e.source, e.target]) {
      if (id === focusId || !refs.has(id)) continue;
      let set = kindSets.get(id);
      if (!set) {
        set = new Set<EdgeKind>();
        kindSets.set(id, set);
      }
      set.add(e.kind);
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
      note: trunc.in2 ? `+${trunc.in2} more upstream` : null,
    });
  }
  if (in1.length > 0) {
    leftCols.push({
      key: "in1",
      role: "caller",
      entries: in1,
      note: trunc.in1 ? `+${trunc.in1} more callers — see Symbol view` : null,
    });
  }
  const rightCols: Column[] = [];
  if (out1.length > 0) {
    rightCols.push({
      key: "out1",
      role: "callee",
      entries: out1,
      note: trunc.out1 ? `+${trunc.out1} more callees — see Symbol view` : null,
    });
  }
  if (out2.length > 0) {
    rightCols.push({
      key: "out2",
      role: "callee-far",
      entries: out2,
      note: trunc.out2 ? `+${trunc.out2} more downstream` : null,
    });
  }

  // 5. Geometry: columns left → right, each vertically centered around the focus row.
  const colWidth = GRAPH_NODE_W + COL_GAP;
  const rowH = GRAPH_NODE_H + ROW_GAP;
  const allCols = [...leftCols, ...rightCols];
  const maxRows = Math.max(1, ...allCols.map((c) => c.entries.length));
  const totalH = maxRows * GRAPH_NODE_H + (maxRows - 1) * ROW_GAP;
  const centerY = totalH / 2;
  const colTop = (count: number) => centerY - (count * GRAPH_NODE_H + (count - 1) * ROW_GAP) / 2;
  const colBottom = (count: number) => centerY + (count * GRAPH_NODE_H + (count - 1) * ROW_GAP) / 2;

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
        draggable: false,
        selectable: false,
        focusable: true,
        width: GRAPH_NODE_W,
        height: GRAPH_NODE_H,
        measured: { width: GRAPH_NODE_W, height: GRAPH_NODE_H },
        className: `graph-node-role-${col.role}`,
      });
    });
    if (col.note) {
      const noteData: NoteNodeData = { text: col.note };
      nodes.push({
        id: `note:${col.key}`,
        type: "note",
        position: { x, y: colBottom(col.entries.length) + 12 },
        data: noteData,
        draggable: false,
        selectable: false,
        connectable: false,
        focusable: false,
        width: GRAPH_NODE_W,
        height: NOTE_H,
        measured: { width: GRAPH_NODE_W, height: NOTE_H },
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
    draggable: false,
    selectable: false,
    focusable: true,
    width: GRAPH_NODE_W,
    height: GRAPH_NODE_H,
    measured: { width: GRAPH_NODE_W, height: GRAPH_NODE_H },
    className: "graph-node-role-focus",
  });
  rightCols.forEach((c, i) => pushColumn(focusCol + 1 + i, c));

  // 6. Edges between placed nodes only.
  const ordered = Array.from(edges.values()).sort(
    (a, b) =>
      edgePriority(b.kind) - edgePriority(a.kind) ||
      a.source.localeCompare(b.source) ||
      a.target.localeCompare(b.target),
  );
  const flowEdges: FlowEdge[] = [];
  for (const e of ordered) {
    if (!placed.has(e.source) || !placed.has(e.target)) continue;
    const color = edgeColor(e.kind);
    const label =
      e.kind === "calls"
        ? e.count > 1
          ? `calls ×${e.count}`
          : e.line != null
            ? `calls · L${e.line}`
            : "calls"
        : e.count > 1
          ? `${edgeLabel(e.kind)} ×${e.count}`
          : edgeLabel(e.kind);
    flowEdges.push({
      id: `${e.source}->${e.target}:${e.kind}`,
      source: e.source,
      target: e.target,
      type: "default",
      label,
      style: { stroke: color, strokeWidth: e.kind === "calls" ? 1.6 : 1.3, opacity: 0.92 },
      labelStyle: {
        fill: color,
        fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
        fontSize: 10,
        fontWeight: 500,
      },
      labelBgStyle: { fill: "#1b1a14", fillOpacity: 0.94, stroke: "#34322a", strokeWidth: 1 },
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
