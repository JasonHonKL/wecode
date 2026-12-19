// Deterministic layered layout + obstacle-aware edge routing for the module map.
//
// Layers: links are treated as "source depends on target". Modules with no incoming
// links sit at the top; dependencies flow downward. Cycles are broken greedily with
// DFS back-edge detection (back edges are still drawn, routed around the outside).
//
// Box sizing: widths are measured from BOTH the module label and the meta line with
// canvas text metrics when a DOM is available (CJK-safe) and a conservative unit
// estimate in pure-Node tests. Text that still exceeds the max width is ellipsized
// by measured width, so labels/meta never spill outside their box.
//
// Default routing (structured): orthogonal "band + gutter" routing. Every edge drops
// from its source bottom port into the horizontal gap band below its row, travels on
// a packed lane to the target column (adjacent forward edges) or out to an outer
// vertical gutter and around (back / same-layer / multi-layer edges), then enters the
// target from the top. All horizontal segments live in gaps between rows and all
// outer vertical segments live outside every box, so no segment can cross a box.
//
// Custom routing (dragged / persisted node positions): deterministic orthogonal A*
// over a sparse channel grid derived from box edges (Hanan grid) with bend penalties,
// so moved nodes still get clean routes that never cross another box.

import type { MapPayload, ModuleLink, ModuleNode } from "../types/wire";
import { clamp } from "./format";
import { edgeColor, edgeLabel } from "./kindMeta";
import { normalizeFolderPath } from "./tree";
import { t, tCount } from "../i18n";

/* -------------------------------------------------------------------------- */
/* Text measurement (CJK-aware, canvas-backed with a deterministic fallback)   */
/* -------------------------------------------------------------------------- */

export type MapTextKind = "label" | "meta";
export type MapTextMeasurer = (text: string, kind: MapTextKind) => number;

export const MAP_BOX_H = 48;
export const MAP_MIN_BOX_W = 152;
export const MAP_MAX_BOX_W = 340;
export const MAP_LABEL_X = 29;
export const MAP_META_X = 14;
export const MAP_LABEL_Y = 21;
export const MAP_META_Y = 37;
export const MAP_LABEL_RIGHT_PAD = 14;
export const MAP_META_RIGHT_PAD = 14;
const FIT_SAFETY = 2;

const FALLBACK_LABEL_UNIT = 7.3;
const FALLBACK_META_UNIT = 5.7;

let activeMeasurer: MapTextMeasurer | null | undefined;
const measureCache = new Map<string, number>();

/** Overrides text measurement (e.g. tests or a custom host). `null` forces the unit-math fallback. */
export function setMapTextMeasurer(next: MapTextMeasurer | null): void {
  activeMeasurer = next;
  measureCache.clear();
}

function createCanvasMeasurer(): MapTextMeasurer | null {
  if (typeof document === "undefined") return null;
  try {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const styles = getComputedStyle(document.documentElement);
    const mono = styles.getPropertyValue("--font-mono").trim() || "ui-monospace, monospace";
    const sans = styles.getPropertyValue("--font-sans").trim() || "system-ui, sans-serif";
    const fonts: Record<MapTextKind, string> = {
      label: `600 12px ${mono}`,
      meta: `500 10.5px ${sans}`,
    };
    return (text, kind) => {
      ctx.font = fonts[kind];
      return ctx.measureText(text).width;
    };
  } catch {
    return null;
  }
}

/** Approximate width in Latin-character units (CJK / full-width glyphs count as 2). */
function visualUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    units += cp > 0x2e7f ? 2 : 1;
  }
  return units;
}

/** Rendered width in px of map text for the given style ("label" or "meta"). */
export function measureMapText(text: string, kind: MapTextKind): number {
  if (!text) return 0;
  const key = `${kind}\u0000${text}`;
  const cached = measureCache.get(key);
  if (cached !== undefined) return cached;
  if (activeMeasurer === undefined) activeMeasurer = createCanvasMeasurer();
  const measured = activeMeasurer
    ? activeMeasurer(text, kind)
    : visualUnits(text) * (kind === "label" ? FALLBACK_LABEL_UNIT : FALLBACK_META_UNIT);
  if (measureCache.size > 4000) measureCache.clear();
  measureCache.set(key, measured);
  return measured;
}

/** Usable text width inside a box of width `boxW` for labels / meta lines. */
export function mapLabelMaxW(boxW: number): number {
  return Math.max(0, boxW - MAP_LABEL_X - MAP_LABEL_RIGHT_PAD);
}
export function mapMetaMaxW(boxW: number): number {
  return Math.max(0, boxW - MAP_META_X - MAP_META_RIGHT_PAD);
}

/**
 * Truncates `text` with a trailing ellipsis so it measures within `maxWidth`
 * (keeping a couple of px of slack for hinting/letter-spacing differences).
 */
export function fitMapText(text: string, maxWidth: number, kind: MapTextKind): string {
  if (!text) return "";
  if (maxWidth <= 0) return "";
  const budget = Math.max(0, maxWidth - FIT_SAFETY);
  if (measureMapText(text, kind) <= budget) return text;
  const ellipsis = "…";
  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = chars.slice(0, mid).join("").trimEnd() + ellipsis;
    if (measureMapText(candidate, kind) <= budget) lo = mid;
    else hi = mid - 1;
  }
  if (lo <= 0) return ellipsis;
  return chars.slice(0, lo).join("").trimEnd() + ellipsis;
}

/** Box width that fits both the label and the meta line with comfortable padding. */
export function mapBoxWidth(labelText: string, metaText: string): number {
  const needed = Math.max(
    measureMapText(labelText, "label") + MAP_LABEL_X + MAP_LABEL_RIGHT_PAD,
    measureMapText(metaText, "meta") + MAP_META_X + MAP_META_RIGHT_PAD,
  );
  return clamp(Math.ceil(needed + FIT_SAFETY), MAP_MIN_BOX_W, MAP_MAX_BOX_W);
}

/* -------------------------------------------------------------------------- */
/* Geometry constants                                                          */
/* -------------------------------------------------------------------------- */

const H_GAP = 42;
const LANE_PITCH = 8;
const LANE_PAD_Y = 10;
const LANE_CLEAR = 12;
const ROW_GAP_MIN = 44;
const TOP_BAND_MIN = 26;
const BOTTOM_BAND_MIN = 28;
const GUTTER_MARGIN = 18;
const GUTTER_PITCH = 7;
const CANVAS_PAD_X = 28;
const CANVAS_PAD_Y = 24;
const CORNER_RADIUS = 7;

/** Left/top floor for custom (dragged) positions; keeps outer routing channels on-canvas. */
export const MAP_MIN_POS = 32;
/** Minimum clearance kept around a dropped / restored box. */
export const MAP_DROP_GAP = 14;

