// Deterministic layered layout for the module map.
// Links are treated as "source depends on target": modules with no incoming links are entries at
// the top; dependencies flow downward. Cycles are broken greedily with DFS back-edge detection
// (back edges are still drawn, as curved side arcs). Layer ordering uses a barycenter heuristic.

import type { MapPayload, ModuleLink, ModuleNode } from "../types/wire";
import { clamp } from "./format";
import { edgeColor, edgeLabel } from "./kindMeta";
import { normalizeFolderPath } from "./tree";
import { t, tCount } from "../i18n";

/** Approximate rendered width in Latin-character units (CJK glyphs count ~2x). */
function visualUnits(text: string): number {
  let units = 0;
  for (const ch of text) units += ch.charCodeAt(0) > 0x2e7f ? 2 : 1;
  return units;
}

export const MAP_BOX_H = 56;
const H_GAP = 46;
const V_GAP = 88;
const PAD = 56;
const ROW_GAP = 14;

export interface MapBox {
  module: ModuleNode;
  x: number;
  y: number;
  w: number;
  h: number;
  layer: number;
  label: string;
  meta: string;
}

export interface MapEdge {
  key: string;
  link: ModuleLink;
  from: MapBox;
  to: MapBox;
  path: string;
  width: number;
  color: string;
  back: boolean;
  labelX: number;
  labelY: number;
}

export interface MapLayout {
  boxes: MapBox[];
  edges: MapEdge[];
  width: number;
  height: number;
  layerCount: number;
  linkCount: number;
}

export function layoutMap(map: MapPayload | null | undefined): MapLayout {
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
  const resolve = (key: string): string | null => alias.get(key) ?? alias.get(normalizeFolderPath(key)) ?? null;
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

  // Box sizes.
  const byId = new Map(modules.map((m) => [m.id, m]));
  const sizes = new Map<string, { w: number; meta: string }>();
  for (const m of modules) {
    const filesText = tCount(m.fileCount, "{n} file", "{n} files");
    const symText = tCount(m.symbolCount, "{n} sym", "{n} sym");
    const depsText = tCount(m.dependents, "{n} dep", "{n} deps");
    const meta = `${filesText} · ${symText} · ${depsText}`;
    const labelText = m.label || m.path || m.id;
    const w = clamp(
      Math.round(
        Math.max(
          visualUnits(labelText) * 7.7 + 46,
          visualUnits(meta) * 5.6 + 34,
        ),
      ),
      172,
      352,
    );
    sizes.set(m.id, { w, meta });
  }

  const layerWidths = layers.map(
    (ids) =>
      ids.reduce((s, id) => s + (sizes.get(id)?.w ?? 160), 0) + Math.max(0, ids.length - 1) * H_GAP,
  );
  const layerHeights = layers.map(
    (ids) => Math.max(1, ids.length) * MAP_BOX_H + Math.max(0, ids.length - 1) * ROW_GAP,
  );
  const contentW = Math.max(...layerWidths);
  const layerYs: number[] = [];
  let yCursor = PAD;
  for (const h of layerHeights) {
    layerYs.push(yCursor);
    yCursor += h + V_GAP;
  }
  const contentH = yCursor - V_GAP + PAD;

  const boxes: MapBox[] = [];
  layers.forEach((ids, L) => {
    let x = PAD + (contentW - layerWidths[L]) / 2;
    ids.forEach((id, i) => {
      const m = byId.get(id);
      const sz = sizes.get(id);
      if (!m || !sz) return;
      boxes.push({
        module: m,
        x,
        y: layerYs[L] + i * (MAP_BOX_H + ROW_GAP),
        w: sz.w,
        h: MAP_BOX_H,
        layer: L,
        label: m.label || m.path || m.id,
        meta: sz.meta,
      });
      x += sz.w + H_GAP;
    });
  });

  const boxById = new Map(boxes.map((b) => [b.module.id, b]));
  const edges: MapEdge[] = [];
  for (const l of links) {
    const from = boxById.get(l.source);
    const to = boxById.get(l.target);
    if (!from || !to) continue;
    const sx = from.x + from.w / 2;
    const sy = from.y + from.h;
    const tx = to.x + to.w / 2;
    const ty = to.y;
    const count = Math.max(1, l.count ?? 1);
    const width = clamp(1.1 + Math.log2(count + 1) * 0.75, 1.1, 4.6);
    const kindEntries = Object.entries(l.kinds ?? {}).sort((a, b) => b[1] - a[1]);
    const color = edgeColor(kindEntries[0]?.[0]);
    const back = to.layer <= from.layer;
    let path: string;
    let labelX: number;
    let labelY: number;
    if (!back) {
      const dy = Math.max(26, ty - sy);
      path = `M ${sx} ${sy} C ${sx} ${sy + dy * 0.52}, ${tx} ${ty - dy * 0.52}, ${tx} ${ty - 3}`;
      labelX = (sx + tx) / 2;
      labelY = (sy + ty) / 2 - 2;
    } else {
      const bulge = Math.max(64, Math.min(180, Math.abs(ty - sy) * 0.32 + Math.abs(tx - sx) * 0.12));
      const rightEdge = Math.max(from.x + from.w, to.x + to.w);
      const goRight = rightEdge + bulge + 24 <= contentW + PAD * 2;
      const cx = goRight ? rightEdge + bulge : Math.min(from.x, to.x) - bulge;
      path = `M ${sx} ${sy} C ${cx} ${sy + 12}, ${cx} ${ty - 12}, ${tx} ${ty - 2}`;
      labelX = cx;
      labelY = (sy + ty) / 2;
    }
    edges.push({
      key: `${l.source}->${l.target}`,
      link: l,
      from,
      to,
      path,
      width,
      color,
      back,
      labelX,
      labelY,
    });
  }
  edges.sort((a, b) => Number(a.back) - Number(b.back) || a.width - b.width || a.key.localeCompare(b.key));

  return {
    boxes,
    edges,
    width: contentW + PAD * 2,
    height: contentH,
    layerCount: layers.length,
    linkCount: edges.length,
  };
}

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
