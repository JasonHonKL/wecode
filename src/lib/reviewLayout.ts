// Deterministic layouts for the graph-centric Review view.
//  - Focus: direct callers (left column) → focused changed symbol (center) → callees (right).
//  - All changes: all changed symbols grouped into file columns with subtle edges among them.
// Pure functions only — no React, no DOM — so they are easy to reason about.

import { edgeColor, edgeLabel, edgePriority } from "./kindMeta";
import { t } from "../i18n";
import type {
  EdgeInfo,
  EdgeKind,
  NodeRef,
  SymbolChange,
  SymbolChangeKind,
} from "../types/wire";
import type { FlowBounds } from "../components/flow/flowPaths";

export const REVIEW_FOCUS_W = 204;
export const REVIEW_FOCUS_H = 76;
export const REVIEW_NEIGHBOR_W = 168;
export const REVIEW_NEIGHBOR_H = 54;
export const REVIEW_FOCUS_GAP = 76;
export const REVIEW_ROW_GAP = 12;
export const REVIEW_PAD = 18;
export const REVIEW_MAX_PER_SIDE = 8;
export const REVIEW_MORE_NOTE_H = 20;

export const REVIEW_ALL_CARD_W = 196;
export const REVIEW_ALL_CARD_H = 58;
export const REVIEW_ALL_COL_GAP = 36;
export const REVIEW_ALL_ROW_GAP = 10;
export const REVIEW_ALL_HEADER_H = 24;
export const REVIEW_ALL_HEADER_GAP = 8;
export const REVIEW_ALL_MAX_CARDS = 40;

export type ReviewNodeRole = "focus" | "neighbor" | "changed";
export type ReviewNeighborSide = "caller" | "callee";

export interface ReviewLayoutNode {
  node: NodeRef;
  role: ReviewNodeRole;
  side?: ReviewNeighborSide;
  change?: SymbolChangeKind;
  additions: number;
  deletions: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ReviewLayoutEdge {
  id: string;
  source: string;
  target: string;
  kind: EdgeKind;
  edges: EdgeInfo[];
  color: string;
  /** SVG path `d` (canvas coordinates). */
  path: string;
  label: string;
  labelX: number;
  labelY: number;
}

export interface ReviewLayoutNote {
  text: string;
  x: number;
  y: number;
  w: number;
  align: "left" | "center" | "right";
}

export interface ReviewFileHeader {
  path: string;
  x: number;
  y: number;
  w: number;
}

export interface ReviewGraphLayout {
  mode: "focus" | "all";
  width: number;
  height: number;
  nodes: ReviewLayoutNode[];
  edges: ReviewLayoutEdge[];
  fileHeaders: ReviewFileHeader[];
  moreNotes: ReviewLayoutNote[];
  emptyNote: ReviewLayoutNote | null;
  bounds: FlowBounds;
}

export interface ReviewEdgeGroup {
  source: string;
  target: string;
  edges: EdgeInfo[];
}

/** Aggregates parallel edges per ordered pair; each group's edges are sorted by priority then line. */
export function groupReviewEdges(edges: EdgeInfo[]): ReviewEdgeGroup[] {
  const map = new Map<string, ReviewEdgeGroup>();
  for (const e of edges ?? []) {
    if (!e || !e.source || !e.target || e.source === e.target) continue;
    const key = `${e.source}\u0000${e.target}`;
    const existing = map.get(key);
    if (existing) existing.edges.push(e);
    else map.set(key, { source: e.source, target: e.target, edges: [e] });
  }
  const list = Array.from(map.values());
  for (const g of list) {
    g.edges.sort(
      (a, b) =>
        edgePriority(a.kind) - edgePriority(b.kind) ||
        (a.line ?? Number.MAX_SAFE_INTEGER) - (b.line ?? Number.MAX_SAFE_INTEGER) ||
        a.kind.localeCompare(b.kind),
    );
  }
  list.sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target));
  return list;
}