/* -------------------------------------------------------------------------- */
/* Public types                                                                */
/* -------------------------------------------------------------------------- */

export interface MapPoint {
  x: number;
  y: number;
}

export interface MapPosition {
  x: number;
  y: number;
}

export type MapEdgeRouting = "band" | "gutter" | "obstacle";

export interface MapBox {
  module: ModuleNode;
  x: number;
  y: number;
  w: number;
  h: number;
  layer: number;
  /** Full module label (tooltips / aria). */
  label: string;
  /** Full meta line (tooltips / aria). */
  meta: string;
  /** Label fitted to the box width (ellipsized when necessary). */
  labelText: string;
  /** Meta line fitted to the box width (ellipsized when necessary). */
  metaText: string;
}

export interface MapEdge {
  key: string;
  link: ModuleLink;
  from: MapBox;
  to: MapBox;
  /** SVG path `d` (rounded orthogonal polyline). */
  path: string;
  /** Corner polyline in canvas coordinates (before rounding) — used by tests / hit checks. */
  points: MapPoint[];
  width: number;
  color: string;
  back: boolean;
  labelX: number;
  labelY: number;
  routing: MapEdgeRouting;
}

export interface MapLayout {
  boxes: MapBox[];
  edges: MapEdge[];
  width: number;
  height: number;
  layerCount: number;
  linkCount: number;
}

export interface MapLayoutOptions {
  /** Custom top-left positions keyed by module id (from dragging or localStorage). */
  positions?: Record<string, MapPosition> | null;
}

interface SizeInfo {
  w: number;
  label: string;
  labelText: string;
  meta: string;
  metaText: string;
}

/* -------------------------------------------------------------------------- */
/* Polyline helpers                                                            */
/* -------------------------------------------------------------------------- */

function simplifyPoints(points: MapPoint[]): MapPoint[] {
  const deduped: MapPoint[] = [];
  for (const p of points) {
    const last = deduped[deduped.length - 1];
    if (last && Math.abs(last.x - p.x) < 0.01 && Math.abs(last.y - p.y) < 0.01) continue;
    deduped.push(p);
  }
  const out: MapPoint[] = [];
  for (const p of deduped) {
    while (out.length >= 2) {
      const a = out[out.length - 2];
      const b = out[out.length - 1];
      const sameX = Math.abs(a.x - b.x) < 0.01 && Math.abs(b.x - p.x) < 0.01;
      const sameY = Math.abs(a.y - b.y) < 0.01 && Math.abs(b.y - p.y) < 0.01;
      if (sameX || sameY) out.pop();
      else break;
    }
    out.push(p);
  }
  return out;
}

function fmtCoord(n: number): string {
  const r = Math.round(n * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

/** Orthogonal polyline with softly rounded corners. */
function polylineToPath(rawPoints: MapPoint[], radius = CORNER_RADIUS): string {
  const pts = simplifyPoints(rawPoints);
  if (pts.length === 0) return "";
  let d = `M ${fmtCoord(pts[0].x)} ${fmtCoord(pts[0].y)}`;
  if (pts.length === 1) return d;
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1];
    const cur = pts[i];
    const next = pts[i + 1];
    const lenIn = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    const lenOut = Math.hypot(next.x - cur.x, next.y - cur.y);
    const r = Math.min(radius, lenIn / 2, lenOut / 2);
    if (r < 0.5) {
      d += ` L ${fmtCoord(cur.x)} ${fmtCoord(cur.y)}`;
      continue;
    }
    const inX = cur.x + ((prev.x - cur.x) / lenIn) * r;
    const inY = cur.y + ((prev.y - cur.y) / lenIn) * r;
    const outX = cur.x + ((next.x - cur.x) / lenOut) * r;
    const outY = cur.y + ((next.y - cur.y) / lenOut) * r;
    d += ` L ${fmtCoord(inX)} ${fmtCoord(inY)} Q ${fmtCoord(cur.x)} ${fmtCoord(cur.y)} ${fmtCoord(outX)} ${fmtCoord(outY)}`;
  }
  const last = pts[pts.length - 1];
  d += ` L ${fmtCoord(last.x)} ${fmtCoord(last.y)}`;
  return d;
}

function labelPointFor(points: MapPoint[]): { x: number; y: number } {
  let best = -1;
  let bestIndex = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const len = Math.abs(points[i + 1].x - points[i].x) + Math.abs(points[i + 1].y - points[i].y);
    if (len > best) {
      best = len;
      bestIndex = i;
    }
  }
  if (points.length === 0) return { x: 0, y: 0 };
  if (best <= 0 || points.length === 1) return { x: points[0].x, y: points[0].y };
  const a = points[bestIndex];
  const b = points[bestIndex + 1];
  if (Math.abs(a.y - b.y) < 0.01) return { x: (a.x + b.x) / 2, y: a.y };
  return { x: (a.x + b.x) / 2 + 9, y: (a.y + b.y) / 2 };
}

/* -------------------------------------------------------------------------- */
/* Overlap resolution + persistence helpers                                    */
/* -------------------------------------------------------------------------- */

export interface MapRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function rectsOverlap(a: MapRect, b: MapRect, gap: number): boolean {
  return (
    a.x < b.x + b.w + gap &&
    b.x < a.x + a.w + gap &&
    a.y < b.y + b.h + gap &&
    b.y < a.y + a.h + gap
  );
}

/** Nearest y (keeping x) where `rect` clears every obstacle by at least `gap` px. */
export function findFreeMapY(
  rect: MapRect,
  obstacles: MapRect[],
  gap = MAP_DROP_GAP,
  minY = 0,
): number {
  const collides = (y: number) =>
    obstacles.some((o) => rectsOverlap({ x: rect.x, y, w: rect.w, h: rect.h }, o, gap));
  if (rect.y >= minY && !collides(rect.y)) return rect.y;
  const step = 8;
  const maxSteps = 600;
  for (let i = 1; i <= maxSteps; i++) {
    const up = rect.y - i * step;
    if (up >= minY && !collides(up)) return up;
    const down = rect.y + i * step;
    if (!collides(down)) return down;
  }
  return Math.max(minY, rect.y);
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

const MAP_SIGNATURE_VERSION = "v2";

/**
 * Stable signature for the current module set + depth (FNV-1a of the sorted module ids).
 * Saved drag positions are stored per signature so layouts / projects never collide.
 */
export function mapLayoutSignature(map: MapPayload | null | undefined): string {
  const ids = (map?.modules ?? []).map((m) => m.id).sort();
  const depth = map?.depth ?? 0;
  const root = (map?.root ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  return `${MAP_SIGNATURE_VERSION}-d${depth}-${fnv1a(`${depth}|${root}|${ids.join(",")}`)}`;
}

export const MAP_POS_STORAGE_PREFIX = "wecode.map.pos.";

export function mapPositionsStorageKey(signature: string): string {
  return `${MAP_POS_STORAGE_PREFIX}${signature}`;
}

export function readMapPositions(signature: string): Record<string, MapPosition> {
  try {
    if (typeof window === "undefined" || !signature) return {};
    const raw = window.localStorage.getItem(mapPositionsStorageKey(signature));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, MapPosition> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const x = Number((value as { x?: unknown }).x);
      const y = Number((value as { y?: unknown }).y);
      if (Number.isFinite(x) && Number.isFinite(y)) out[id] = { x, y };
    }
    return out;
  } catch {
    return {};
  }
}

export function writeMapPositions(signature: string, positions: Record<string, MapPosition>): void {
  try {
    if (typeof window === "undefined" || !signature) return;
    const key = mapPositionsStorageKey(signature);
    if (Object.keys(positions).length === 0) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(positions));
  } catch {
    // Storage can be unavailable — in-memory positions still work for this session.
  }
}

export function clearMapPositions(signature: string): void {
  try {
    if (typeof window === "undefined" || !signature) return;
    window.localStorage.removeItem(mapPositionsStorageKey(signature));
  } catch {
    // ignore
  }
}

/**
 * Validates saved positions against the current boxes and nudges any overlapping
 * boxes along y (deterministically, sorted by module id) so restored layouts never
 * contain intersecting boxes.
 */
export function resolveMapPositions(
  boxes: MapBox[],
  raw: Record<string, MapPosition>,
): Record<string, MapPosition> {
  const effective = new Map<string, MapRect>(
    boxes.map((b) => [b.module.id, { x: b.x, y: b.y, w: b.w, h: b.h }]),
  );
  const ids = Object.keys(raw)
    .filter((id) => effective.has(id) && raw[id] && Number.isFinite(raw[id].x) && Number.isFinite(raw[id].y))
    .sort();
  const result: Record<string, MapPosition> = {};
  for (const id of ids) {
    const rect = effective.get(id) as MapRect;
    const x = clamp(Math.round(raw[id].x * 10) / 10, MAP_MIN_POS, 100000);
    const wantedY = clamp(Math.round(raw[id].y * 10) / 10, MAP_MIN_POS, 100000);
    const others: MapRect[] = [];
    for (const [otherId, otherRect] of effective) {
      if (otherId !== id) others.push(otherRect);
    }
    const y =
      Math.round(findFreeMapY({ x, y: wantedY, w: rect.w, h: rect.h }, others, MAP_DROP_GAP, MAP_MIN_POS) * 10) / 10;
    result[id] = { x, y };
    effective.set(id, { x, y, w: rect.w, h: rect.h });
  }
  return result;
}

/* -------------------------------------------------------------------------- */
/* Port assignment                                                             */
/* -------------------------------------------------------------------------- */

interface PortLike {
  fromId: string;
  toId: string;
  key: string;
  sx?: number;
  tx?: number;
}

/**
 * Distributes bottom (source) ports along each box's lower edge and top (target)
 * ports along each box's upper edge so parallel edges fan out instead of stacking.
 */
function assignPorts(
  rects: Map<string, MapRect>,
  outgoing: Map<string, PortLike[]>,
  incoming: Map<string, PortLike[]>,
): void {
  for (const [boxId, list] of outgoing) {
    const rect = rects.get(boxId);
    if (!rect) continue;
    const sorted = [...list].sort((a, b) => {
      const ta = rects.get(a.toId);
      const tb = rects.get(b.toId);
      return (
        (ta ? ta.x + ta.w / 2 : 0) - (tb ? tb.x + tb.w / 2 : 0) ||
        (ta ? ta.y : 0) - (tb ? tb.y : 0) ||
        a.key.localeCompare(b.key)
      );
    });
    const n = sorted.length;
    const spacing = n > 1 ? Math.min(16, (rect.w - 36) / (n - 1)) : 0;
    const cx = rect.x + rect.w / 2;
    sorted.forEach((edge, i) => {
      edge.sx = cx + (i - (n - 1) / 2) * spacing;
    });
  }
  for (const [boxId, list] of incoming) {
    const rect = rects.get(boxId);
    if (!rect) continue;
    const sorted = [...list].sort((a, b) => {
      const sa = rects.get(a.fromId);
      const sb = rects.get(b.fromId);
      return (
        (sa ? sa.x + sa.w / 2 : 0) - (sb ? sb.x + sb.w / 2 : 0) ||
        (sa ? sa.y : 0) - (sb ? sb.y : 0) ||
        a.key.localeCompare(b.key)
      );
    });
    const n = sorted.length;
    const spacing = n > 1 ? Math.min(16, (rect.w - 36) / (n - 1)) : 0;
    const cx = rect.x + rect.w / 2;
    sorted.forEach((edge, i) => {
      edge.tx = cx + (i - (n - 1) / 2) * spacing;
    });
  }
}

/* -------------------------------------------------------------------------- */
/* Structured (band + gutter) routing                                          */
/* -------------------------------------------------------------------------- */

interface EdgePlan extends PortLike {
  link: ModuleLink;
  fromRow: number;
  toRow: number;
  back: boolean;
  width: number;
  color: string;
  direct: boolean;
  side: -1 | 1;
  gutterLane: number;
  gx: number;
  bandA: number;
  bandB: number;
  laneA: number;
  laneB: number;
}

interface StructuredResult {
  boxes: MapBox[];
  edges: MapEdge[];
  width: number;
  height: number;
}

function edgeStyle(link: ModuleLink): { width: number; color: string } {
  const count = Math.max(1, link.count ?? 1);
  const width = clamp(1.1 + Math.log2(count + 1) * 0.75, 1.3, 4.6);
  const kindEntries = Object.entries(link.kinds ?? {}).sort((a, b) => b[1] - a[1]);
  return { width, color: edgeColor(kindEntries[0]?.[0]) };
}

function makeEdge(
  plan: {
    key: string;
    link: ModuleLink;
    from: MapBox;
    to: MapBox;
    width: number;
    color: string;
    back: boolean;
  },
  routing: MapEdgeRouting,
  rawPoints: MapPoint[],
): MapEdge {
  const points = simplifyPoints(rawPoints);
  const label = labelPointFor(points);
  return {
    key: plan.key,
    link: plan.link,
    from: plan.from,
    to: plan.to,
    path: polylineToPath(points),
    points,
    width: plan.width,
    color: plan.color,
    back: plan.back,
    labelX: Math.round(label.x * 10) / 10,
    labelY: Math.round(label.y * 10) / 10,
    routing,
  };
}