/** Compact edge label that fits between two columns (full detail lives in the title). */
export function compactReviewEdgeLabel(edges: EdgeInfo[]): string {
  if (!edges || edges.length === 0) return "";
  const first = edges[0];
  const base = edgeLabel(first.kind);
  const count = edges.length > 1 ? ` ×${edges.length}` : "";
  const line = first.line != null ? ` · L${first.line}` : "";
  return `${base}${count}${line}`;
}

export function compareSymbolChanges(a: SymbolChange, b: SymbolChange): number {
  return (
    a.node.filePath.localeCompare(b.node.filePath) ||
    a.node.startLine - b.node.startLine ||
    a.node.name.localeCompare(b.node.name) ||
    a.node.id.localeCompare(b.node.id) ||
    a.change.localeCompare(b.change)
  );
}

/** Deterministic order used by the stepper, Next unreviewed and All-changes columns. */
export function sortSymbolChanges(symbols: SymbolChange[]): SymbolChange[] {
  return [...(symbols ?? [])].sort(compareSymbolChanges);
}

function cubicPath(x0: number, y0: number, x3: number, y3: number, span: number): string {
  return `M ${x0} ${y0} C ${x0 + span} ${y0}, ${x3 - span} ${y3}, ${x3} ${y3}`;
}

interface SideEntry {
  node: NodeRef;
  edges: EdgeInfo[];
  kind: EdgeKind;
  priority: number;
}

function toSideEntry(node: NodeRef, edges: EdgeInfo[]): SideEntry {
  const sorted = [...edges].sort(
    (a, b) =>
      edgePriority(a.kind) - edgePriority(b.kind) ||
      (a.line ?? Number.MAX_SAFE_INTEGER) - (b.line ?? Number.MAX_SAFE_INTEGER) ||
      a.kind.localeCompare(b.kind),
  );
  return {
    node,
    edges: sorted,
    kind: sorted[0].kind,
    priority: edgePriority(sorted[0].kind),
  };
}

function compareSideEntries(a: SideEntry, b: SideEntry): number {
  return (
    a.priority - b.priority ||
    a.node.name.localeCompare(b.node.name) ||
    a.node.filePath.localeCompare(b.node.filePath) ||
    a.node.startLine - b.node.startLine ||
    a.node.id.localeCompare(b.node.id)
  );
}

/**
 * Focus layout for one changed symbol: callers on the left, the focused symbol in the
 * center, callees/references on the right. Each side is capped at REVIEW_MAX_PER_SIDE.
 */