function sortEdges(edges: MapEdge[]): MapEdge[] {
  return [...edges].sort(
    (a, b) =>
      Number(a.back) - Number(b.back) ||
      a.width - b.width ||
      a.key.localeCompare(b.key) ||
      a.from.module.id.localeCompare(b.from.module.id) ||
      a.to.module.id.localeCompare(b.to.module.id),
  );
}

function buildStructuredLayout(
  byId: Map<string, ModuleNode>,
  links: ModuleLink[],
  rows: string[][],
  layerValue: Map<string, number>,
  sizes: Map<string, SizeInfo>,
): StructuredResult {
  const rowCount = rows.length;
  const rowOfId = new Map<string, number>();
  rows.forEach((ids, r) => ids.forEach((id) => rowOfId.set(id, r)));

  // 1. Row widths and centered x positions (content coordinates starting at 0).
  const rowWidths = rows.map(
    (ids) =>
      ids.reduce((sum, id) => sum + (sizes.get(id)?.w ?? MAP_MIN_BOX_W), 0) +
      Math.max(0, ids.length - 1) * H_GAP,
  );
  const contentW = Math.max(1, ...rowWidths);
  const contentX = new Map<string, number>();
  rows.forEach((ids, r) => {
    let cursor = (contentW - rowWidths[r]) / 2;
    for (const id of ids) {
      contentX.set(id, cursor);
      cursor += (sizes.get(id)?.w ?? MAP_MIN_BOX_W) + H_GAP;
    }
  });

  const rects = new Map<string, MapRect>();
  for (const [id, x] of contentX) {
    rects.set(id, { x, y: 0, w: sizes.get(id)?.w ?? MAP_MIN_BOX_W, h: MAP_BOX_H });
  }

  // 2. Edge plans in deterministic key order.
  const sortedLinks = [...links].sort(
    (a, b) =>
      a.source.localeCompare(b.source) ||
      a.target.localeCompare(b.target) ||
      (a.kinds ? Object.keys(a.kinds).sort().join(",") : "").localeCompare(
        b.kinds ? Object.keys(b.kinds).sort().join(",") : "",
      ),
  );
  const plans: EdgePlan[] = [];
  const outgoing = new Map<string, EdgePlan[]>();
  const incoming = new Map<string, EdgePlan[]>();
  for (const link of sortedLinks) {
    const fromRow = rowOfId.get(link.source);
    const toRow = rowOfId.get(link.target);
    if (fromRow === undefined || toRow === undefined) continue;
    const style = edgeStyle(link);
    const key = `${link.source}->${link.target}`;
    const plan: EdgePlan = {
      key,
      link,
      fromId: link.source,
      toId: link.target,
      fromRow,
      toRow,
      back: (layerValue.get(link.target) ?? 0) <= (layerValue.get(link.source) ?? 0),
      width: style.width,
      color: style.color,
      direct: toRow === fromRow + 1,
      side: 1,
      gutterLane: 0,
      gx: 0,
      bandA: fromRow,
      bandB: toRow - 1,
      laneA: 0,
      laneB: 0,
    };
    plans.push(plan);
    const outList = outgoing.get(link.source);
    if (outList) outList.push(plan);
    else outgoing.set(link.source, [plan]);
    const inList = incoming.get(link.target);
    if (inList) inList.push(plan);
    else incoming.set(link.target, [plan]);
  }
  assignPorts(rects, outgoing, incoming);

  // 3. Pick an outer gutter side for every non-adjacent edge (shorter side wins).
  const sideCounts = { left: 0, right: 0 };
  const gutterEdges: EdgePlan[] = [];
  for (const p of plans.sort((a, b) => a.key.localeCompare(b.key))) {
    if (p.direct) continue;
    const sx = p.sx ?? 0;
    const tx = p.tx ?? 0;
    const leftCost = sx + tx;
    const rightCost = contentW * 2 - sx - tx;
    if (Math.abs(leftCost - rightCost) > 1) p.side = leftCost < rightCost ? -1 : 1;
    else p.side = sideCounts.left <= sideCounts.right ? -1 : 1;
    if (p.side < 0) sideCounts.left += 1;
    else sideCounts.right += 1;
    gutterEdges.push(p);
  }
  for (const side of [-1, 1] as const) {
    const list = gutterEdges.filter((p) => p.side === side).sort((a, b) => a.key.localeCompare(b.key));
    list.forEach((p, i) => {
      p.gutterLane = i;
      p.gx = side < 0 ? -(GUTTER_MARGIN + i * GUTTER_PITCH) : contentW + GUTTER_MARGIN + i * GUTTER_PITCH;
    });
  }

  // 4. Pack horizontal intervals into lanes per band (top band = -1, gap after row i = i).
  const bandCount = rowCount + 1;
  const bandIdOf = (band: number) => band + 1;
  interface BandSeg {
    key: string;
    which: "A" | "B";
    x1: number;
    x2: number;
    plan: EdgePlan;
  }
  const bandSegs: BandSeg[][] = Array.from({ length: bandCount }, () => []);
  for (const p of plans) {
    const sx = p.sx ?? 0;
    const tx = p.tx ?? 0;
    if (p.direct) {
      bandSegs[bandIdOf(p.bandA)].push({
        key: p.key,
        which: "A",
        x1: Math.min(sx, tx),
        x2: Math.max(sx, tx),
        plan: p,
      });
    } else {
      bandSegs[bandIdOf(p.bandA)].push({
        key: p.key,
        which: "A",
        x1: Math.min(sx, p.gx),
        x2: Math.max(sx, p.gx),
        plan: p,
      });
      bandSegs[bandIdOf(p.bandB)].push({
        key: p.key,
        which: "B",
        x1: Math.min(p.gx, tx),
        x2: Math.max(p.gx, tx),
        plan: p,
      });
    }
  }
  const bandLaneCount: number[] = [];
  for (let b = 0; b < bandCount; b++) {
    const segs = bandSegs[b].sort(
      (a, c) =>
        a.x1 - c.x1 ||
        a.x2 - c.x2 ||
        a.key.localeCompare(c.key) ||
        a.which.localeCompare(c.which),
    );
    const laneEnds: number[] = [];
    for (const seg of segs) {
      let lane = laneEnds.findIndex((end) => seg.x1 >= end + LANE_CLEAR);
      if (lane < 0) {
        lane = laneEnds.length;
        laneEnds.push(seg.x2);
      } else {
        laneEnds[lane] = seg.x2;
      }
      if (seg.which === "A") seg.plan.laneA = lane;
      else seg.plan.laneB = lane;
    }
    bandLaneCount[b] = laneEnds.length;
  }

  // 5. Band heights and row y positions.
  const bandHeight = (b: number) => {
    const min = b === 0 ? TOP_BAND_MIN : b === rowCount ? BOTTOM_BAND_MIN : ROW_GAP_MIN;
    const lanes = bandLaneCount[b] ?? 0;
    return Math.max(min, lanes > 0 ? LANE_PAD_Y * 2 + lanes * LANE_PITCH : 0);
  };
  const bandTops: number[] = new Array(bandCount);
  const rowTops: number[] = new Array(rowCount);
  bandTops[0] = 0;
  let cursorY = bandHeight(0);
  for (let r = 0; r < rowCount; r++) {
    rowTops[r] = cursorY;
    const below = cursorY + MAP_BOX_H;
    bandTops[r + 1] = below;
    cursorY = below + bandHeight(r + 1);
  }
  const contentH = cursorY;
  const bandLaneY = (band: number, lane: number) => {
    const bi = bandIdOf(band);
    const count = bandLaneCount[bi] ?? 0;
    const h = bandHeight(bi);
    return bandTops[bi] + (h - count * LANE_PITCH) / 2 + (lane + 0.5) * LANE_PITCH;
  };

  // 6. Horizontal canvas padding for outer gutter lanes.
  const offsetX =
    CANVAS_PAD_X + GUTTER_MARGIN + Math.max(0, sideCounts.left - 1) * GUTTER_PITCH;
  const width =
    offsetX +
    contentW +
    GUTTER_MARGIN +
    Math.max(0, sideCounts.right - 1) * GUTTER_PITCH +
    CANVAS_PAD_X;

  // 7. Materialise boxes.
  const boxes: MapBox[] = [];
  const boxById = new Map<string, MapBox>();
  rows.forEach((ids, r) => {
    for (const id of ids) {
      const m = byId.get(id);
      const sz = sizes.get(id);
      if (!m || !sz) continue;
      const box: MapBox = {
        module: m,
        x: (contentX.get(id) ?? 0) + offsetX,
        y: rowTops[r],
        w: sz.w,
        h: MAP_BOX_H,
        layer: layerValue.get(id) ?? r,
        label: sz.label,
        meta: sz.meta,
        labelText: sz.labelText,
        metaText: sz.metaText,
      };
      boxes.push(box);
      boxById.set(id, box);
    }
  });

  // 8. Materialise routed edges.
  const edges: MapEdge[] = [];
  for (const p of plans) {
    const from = boxById.get(p.fromId);
    const to = boxById.get(p.toId);
    if (!from || !to) continue;
    const sx = (p.sx ?? 0) + offsetX;
    const tx = (p.tx ?? 0) + offsetX;
    const sy = from.y + from.h;
    const ty = to.y;
    let raw: MapPoint[];
    if (p.direct) {
      const y = bandLaneY(p.bandA, p.laneA);
      raw = [
        { x: sx, y: sy },
        { x: sx, y },
        { x: tx, y },
        { x: tx, y: ty },
      ];
    } else {
      const gx = p.gx + offsetX;
      const ya = bandLaneY(p.bandA, p.laneA);
      const yb = bandLaneY(p.bandB, p.laneB);
      raw = [
        { x: sx, y: sy },
        { x: sx, y: ya },
        { x: gx, y: ya },
        { x: gx, y: yb },
        { x: tx, y: yb },
        { x: tx, y: ty },
      ];
    }
    edges.push(
      makeEdge(
        { key: p.key, link: p.link, from, to, width: p.width, color: p.color, back: p.back },
        p.direct ? "band" : "gutter",
        raw,
      ),
    );
  }

  return { boxes, edges: sortEdges(edges), width, height: contentH };
}

/* -------------------------------------------------------------------------- */
/* Obstacle-aware orthogonal router (A* on a sparse channel grid)              */
/* -------------------------------------------------------------------------- */

const ROUTE_CLEAR = 10;
const ROUTE_BEND = 24;
const ROUTE_EPS = 0.01;
const OUTER_CHANNELS = [0, 8];

function uniqSorted(values: number[]): number[] {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  const out: number[] = [];
  for (const v of sorted) {
    if (out.length === 0 || v - out[out.length - 1] > 0.01) out.push(v);
  }
  return out;
}

function nearestIndex(sorted: number[], value: number): number {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(sorted[lo - 1] - value) < Math.abs(sorted[lo] - value)) return lo - 1;
  return lo;
}

class StateHeap {
  private states: number[] = [];
  private fs: number[] = [];
  private hs: number[] = [];

  get size(): number {
    return this.states.length;
  }

  private less(i: number, j: number): boolean {
    const fi = this.fs[i];
    const fj = this.fs[j];
    if (fi !== fj) return fi < fj;
    const hi = this.hs[i];
    const hj = this.hs[j];
    if (hi !== hj) return hi < hj;
    return this.states[i] < this.states[j];
  }

  private swap(i: number, j: number): void {
    const s = this.states[i];
    this.states[i] = this.states[j];
    this.states[j] = s;
    const f = this.fs[i];
    this.fs[i] = this.fs[j];
    this.fs[j] = f;
    const h = this.hs[i];
    this.hs[i] = this.hs[j];
    this.hs[j] = h;
  }

  push(state: number, f: number, h: number): void {
    let i = this.states.length;
    this.states.push(state);
    this.fs.push(f);
    this.hs.push(h);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.less(i, parent)) break;
      this.swap(i, parent);
      i = parent;
    }
  }

  pop(): { state: number; f: number } | null {
    if (this.states.length === 0) return null;
    const topState = this.states[0];
    const topF = this.fs[0];
    const lastState = this.states.pop() as number;
    const lastF = this.fs.pop() as number;
    const lastH = this.hs.pop() as number;
    if (this.states.length > 0) {
      this.states[0] = lastState;
      this.fs[0] = lastF;
      this.hs[0] = lastH;
      let i = 0;
      for (;;) {
        const left = i * 2 + 1;
        const right = left + 1;
        let smallest = i;
        if (left < this.states.length && this.less(left, smallest)) smallest = left;
        if (right < this.states.length && this.less(right, smallest)) smallest = right;
        if (smallest === i) break;
        this.swap(i, smallest);
        i = smallest;
      }
    }
    return { state: topState, f: topF };
  }
}

/** A* routing request: start (source bottom port) → target (target top port). */
interface RouteRequest {
  sx: number;
  sy: number;
  tx: number;
  ty: number;
}