export function layoutFocusGraph(
  focus: SymbolChange,
  neighbors: NodeRef[],
  edges: EdgeInfo[],
): ReviewGraphLayout {
  const focusId = focus.node.id;
  const neighborById = new Map<string, NodeRef>();
  for (const n of neighbors ?? []) {
    if (!n || !n.id || n.id === focusId) continue;
    if (!neighborById.has(n.id)) neighborById.set(n.id, n);
  }

  const incoming = new Map<string, EdgeInfo[]>(); // neighbor → focus
  const outgoing = new Map<string, EdgeInfo[]>(); // focus → neighbor
  for (const e of edges ?? []) {
    if (!e || !e.source || !e.target || e.source === e.target) continue;
    if (e.target === focusId && neighborById.has(e.source)) {
      const list = incoming.get(e.source);
      if (list) list.push(e);
      else incoming.set(e.source, [e]);
    } else if (e.source === focusId && neighborById.has(e.target)) {
      const list = outgoing.get(e.target);
      if (list) list.push(e);
      else outgoing.set(e.target, [e]);
    }
  }

  const callers: SideEntry[] = [];
  const callees: SideEntry[] = [];
  for (const [id, list] of incoming) {
    const node = neighborById.get(id);
    if (node) callers.push(toSideEntry(node, list));
  }
  for (const [id, list] of outgoing) {
    if (incoming.has(id)) continue; // already shown on the caller side
    const node = neighborById.get(id);
    if (node) callees.push(toSideEntry(node, list));
  }
  callers.sort(compareSideEntries);
  callees.sort(compareSideEntries);

  const shownCallers = callers.slice(0, REVIEW_MAX_PER_SIDE);
  const shownCallees = callees.slice(0, REVIEW_MAX_PER_SIDE);
  const hiddenCallers = callers.length - shownCallers.length;
  const hiddenCallees = callees.length - shownCallees.length;
  const hasLeft = shownCallers.length > 0;
  const hasRight = shownCallees.length > 0;

  if (!hasLeft && !hasRight) {
    const width = REVIEW_PAD * 2 + REVIEW_FOCUS_W;
    const noteY = REVIEW_PAD + REVIEW_FOCUS_H + 12;
    // Note line (20) + gap (8) + "See all changes" button (28).
    const height = noteY + REVIEW_MORE_NOTE_H + 8 + 28 + REVIEW_PAD;
    const focusNode: ReviewLayoutNode = {
      node: focus.node,
      role: "focus",
      change: focus.change,
      additions: focus.additions,
      deletions: focus.deletions,
      x: REVIEW_PAD,
      y: REVIEW_PAD,
      w: REVIEW_FOCUS_W,
      h: REVIEW_FOCUS_H,
    };
    return {
      mode: "focus",
      width,
      height,
      nodes: [focusNode],
      edges: [],
      fileHeaders: [],
      moreNotes: [],
      emptyNote: {
        text: t("No callers or callees found in the graph."),
        x: 0,
        y: noteY,
        w: width,
        align: "center",
      },
      bounds: { x: 0, y: 0, w: width, h: height },
    };
  }

  const columnHeight = (count: number, hidden: number) =>
    count === 0
      ? 0
      : count * REVIEW_NEIGHBOR_H + (count - 1) * REVIEW_ROW_GAP + (hidden > 0 ? 6 + REVIEW_MORE_NOTE_H : 0);
  const leftH = columnHeight(shownCallers.length, hiddenCallers);
  const rightH = columnHeight(shownCallees.length, hiddenCallees);
  const innerH = Math.max(REVIEW_FOCUS_H, leftH, rightH);
  const height = REVIEW_PAD * 2 + innerH;

  const leftX = REVIEW_PAD;
  const focusX = hasLeft ? REVIEW_PAD + REVIEW_NEIGHBOR_W + REVIEW_FOCUS_GAP : REVIEW_PAD;
  const rightX = focusX + REVIEW_FOCUS_W + REVIEW_FOCUS_GAP;
  const width =
    REVIEW_PAD * 2 +
    (hasLeft ? REVIEW_NEIGHBOR_W + REVIEW_FOCUS_GAP : 0) +
    REVIEW_FOCUS_W +
    (hasRight ? REVIEW_FOCUS_GAP + REVIEW_NEIGHBOR_W : 0);
  const focusY = REVIEW_PAD + (innerH - REVIEW_FOCUS_H) / 2;

  const focusNode: ReviewLayoutNode = {
    node: focus.node,
    role: "focus",
    change: focus.change,
    additions: focus.additions,
    deletions: focus.deletions,
    x: focusX,
    y: focusY,
    w: REVIEW_FOCUS_W,
    h: REVIEW_FOCUS_H,
  };
  const nodes: ReviewLayoutNode[] = [focusNode];
  const moreNotes: ReviewLayoutNote[] = [];

  const placeSide = (
    entries: SideEntry[],
    side: ReviewNeighborSide,
    x: number,
    colH: number,
    hidden: number,
  ) => {
    let y = REVIEW_PAD + (innerH - colH) / 2;
    for (const entry of entries) {
      nodes.push({
        node: entry.node,
        role: "neighbor",
        side,
        additions: 0,
        deletions: 0,
        x,
        y,
        w: REVIEW_NEIGHBOR_W,
        h: REVIEW_NEIGHBOR_H,
      });
      y += REVIEW_NEIGHBOR_H + REVIEW_ROW_GAP;
    }
    if (hidden > 0) {
      const text =
        side === "caller"
          ? t(hidden === 1 ? "+{n} more caller" : "+{n} more callers", { n: hidden })
          : t(hidden === 1 ? "+{n} more callee" : "+{n} more callees", { n: hidden });
      moreNotes.push({
        text,
        x,
        y: y - REVIEW_ROW_GAP + 6,
        w: REVIEW_NEIGHBOR_W,
        align: side === "caller" ? "right" : "left",
      });
    }
  };
  placeSide(shownCallers, "caller", leftX, leftH, hiddenCallers);
  placeSide(shownCallees, "callee", rightX, rightH, hiddenCallees);

  const posById = new Map(nodes.map((n) => [n.node.id, n]));
  const layoutEdges: ReviewLayoutEdge[] = [];

  for (const entry of shownCallers) {
    const src = posById.get(entry.node.id);
    if (!src) continue;
    const x0 = src.x + src.w;
    const y0 = src.y + src.h / 2;
    const x3 = focusNode.x - 2;
    const y3 = focusNode.y + focusNode.h / 2;
    const span = Math.max(22, (x3 - x0) * 0.5);
    layoutEdges.push({
      id: `${entry.node.id}->${focusId}`,
      source: entry.node.id,
      target: focusId,
      kind: entry.kind,
      edges: entry.edges,
      color: edgeColor(entry.kind),
      path: cubicPath(x0, y0, x3, y3, span),
      label: compactReviewEdgeLabel(entry.edges),
      labelX: (x0 + x3) / 2,
      labelY: (y0 + y3) / 2,
    });
  }
  for (const entry of shownCallees) {
    const tgt = posById.get(entry.node.id);
    if (!tgt) continue;
    const x0 = focusNode.x + focusNode.w;
    const y0 = focusNode.y + focusNode.h / 2;
    const x3 = tgt.x - 2;
    const y3 = tgt.y + tgt.h / 2;
    const span = Math.max(22, (x3 - x0) * 0.5);
    layoutEdges.push({
      id: `${focusId}->${entry.node.id}`,
      source: focusId,
      target: entry.node.id,
      kind: entry.kind,
      edges: entry.edges,
      color: edgeColor(entry.kind),
      path: cubicPath(x0, y0, x3, y3, span),
      label: compactReviewEdgeLabel(entry.edges),
      labelX: (x0 + x3) / 2,
      labelY: (y0 + y3) / 2,
    });
  }

  return {
    mode: "focus",
    width,
    height,
    nodes,
    edges: layoutEdges,
    fileHeaders: [],
    moreNotes,
    emptyNote: null,
    bounds: { x: 0, y: 0, w: width, h: height },
  };
}