class OrthogonalRouter {
  private readonly boxes: MapRect[];
  private readonly xs: number[];
  private readonly ys: number[];
  private readonly nx: number;
  private readonly ny: number;
  private readonly blocked: Uint8Array;
  private readonly neighbor: Int32Array;
  private readonly g: Float64Array;
  private readonly parent: Int32Array;
  private readonly seen: Int32Array;
  private readonly closed: Int32Array;
  private readonly fScore: Float64Array;
  private stamp = 0;
  private readonly outerBottom: number;

  constructor(boxes: MapRect[], portXs: number[], portYs: number[]) {
    this.boxes = boxes;
    const xsRaw: number[] = [...portXs];
    const ysRaw: number[] = [...portYs];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const b of boxes) {
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.w);
      maxY = Math.max(maxY, b.y + b.h);
      xsRaw.push(b.x - ROUTE_CLEAR, b.x + b.w + ROUTE_CLEAR);
      ysRaw.push(b.y - ROUTE_CLEAR, b.y + b.h + ROUTE_CLEAR);
    }
    if (!Number.isFinite(minX)) {
      minX = 0;
      minY = 0;
      maxX = 1;
      maxY = 1;
    }
    this.outerBottom = maxY + ROUTE_CLEAR + 16;
    for (const extra of OUTER_CHANNELS) {
      xsRaw.push(minX - ROUTE_CLEAR - extra, maxX + ROUTE_CLEAR + extra);
      ysRaw.push(minY - ROUTE_CLEAR - extra, maxY + ROUTE_CLEAR + extra);
    }
    this.xs = uniqSorted(xsRaw);
    this.ys = uniqSorted(ysRaw);
    this.nx = this.xs.length;
    this.ny = this.ys.length;
    const nodeCount = this.nx * this.ny;
    this.blocked = new Uint8Array(nodeCount);
    for (let iy = 0; iy < this.ny; iy++) {
      const y = this.ys[iy];
      for (let ix = 0; ix < this.nx; ix++) {
        const x = this.xs[ix];
        let inside = false;
        for (const b of this.boxes) {
          if (x > b.x + ROUTE_EPS && x < b.x + b.w - ROUTE_EPS && y > b.y + ROUTE_EPS && y < b.y + b.h - ROUTE_EPS) {
            inside = true;
            break;
          }
        }
        if (inside) this.blocked[iy * this.nx + ix] = 1;
      }
    }
    this.neighbor = new Int32Array(nodeCount * 4).fill(-1);
    for (let iy = 0; iy < this.ny; iy++) {
      for (let ix = 0; ix < this.nx; ix++) {
        const node = iy * this.nx + ix;
        if (this.blocked[node]) continue;
        const x = this.xs[ix];
        const y = this.ys[iy];
        if (iy > 0) {
          const nb = node - this.nx;
          if (!this.blocked[nb] && !this.vBlocked(x, this.ys[iy - 1], y)) this.neighbor[node * 4 + 0] = nb;
        }
        if (ix + 1 < this.nx) {
          const nb = node + 1;
          if (!this.blocked[nb] && !this.hBlocked(y, x, this.xs[ix + 1])) this.neighbor[node * 4 + 1] = nb;
        }
        if (iy + 1 < this.ny) {
          const nb = node + this.nx;
          if (!this.blocked[nb] && !this.vBlocked(x, y, this.ys[iy + 1])) this.neighbor[node * 4 + 2] = nb;
        }
        if (ix > 0) {
          const nb = node - 1;
          if (!this.blocked[nb] && !this.hBlocked(y, this.xs[ix - 1], x)) this.neighbor[node * 4 + 3] = nb;
        }
      }
    }
    const states = nodeCount * 4;
    this.g = new Float64Array(states);
    this.parent = new Int32Array(states);
    this.seen = new Int32Array(states);
    this.closed = new Int32Array(states);
    this.fScore = new Float64Array(states);
  }

  private nextStamp(): number {
    this.stamp += 1;
    if (this.stamp > 2_000_000_000) {
      this.seen.fill(0);
      this.closed.fill(0);
      this.stamp = 1;
    }
    return this.stamp;
  }

  /** Outer bottom channel y (below every box) — used as a last-resort fallback. */
  get bottomChannel(): number {
    return this.outerBottom;
  }

  private hBlocked(y: number, x1: number, x2: number): boolean {
    for (const b of this.boxes) {
      if (y > b.y + ROUTE_EPS && y < b.y + b.h - ROUTE_EPS && b.x < x2 - ROUTE_EPS && b.x + b.w > x1 + ROUTE_EPS) {
        return true;
      }
    }
    return false;
  }

  private vBlocked(x: number, y1: number, y2: number): boolean {
    for (const b of this.boxes) {
      if (x > b.x + ROUTE_EPS && x < b.x + b.w - ROUTE_EPS && b.y < y2 - ROUTE_EPS && b.y + b.h > y1 + ROUTE_EPS) {
        return true;
      }
    }
    return false;
  }

  route(req: RouteRequest): MapPoint[] | null {
    const ixS = nearestIndex(this.xs, req.sx);
    const iyS = nearestIndex(this.ys, req.sy);
    const ixT = nearestIndex(this.xs, req.tx);
    const iyT = nearestIndex(this.ys, req.ty);
    const startNode = iyS * this.nx + ixS;
    const targetNode = iyT * this.nx + ixT;
    if (this.blocked[startNode] || this.blocked[targetNode]) return null;
    const targetX = this.xs[ixT];
    const targetY = this.ys[iyT];
    const stamp = this.nextStamp();
    const heap = new StateHeap();
    const stateCount = this.nx * this.ny * 4;
    const startState = startNode * 4 + 2; // starts moving down
    const hCost = (node: number) => {
      const ix = node % this.nx;
      const iy = Math.floor(node / this.nx);
      return Math.abs(this.xs[ix] - targetX) + Math.abs(this.ys[iy] - targetY);
    };
    this.g[startState] = 0;
    this.parent[startState] = -1;
    this.seen[startState] = stamp;
    this.fScore[startState] = hCost(startNode);
    heap.push(startState, hCost(startNode), hCost(startNode));

    while (heap.size > 0) {
      const top = heap.pop();
      if (!top) break;
      const state = top.state;
      if (this.closed[state] === stamp) continue;
      this.closed[state] = stamp;
      const node = Math.floor(state / 4);
      const dir = state % 4;
      if (node === targetNode && dir === 2) {
        // Reconstruct node path.
        const nodes: number[] = [];
        let cursor = state;
        while (cursor >= 0) {
          nodes.push(Math.floor(cursor / 4));
          cursor = this.parent[cursor];
        }
        nodes.reverse();
        const points: MapPoint[] = nodes.map((n) => ({
          x: this.xs[n % this.nx],
          y: this.ys[Math.floor(n / this.nx)],
        }));
        if (points.length > 0) {
          points[0] = { x: req.sx, y: req.sy };
          points[points.length - 1] = { x: req.tx, y: req.ty };
        }
        return points;
      }
      const curX = this.xs[node % this.nx];
      const curY = this.ys[Math.floor(node / this.nx)];
      for (let d = 0; d < 4; d++) {
        const nb = this.neighbor[node * 4 + d];
        if (nb < 0) continue;
        // Leave the source straight down; arrive at the target straight down.
        if (node === startNode && d === 0) continue;
        if (nb === targetNode && d !== 2) continue;
        const nextState = nb * 4 + d;
        if (nextState >= stateCount || this.closed[nextState] === stamp) continue;
        const nxX = this.xs[nb % this.nx];
        const nyY = this.ys[Math.floor(nb / this.nx)];
        const step = Math.abs(nxX - curX) + Math.abs(nyY - curY);
        const tentative = this.g[state] + step + (d === dir ? 0 : ROUTE_BEND);
        if (this.seen[nextState] === stamp && tentative >= this.g[nextState]) continue;
        this.seen[nextState] = stamp;
        this.g[nextState] = tentative;
        this.parent[nextState] = state;
        const h = hCost(nb);
        this.fScore[nextState] = tentative + h;
        heap.push(nextState, tentative + h, h);
      }
    }
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Positioned layout (custom / dragged nodes)                                  */
/* -------------------------------------------------------------------------- */

function buildPositionedLayout(
  base: StructuredResult & { layerCount: number },
  links: ModuleLink[],
  layerValue: Map<string, number>,
  positions: Record<string, MapPosition>,
): MapLayout {
  // Apply custom positions on top of base boxes; boxes keep their computed size.
  const boxes: MapBox[] = base.boxes.map((b) => {
    const pos = positions[b.module.id];
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return b;
    return {
      ...b,
      x: clamp(Math.round(pos.x * 10) / 10, MAP_MIN_POS, 100000),
      y: clamp(Math.round(pos.y * 10) / 10, MAP_MIN_POS, 100000),
    };
  });
  const boxById = new Map(boxes.map((b) => [b.module.id, b]));
  const rects = new Map<string, MapRect>(
    boxes.map((b) => [b.module.id, { x: b.x, y: b.y, w: b.w, h: b.h }]),
  );

  // Deterministic edge plans and port fan-out.
  const sortedLinks = [...links].sort(
    (a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target),
  );
  interface PosPlan extends PortLike {
    link: ModuleLink;
    width: number;
    color: string;
    back: boolean;
  }
  const plans: PosPlan[] = [];
  const outgoing = new Map<string, PosPlan[]>();
  const incoming = new Map<string, PosPlan[]>();
  for (const link of sortedLinks) {
    if (!boxById.has(link.source) || !boxById.has(link.target)) continue;
    const style = edgeStyle(link);
    const plan: PosPlan = {
      key: `${link.source}->${link.target}`,
      fromId: link.source,
      toId: link.target,
      link,
      width: style.width,
      color: style.color,
      back: (layerValue.get(link.target) ?? 0) <= (layerValue.get(link.source) ?? 0),
    };
    plans.push(plan);
    const outList = outgoing.get(link.source);
    if (outList) outList.push(plan);
    else outgoing.set(link.source, [plan]);
    const inList = incoming.get(link.target);
    if (inList) inList.push(plan);
    else incoming.set(link.target, [plan]);
  }
  assignPorts(rects, outgoing, incoming);

  const portXs: number[] = [];
  const portYs: number[] = [];
  for (const p of plans) {
    const from = boxById.get(p.fromId);
    const to = boxById.get(p.toId);
    if (!from || !to) continue;
    portXs.push(p.sx ?? 0, p.tx ?? 0);
    portYs.push(from.y + from.h, to.y);
  }
  const boxRects = boxes.map((b) => ({ x: b.x, y: b.y, w: b.w, h: b.h }));
  const router = new OrthogonalRouter(boxRects, portXs, portYs);

  const edges: MapEdge[] = [];
  let maxX = 0;
  let maxY = 0;
  for (const b of boxes) {
    maxX = Math.max(maxX, b.x + b.w);
    maxY = Math.max(maxY, b.y + b.h);
  }
  for (const p of plans) {
    const from = boxById.get(p.fromId);
    const to = boxById.get(p.toId);
    if (!from || !to) continue;
    const sx = p.sx ?? from.x + from.w / 2;
    const sy = from.y + from.h;
    const tx = p.tx ?? to.x + to.w / 2;
    const ty = to.y;
    let points = router.route({ sx, sy, tx, ty });
    if (!points) {
      // Degenerate fallback (e.g. transient overlap while dragging): route below
      // every box through the outer bottom channel.
      const bottom = Math.max(router.bottomChannel, Math.max(maxY, ty) + 28);
      points = [
        { x: sx, y: sy },
        { x: sx, y: bottom },
        { x: tx, y: bottom },
        { x: tx, y: ty },
      ];
    }
    for (const pt of points) {
      maxX = Math.max(maxX, pt.x);
      maxY = Math.max(maxY, pt.y);
    }
    edges.push(
      makeEdge(
        { key: p.key, link: p.link, from, to, width: p.width, color: p.color, back: p.back },
        "obstacle",
        points,
      ),
    );
  }

  const width = Math.max(1, Math.ceil(maxX + CANVAS_PAD_X + 4));
  const height = Math.max(1, Math.ceil(maxY + CANVAS_PAD_Y + 4));
  return {
    boxes,
    edges: sortEdges(edges),
    width,
    height,
    layerCount: base.layerCount,
    linkCount: edges.length,
  };
}

/* -------------------------------------------------------------------------- */
/* Main layout entry                                                           */
/* -------------------------------------------------------------------------- */

export function layoutMap(
  map: MapPayload | null | undefined,
  options?: MapLayoutOptions,
): MapLayout {
  const modules = [...(map?.modules ?? [])].sort(
    (a, b) => a.path.localeCompare(b.path) || a.id.localeCompare(b.id),
  );
  if (modules.length === 0) {
    return { boxes: [], edges: [], width: 0, height: 0, layerCount: 0, linkCount: 0 };
  }

  const order = new Map<string, number>();
  modules.forEach((m, i) => order.set(m.id, i));
  // Links may reference modules by id or by path — resolve both to the canonical module id.
  const alias = new Map<string, string>();
  for (const m of modules) {
    alias.set(m.id, m.id);
    alias.set(m.path, m.id);
    alias.set(normalizeFolderPath(m.path), m.id);
  }
  const resolve = (key: string): string | null =>
    alias.get(key) ?? alias.get(normalizeFolderPath(key)) ?? null;
  const links: ModuleLink[] = [];
  for (const raw of map?.links ?? []) {
    const source = resolve(raw.source);
    const target = resolve(raw.target);
    if (!source || !target || source === target) continue;
    if (!order.has(source) || !order.has(target)) continue;
    links.push(source === raw.source && target === raw.target ? raw : { ...raw, source, target });
  }

  const outgoing = new Map<string, ModuleLink[]>();
  const incoming = new Map<string, ModuleLink[]>();
  for (const m of modules) {
    outgoing.set(m.id, []);
    incoming.set(m.id, []);
  }
  for (const l of links) {
    outgoing.get(l.source)?.push(l);
    incoming.get(l.target)?.push(l);
  }
  for (const list of outgoing.values()) {
    list.sort((a, b) => (order.get(a.target) ?? 0) - (order.get(b.target) ?? 0));
  }

  // DFS postorder; edges pointing to a node on the current stack are back edges (ignored for layers).
  const state = new Map<string, 0 | 1 | 2>();
  const postorder: string[] = [];
  const backLinks = new Set<ModuleLink>();
  const visit = (id: string) => {
    state.set(id, 1);
    for (const l of outgoing.get(id) ?? []) {
      const s = state.get(l.target) ?? 0;
      if (s === 1) {
        backLinks.add(l);
      } else if (s === 0) {
        visit(l.target);
      }
    }
    state.set(id, 2);
    postorder.push(id);
  };
  for (const m of modules) {
    if ((state.get(m.id) ?? 0) === 0) visit(m.id);
  }

  // Longest path layering: process sources before dependencies.
  const layer = new Map<string, number>();
  for (const m of modules) layer.set(m.id, 0);
  for (const u of [...postorder].reverse()) {
    const lu = layer.get(u) ?? 0;
    for (const l of outgoing.get(u) ?? []) {
      if (backLinks.has(l)) continue;
      const cur = layer.get(l.target) ?? 0;
      if (cur < lu + 1) layer.set(l.target, lu + 1);
    }
  }

  const maxLayer = modules.reduce((m, mod) => Math.max(m, layer.get(mod.id) ?? 0), 0);
  const layers: string[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const m of modules) layers[layer.get(m.id) ?? 0].push(m.id);

  const pos = new Map<string, number>();
  const reindex = (ids: string[]) => {
    ids.forEach((id, i) => pos.set(id, ids.length <= 1 ? 0.5 : i / (ids.length - 1)));
  };
  layers.forEach(reindex);

  // Barycenter sweeps (down then up, twice) for fewer edge crossings.
  for (let pass = 0; pass < 2; pass++) {
    for (let L = 1; L <= maxLayer; L++) {
      const scored = layers[L].map((id, idx) => {
        const parents = (incoming.get(id) ?? []).filter(
          (l) => !backLinks.has(l) && (layer.get(l.source) ?? 0) < L,
        );
        const bary = parents.length
          ? parents.reduce((s, l) => s + (pos.get(l.source) ?? 0), 0) / parents.length
          : (pos.get(id) ?? 0);
        return { id, bary, idx };
      });
      scored.sort((a, b) => a.bary - b.bary || a.idx - b.idx);
      layers[L] = scored.map((s) => s.id);
      reindex(layers[L]);
    }
    for (let L = maxLayer - 1; L >= 0; L--) {
      const scored = layers[L].map((id, idx) => {
        const children = (outgoing.get(id) ?? []).filter(
          (l) => !backLinks.has(l) && (layer.get(l.target) ?? 0) > L,
        );
        const bary = children.length
          ? children.reduce((s, l) => s + (pos.get(l.target) ?? 0), 0) / children.length
          : (pos.get(id) ?? 0);
        return { id, bary, idx };
      });
      scored.sort((a, b) => a.bary - b.bary || a.idx - b.idx);
      layers[L] = scored.map((s) => s.id);
      reindex(layers[L]);
    }
  }

  const rows = layers.filter((ids) => ids.length > 0);

  // Box widths + fitted text (CJK-aware measurement of label AND meta line).
  const byId = new Map(modules.map((m) => [m.id, m]));
  const sizes = new Map<string, SizeInfo>();
  for (const m of modules) {
    const filesText = tCount(m.fileCount, "{n} file", "{n} files");
    const symText = tCount(m.symbolCount, "{n} sym", "{n} sym");
    const depsText = tCount(m.dependents, "{n} dep", "{n} deps");
    const meta = `${filesText} · ${symText} · ${depsText}`;
    const label = m.label || m.path || m.id;
    const w = mapBoxWidth(label, meta);
    sizes.set(m.id, {
      w,
      label,
      meta,
      labelText: fitMapText(label, mapLabelMaxW(w), "label"),
      metaText: fitMapText(meta, mapMetaMaxW(w), "meta"),
    });
  }

  const base = buildStructuredLayout(byId, links, rows, layer, sizes);
  const baseResult = { ...base, layerCount: rows.length };

  const positions = options?.positions;
  if (!positions) {
    return {
      boxes: base.boxes,
      edges: base.edges,
      width: base.width,
      height: base.height,
      layerCount: rows.length,
      linkCount: base.edges.length,
    };
  }
  const boxIds = new Set(base.boxes.map((b) => b.module.id));
  const validPositions: Record<string, MapPosition> = {};
  for (const [id, p] of Object.entries(positions)) {
    if (!boxIds.has(id) || !p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    validPositions[id] = { x: p.x, y: p.y };
  }
  if (Object.keys(validPositions).length === 0) {
    return {
      boxes: base.boxes,
      edges: base.edges,
      width: base.width,
      height: base.height,
      layerCount: rows.length,
      linkCount: base.edges.length,
    };
  }
  return buildPositionedLayout(baseResult, links, layer, validPositions);
}

/* -------------------------------------------------------------------------- */
/* Edge tooltip                                                                */
/* -------------------------------------------------------------------------- */

export function mapEdgeTitle(e: MapEdge): string {
  const l = e.link;
  const kinds = Object.entries(l.kinds ?? {})
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${edgeLabel(k)} ${v}`)
    .join(", ");
  const pairs = l.pairs ?? [];
  const lines = pairs.slice(0, 8).map((p) => `${p.from} → ${p.to} (${edgeLabel(p.kind)})`);
  const more = pairs.length > 8 ? `\n${t("+{n} more", { n: pairs.length - 8 })}` : "";
  const linkText = tCount(l.count, "{n} link", "{n} links");
  const declaredText = t("({n} declared)", { n: l.declared });
  return [
    `${e.from.module.path} → ${e.to.module.path}`,
    `${linkText}${kinds ? ` · ${kinds}` : ""} ${declaredText}`,
    ...(lines.length ? [lines.join("\n") + more] : []),
  ].join("\n");
}