/**
 * "All changes" layout: changed symbols grouped into deterministic columns by file path,
 * capped at REVIEW_ALL_MAX_CARDS with a quiet "+N more" note. Edges among shown changed
 * symbols are routed as subtle beziers behind the cards.
 */
export function layoutAllChanges(symbols: SymbolChange[], edges: EdgeInfo[]): ReviewGraphLayout {
  const sorted = sortSymbolChanges(symbols);
  const shown = sorted.slice(0, REVIEW_ALL_MAX_CARDS);
  const hiddenCount = Math.max(0, sorted.length - shown.length);

  const colMap = new Map<string, SymbolChange[]>();
  for (const s of shown) {
    const list = colMap.get(s.node.filePath);
    if (list) list.push(s);
    else colMap.set(s.node.filePath, [s]);
  }
  const files = Array.from(colMap.keys()).sort((a, b) => a.localeCompare(b));

  if (files.length === 0) {
    const width = 360;
    const height = 110;
    return {
      mode: "all",
      width,
      height,
      nodes: [],
      edges: [],
      fileHeaders: [],
      moreNotes: [],
      emptyNote: {
        text: t("No changed symbols to show."),
        x: 0,
        y: 44,
        w: width,
        align: "center",
      },
      bounds: { x: 0, y: 0, w: width, h: height },
    };
  }

  const nodes: ReviewLayoutNode[] = [];
  const fileHeaders: ReviewFileHeader[] = [];
  let maxColH = 0;

  files.forEach((filePath, col) => {
    const list = colMap.get(filePath) as SymbolChange[];
    const x = REVIEW_PAD + col * (REVIEW_ALL_CARD_W + REVIEW_ALL_COL_GAP);
    fileHeaders.push({ path: filePath, x, y: REVIEW_PAD, w: REVIEW_ALL_CARD_W });
    let y = REVIEW_PAD + REVIEW_ALL_HEADER_H + REVIEW_ALL_HEADER_GAP;
    for (const s of list) {
      nodes.push({
        node: s.node,
        role: "changed",
        change: s.change,
        additions: s.additions,
        deletions: s.deletions,
        x,
        y,
        w: REVIEW_ALL_CARD_W,
        h: REVIEW_ALL_CARD_H,
      });
      y += REVIEW_ALL_CARD_H + REVIEW_ALL_ROW_GAP;
    }
    const colH =
      REVIEW_ALL_HEADER_H +
      REVIEW_ALL_HEADER_GAP +
      list.length * REVIEW_ALL_CARD_H +
      (list.length - 1) * REVIEW_ALL_ROW_GAP;
    maxColH = Math.max(maxColH, colH);
  });

  const width =
    REVIEW_PAD * 2 + files.length * REVIEW_ALL_CARD_W + (files.length - 1) * REVIEW_ALL_COL_GAP;
  const moreNotes: ReviewLayoutNote[] = [];
  let extraH = 0;
  if (hiddenCount > 0) {
    moreNotes.push({
      text: t("Showing first {shown} of {total} changed symbols", {
        shown: shown.length,
        total: sorted.length,
      }),
      x: REVIEW_PAD,
      y: REVIEW_PAD + maxColH + 8,
      w: width - REVIEW_PAD * 2,
      align: "left",
    });
    extraH = 8 + REVIEW_MORE_NOTE_H;
  }
  const height = REVIEW_PAD * 2 + maxColH + extraH;

  const posById = new Map(nodes.map((n) => [n.node.id, n]));
  const changedIds = new Set(posById.keys());
  const layoutEdges: ReviewLayoutEdge[] = [];
  const groups = groupReviewEdges(
    (edges ?? []).filter((e) => e && changedIds.has(e.source) && changedIds.has(e.target)),
  );
  for (const g of groups) {
    const src = posById.get(g.source);
    const tgt = posById.get(g.target);
    if (!src || !tgt) continue;
    const x0 = src.x + src.w;
    const y0 = src.y + src.h / 2;
    const x3 = tgt.x - 2;
    const y3 = tgt.y + tgt.h / 2;
    const dx = x3 - x0;
    const span = Math.max(24, Math.min(Math.abs(dx) * 0.42, 130));
    const primary = g.edges[0];
    layoutEdges.push({
      id: `${g.source}->${g.target}`,
      source: g.source,
      target: g.target,
      kind: primary.kind,
      edges: g.edges,
      color: edgeColor(primary.kind),
      path: cubicPath(x0, y0, x3, y3, span),
      label: "",
      labelX: 0,
      labelY: 0,
    });
  }

  return {
    mode: "all",
    width,
    height,
    nodes,
    edges: layoutEdges,
    fileHeaders,
    moreNotes,
    emptyNote: null,
    bounds: { x: 0, y: 0, w: width, h: height },
  };
}
