import { describe, expect, it } from "vitest";
import type { MapPayload, ModuleLink, ModuleNode } from "../../types/wire";
import {
  MAP_BOX_H,
  MAP_LABEL_RIGHT_PAD,
  MAP_LABEL_X,
  MAP_MAX_BOX_W,
  MAP_META_RIGHT_PAD,
  MAP_META_X,
  MAP_MIN_BOX_W,
  MAP_MIN_POS,
  clearMapPositions,
  findFreeMapY,
  fitMapText,
  layoutMap,
  mapBoxWidth,
  mapLabelMaxW,
  mapLayoutSignature,
  mapMetaMaxW,
  mapPositionsStorageKey,
  measureMapText,
  readMapPositions,
  resolveMapPositions,
  setMapTextMeasurer,
  writeMapPositions,
  type MapBox,
  type MapEdge,
  type MapLayout,
  type MapPoint,
  type MapPosition,
} from "../mapLayout";

// Pure-Node unit tests: force the deterministic unit-math text fallback.
setMapTextMeasurer(null);

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

function mod(path: string, overrides: Partial<ModuleNode> = {}): ModuleNode {
  const label = overrides.label ?? (path === "." ? "(root)" : path);
  return {
    id: `mod:${path}`,
    label,
    path,
    fileCount: overrides.fileCount ?? 2,
    symbolCount: overrides.symbolCount ?? 8,
    dependents: overrides.dependents ?? 1,
    files: [],
    ...overrides,
  };
}

function link(source: string, target: string, count = 1, kind = "calls"): ModuleLink {
  return {
    source: `mod:${source}`,
    target: `mod:${target}`,
    count,
    declared: count,
    kinds: { [kind]: count },
    pairs: [],
  };
}

function payload(modules: ModuleNode[], links: ModuleLink[], depth = 3): MapPayload {
  return {
    root: "/Users/demo/acme-web",
    depth,
    modules,
    links,
    totalFiles: modules.reduce((s, m) => s + m.fileCount, 0),
    excludedUncertain: 0,
  };
}

/** A realistic, cluttered module map: many modules, CJK labels, long names, cycles. */
function clutteredMap(): MapPayload {
  const modules: ModuleNode[] = [
    mod(".", { label: "(root)", fileCount: 1, symbolCount: 2, dependents: 0 }),
    mod("src", { label: "src", fileCount: 12, symbolCount: 120, dependents: 1 }),
    mod("src/views", { label: "src/views", fileCount: 10, symbolCount: 191, dependents: 3 }),
    mod("src/components", { label: "src/components/very-long-feature-name-overview", fileCount: 4, symbolCount: 31, dependents: 2 }),
    mod("src/__tests__", { label: "src/__tests__", fileCount: 3, symbolCount: 24, dependents: 0 }),
    mod("src/dev", { label: "src/dev", fileCount: 2, symbolCount: 11, dependents: 0 }),
    mod("src/agents", { label: "src/agents", fileCount: 5, symbolCount: 44, dependents: 1 }),
    mod("src/graph", { label: "src/graph", fileCount: 6, symbolCount: 52, dependents: 2 }),
    mod("src/learn", { label: "src/learn", fileCount: 9, symbolCount: 88, dependents: 1 }),
    mod("src/review", { label: "src/review", fileCount: 7, symbolCount: 61, dependents: 1 }),
    mod("src/settings", { label: "src/settings", fileCount: 2, symbolCount: 15, dependents: 0 }),
    mod("src/lib", { label: "src/lib", fileCount: 11, symbolCount: 130, dependents: 4 }),
    mod("src/flow", { label: "src/flow", fileCount: 4, symbolCount: 28, dependents: 1 }),
    mod("src/hooks", { label: "src/hooks", fileCount: 8, symbolCount: 40, dependents: 2 }),
    mod("src/types", { label: "src/types", fileCount: 1, symbolCount: 18, dependents: 6 }),
    mod("src/features/checkout/billing", { label: "src/features/checkout/billing", fileCount: 3, symbolCount: 22, dependents: 1 }),
    mod("src/支付与账单模块", { label: "支付与账单模块（重构版本）", fileCount: 12, symbolCount: 210, dependents: 2 }),
    mod("文档/架构说明", { label: "文档/架构说明与模块依赖总览（非常长的中文标题用于测试截断）", fileCount: 1, symbolCount: 3, dependents: 0 }),
    mod("src/a", { label: "src/a", fileCount: 1, symbolCount: 1, dependents: 3 }),
    mod("src/b", { label: "src/b", fileCount: 1, symbolCount: 1, dependents: 2 }),
    mod("src/c", { label: "src/c", fileCount: 1, symbolCount: 1, dependents: 2 }),
    mod("src/d", { label: "src/d", fileCount: 1, symbolCount: 1, dependents: 2 }),
    mod("src/e", { label: "src/e", fileCount: 1, symbolCount: 1, dependents: 1 }),
    mod("src/f", { label: "src/f", fileCount: 1, symbolCount: 1, dependents: 1 }),
  ];
  const links: ModuleLink[] = [
    // DAG from the root down through src into the leaf modules.
    link(".", "src", 3, "imports"),
    link("src", "src/views", 2, "imports"),
    link("src", "src/lib", 4, "imports"),
    link("src", "src/learn", 2, "calls"),
    link("src", "src/agents", 2, "calls"),
    link("src", "src/graph", 3, "calls"),
    link("src", "src/review", 2, "imports"),
    link("src", "src/flow", 2, "calls"),
    link("src", "src/hooks", 2, "imports"),
    link("src", "src/types", 2, "imports"),
    link("src", "src/支付与账单模块", 2, "calls"),
    // Wide layer below src/views / components / etc.
    link("src/views", "src/components", 2, "imports"),
    link("src/views", "src/review", 2, "imports"),
    link("src/views", "src/learn", 2, "calls"),
    link("src/views", "src/agents", 1, "calls"),
    link("src/views", "src/graph", 3, "imports"),
    link("src/views", "src/__tests__", 1, "imports"),
    link("src/views", "src/settings", 1, "imports"),
    link("src/components", "src/components", 1, "calls"), // self-loop, dropped
    link("src/components", "src/hooks", 2, "imports"),
    link("src/views", "src/components", 1, "calls"), // duplicate pair (second link)
    link("src/lib", "src/types", 5, "imports"),
    link("src/lib", "src/hooks", 1, "imports"),
    link("src/lib", "src/learn", 2, "calls"),
    link("src/lib", "src/支付与账单模块", 1, "calls"),
    link("src/hooks", "src/types", 2, "imports"),
    link("src/graph", "src/types", 2, "imports"),
    link("src/graph", "src/lib", 1, "calls"), // cycle back up
    link("src/learn", "src/lib", 2, "calls"), // cycle back up
    link("src/review", "src/graph", 1, "calls"),
    link("src/review", "src/components", 1, "imports"), // same-layer / skip edge
    link("src/flow", "src/graph", 2, "calls"),
    link("src/agents", "src/lib", 1, "calls"), // back edge to an upper layer
    link("src/支付与账单模块", "src/lib", 1, "calls"), // CJK source back edge
    link("src/支付与账单模块", "src/features/checkout/billing", 2, "calls"), // multi-layer jump
    link("src/dev", "src/lib", 1, "imports"),
    link("src/__tests__", "src/views", 1, "imports"), // cycle
    link("src/a", "src/b", 1, "calls"),
    link("src/b", "src/c", 1, "calls"),
    link("src/c", "src/a", 1, "calls"), // 3-cycle
    link("src/a", "src/d", 1, "calls"),
    link("src/d", "src/c", 1, "calls"),
    link("src/e", "src/f", 1, "calls"),
    link("src/f", "src/e", 1, "calls"), // 2-cycle
    link("src/e", "src/a", 1, "calls"), // cross-component edge
    link("文档/架构说明", "src/types", 1, "references"),
    link("src/types", "文档/架构说明", 1, "references"), // cycle with CJK
  ];
  return payload(modules, links, 3);
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function rectsIntersect(a: Rect, b: Rect, eps = 0.01): boolean {
  return (
    a.x < b.x + b.w - eps &&
    b.x < a.x + a.w - eps &&
    a.y < b.y + b.h - eps &&
    b.y < a.y + a.h - eps
  );
}

/** Strict interior intersection between an orthogonal segment and a rectangle. */
function segmentHitsRectInterior(p: MapPoint, q: MapPoint, r: Rect): boolean {
  const eps = 0.01;
  if (Math.abs(p.y - q.y) < eps) {
    const x1 = Math.min(p.x, q.x);
    const x2 = Math.max(p.x, q.x);
    return (
      p.y > r.y + eps &&
      p.y < r.y + r.h - eps &&
      x1 < r.x + r.w - eps &&
      x2 > r.x + eps
    );
  }
  if (Math.abs(p.x - q.x) < eps) {
    const y1 = Math.min(p.y, q.y);
    const y2 = Math.max(p.y, q.y);
    return (
      p.x > r.x + eps &&
      p.x < r.x + r.w - eps &&
      y1 < r.y + r.h - eps &&
      y2 > r.y + eps
    );
  }
  throw new Error(`non-orthogonal segment (${p.x},${p.y}) → (${q.x},${q.y})`);
}

function assertNoBoxOverlap(layout: MapLayout) {
  for (let i = 0; i < layout.boxes.length; i++) {
    for (let j = i + 1; j < layout.boxes.length; j++) {
      const a = layout.boxes[i];
      const b = layout.boxes[j];
      expect(
        rectsIntersect(a, b),
        `boxes overlap: ${a.module.path} @ (${a.x},${a.y},${a.w}x${a.h}) vs ${b.module.path} @ (${b.x},${b.y},${b.w}x${b.h})`,
      ).toBe(false);
    }
  }
}

function assertEdgesClearOfBoxes(layout: MapLayout, context = "") {
  const boxById = new Map(layout.boxes.map((b) => [b.module.id, b]));
  for (const e of layout.edges) {
    const label = `${context} edge ${e.key}`;
    expect(e.points.length, `${label} has points`).toBeGreaterThanOrEqual(2);
    expect(e.path.startsWith("M "), `${label} path starts with M`).toBe(true);
    expect(e.path.includes("NaN"), `${label} path has no NaN`).toBe(false);
    expect(Number.isFinite(e.labelX) && Number.isFinite(e.labelY), `${label} label`).toBe(true);
    const from = boxById.get(e.from.module.id) as MapBox;
    const to = boxById.get(e.to.module.id) as MapBox;
    // Start at the bottom edge of the source box, end at the top edge of the target box.
    const first = e.points[0];
    const last = e.points[e.points.length - 1];
    expect(Math.abs(first.y - (from.y + from.h)), `${label} starts at source bottom`).toBeLessThan(0.01);
    expect(last.y, `${label} ends at target top`).toBeCloseTo(to.y, 1);
    expect(first.x, `${label} start x inside source`).toBeGreaterThanOrEqual(from.x - 0.01);
    expect(first.x, `${label} start x inside source`).toBeLessThanOrEqual(from.x + from.w + 0.01);
    expect(last.x, `${label} end x inside target`).toBeGreaterThanOrEqual(to.x - 0.01);
    expect(last.x, `${label} end x inside target`).toBeLessThanOrEqual(to.x + to.w + 0.01);
    for (const pt of e.points) {
      expect(pt.x, `${label} point x inside canvas`).toBeGreaterThanOrEqual(0);
      expect(pt.x, `${label} point x inside canvas`).toBeLessThanOrEqual(layout.width + 0.001);
      expect(pt.y, `${label} point y inside canvas`).toBeGreaterThanOrEqual(0);
      expect(pt.y, `${label} point y inside canvas`).toBeLessThanOrEqual(layout.height + 0.001);
    }
    for (let i = 0; i < e.points.length - 1; i++) {
      const p = e.points[i];
      const q = e.points[i + 1];
      for (const b of layout.boxes) {
        if (segmentHitsRectInterior(p, q, b)) {
          throw new Error(
            `${label}: segment (${p.x},${p.y})→(${q.x},${q.y}) crosses box ${b.module.path} @ (${b.x},${b.y},${b.w}x${b.h})`,
          );
        }
      }
    }
  }
}

function assertTextFits(layout: MapLayout) {
  for (const b of layout.boxes) {
    expect(b.h).toBe(MAP_BOX_H);
    expect(b.w).toBeGreaterThanOrEqual(MAP_MIN_BOX_W);
    expect(b.w).toBeLessThanOrEqual(MAP_MAX_BOX_W);
    // Fitted text must fit within the available width (label/meta geometry inside the box).
    expect(measureMapText(b.labelText, "label")).toBeLessThanOrEqual(mapLabelMaxW(b.w) + 0.001);
    expect(measureMapText(b.metaText, "meta")).toBeLessThanOrEqual(mapMetaMaxW(b.w) + 0.001);
    expect(measureMapText(b.labelText, "label") + MAP_LABEL_X + MAP_LABEL_RIGHT_PAD).toBeLessThanOrEqual(b.w + 0.001);
    expect(measureMapText(b.metaText, "meta") + MAP_META_X + MAP_META_RIGHT_PAD).toBeLessThanOrEqual(b.w + 0.001);
    if (b.labelText !== b.label) expect(b.labelText.endsWith("…")).toBe(true);
    if (b.metaText !== b.meta) expect(b.metaText.endsWith("…")).toBe(true);
    expect(b.labelText.length).toBeGreaterThan(0);
    expect(b.metaText.length).toBeGreaterThan(0);
  }
}

/* -------------------------------------------------------------------------- */
/* Tests                                                                       */
/* -------------------------------------------------------------------------- */

describe("map text measurement & fitting", () => {
  it("sizes box width from both label and meta, with CJK counted as wide glyphs", () => {
    const shortLabelW = mapBoxWidth("src", "1 file · 2 sym · 0 deps");
    const cjkMetaW = mapBoxWidth("src", "10 个文件 · 191 符号 · 12 依赖");
    expect(cjkMetaW).toBeGreaterThan(shortLabelW);
    expect(cjkMetaW).toBeGreaterThanOrEqual(MAP_MIN_BOX_W);
    // Width always covers the measured text plus horizontal padding.
    for (const [label, meta] of [
      ["src/views", "10 files · 191 sym · 3 deps"],
      ["支付与账单模块（重构版本）", "12 个文件 · 210 符号 · 2 依赖"],
      ["x".repeat(120), "1 file · 1 sym · 0 deps"],
    ] as const) {
      const w = mapBoxWidth(label, meta);
      expect(w).toBeGreaterThanOrEqual(MAP_MIN_BOX_W);
      expect(w).toBeLessThanOrEqual(MAP_MAX_BOX_W);
      expect(Math.min(measureMapText(label, "label") + MAP_LABEL_X + MAP_LABEL_RIGHT_PAD, w + 0.001)).toBeLessThanOrEqual(w + 0.001);
      expect(Math.min(measureMapText(meta, "meta") + MAP_META_X + MAP_META_RIGHT_PAD, w + 0.001)).toBeLessThanOrEqual(w + 0.001);
    }
  });

  it("ellipsizes long CJK and Latin text by measured width", () => {
    const cjk = "非常长的中文模块名称用于测试省略号截断是否正确工作";
    const fitted = fitMapText(cjk, 180, "label");
    expect(fitted.endsWith("…")).toBe(true);
    expect(fitted.length).toBeLessThan(cjk.length);
    expect(measureMapText(fitted, "label")).toBeLessThanOrEqual(180);
    expect(measureMapText(fitted, "label")).toBeGreaterThan(120);

    const latin = "src/features/checkout/billing/invoice/veryLongFileName.tsx";
    const fittedLatin = fitMapText(latin, 200, "label");
    expect(fittedLatin.endsWith("…")).toBe(true);
    expect(measureMapText(fittedLatin, "label")).toBeLessThanOrEqual(200);

    // Text that already fits is left untouched.
    expect(fitMapText("src/lib", 200, "label")).toBe("src/lib");
  });
});

describe("layoutMap — structured band/gutter layout", () => {
  const map = clutteredMap();
  const layout = layoutMap(map);

  it("produces boxes for every module with no overlaps and inside canvas bounds", () => {
    expect(layout.boxes.length).toBe(map.modules.length);
    assertNoBoxOverlap(layout);
    for (const b of layout.boxes) {
      expect(b.x).toBeGreaterThanOrEqual(0);
      expect(b.y).toBeGreaterThanOrEqual(0);
      expect(b.x + b.w).toBeLessThanOrEqual(layout.width + 0.001);
      expect(b.y + b.h).toBeLessThanOrEqual(layout.height + 0.001);
    }
    expect(layout.layerCount).toBeGreaterThanOrEqual(3);
  });

  it("fits label and meta text inside every box (CJK, long names, meta-heavy counters)", () => {
    assertTextFits(layout);
    const cjk = layout.boxes.find((b) => b.module.path === "src/支付与账单模块");
    expect(cjk).toBeTruthy();
    expect(cjk!.label).toBe("支付与账单模块（重构版本）");
    expect(cjk!.w).toBeGreaterThan(MAP_MIN_BOX_W);
    const longBox = layout.boxes.find((b) => b.module.path === "文档/架构说明");
    expect(longBox).toBeTruthy();
    expect(longBox!.w).toBe(MAP_MAX_BOX_W);
    expect(longBox!.labelText.endsWith("…")).toBe(true);
    expect(longBox!.labelText).not.toBe(longBox!.label);
  });

  it("routes every edge orthogonally without crossing any box (incl. cycles, back and multi-layer edges)", () => {
    assertEdgesClearOfBoxes(layout);
    const seenRouting = new Set(layout.edges.map((e) => e.routing));
    expect(seenRouting.has("band")).toBe(true);
    expect(seenRouting.has("gutter")).toBe(true);
    expect(layout.edges.some((e) => e.back)).toBe(true);
    // Every non-self link is represented.
    const expected = map.links.filter((l) => l.source !== l.target).length;
    expect(layout.edges.length).toBe(expected);
    expect(layout.linkCount).toBe(expected);
  });

  it("is deterministic", () => {
    const again = layoutMap(clutteredMap());
    expect(JSON.stringify(again)).toBe(JSON.stringify(layout));
  });

  it("handles small/degenerate maps without overlaps", () => {
    const single = layoutMap(payload([mod("src", { label: "src" })], []));
    expect(single.boxes).toHaveLength(1);
    expect(single.edges).toHaveLength(0);
    assertNoBoxOverlap(single);
    assertTextFits(single);

    // Tiny cyclic component: back edges must route around the outside cleanly.
    const cycle = payload(
      [mod("a"), mod("b"), mod("c")],
      [link("a", "b"), link("b", "c"), link("c", "a"), link("b", "a")],
    );
    const cycleLayout = layoutMap(cycle);
    assertNoBoxOverlap(cycleLayout);
    assertTextFits(cycleLayout);
    assertEdgesClearOfBoxes(cycleLayout, "cycle");
    expect(cycleLayout.edges.filter((e) => e.back).length).toBe(2);
    expect(cycleLayout.edges.some((e) => e.routing === "gutter")).toBe(true);
  });

  it("builds layout for the mock-style module map", () => {
    const mock = payload(
      [
        mod(".", { label: "(root)" }),
        mod("src", { label: "src" }),
        mod("src/core", { label: "src/core" }),
        mod("src/lib", { label: "src/lib" }),
        mod("tests", { label: "tests" }),
      ],
      [link(".", "src"), link(".", "tests"), link("src", "src/core"), link("src", "src/lib"), link("src/lib", "src/core"), link("tests", "src")],
    );
    const lay = layoutMap(mock);
    assertNoBoxOverlap(lay);
    assertEdgesClearOfBoxes(lay, "mock");
    assertTextFits(lay);
  });
});

describe("custom positions (dragged nodes)", () => {
  const map = clutteredMap();
  const base = layoutMap(map);
  const signature = mapLayoutSignature(map);

  it("keeps moved nodes where dropped and re-routes every edge around boxes", () => {
    const moved = base.boxes.find((b) => b.module.path === "src/views")!;
    const target: MapPosition = { x: 40, y: base.height - 40 };
    const custom = layoutMap(map, { positions: { [moved.module.id]: target } });
    const placed = custom.boxes.find((b) => b.module.id === moved.module.id)!;
    expect(placed.x).toBeCloseTo(target.x, 1);
    expect(placed.y).toBeCloseTo(target.y, 1);
    // Other boxes stay at their computed spots.
    for (const b of base.boxes) {
      if (b.module.id === moved.module.id) continue;
      const other = custom.boxes.find((x) => x.module.id === b.module.id)!;
      expect(other.x).toBeCloseTo(b.x, 1);
      expect(other.y).toBeCloseTo(b.y, 1);
    }
    assertNoBoxOverlap(custom);
    assertTextFits(custom);
    assertEdgesClearOfBoxes(custom, "custom");
    expect(custom.edges.every((e) => e.routing === "obstacle")).toBe(true);
    for (const b of custom.boxes) {
      expect(b.x + b.w).toBeLessThanOrEqual(custom.width + 0.001);
      expect(b.y + b.h).toBeLessThanOrEqual(custom.height + 0.001);
    }
    // Deterministic.
    expect(JSON.stringify(layoutMap(map, { positions: { [moved.module.id]: target } }))).toBe(
      JSON.stringify(custom),
    );
  });

  it("re-routes edges attached to a moved node through free space (several positions)", () => {
    for (const pos of [
      { x: 12, y: 8 },
      { x: 700, y: 10 },
      { x: 300, y: 460 },
      { x: 900, y: 260 },
    ]) {
      // Saved/dropped positions always pass through resolveMapPositions first.
      const resolved = resolveMapPositions(base.boxes, { "mod:src/graph": pos });
      const custom = layoutMap(map, { positions: resolved });
      const movedBox = custom.boxes.find((b) => b.module.id === "mod:src/graph")!;
      expect(movedBox.x).toBeCloseTo(Math.max(MAP_MIN_POS, pos.x), 1); // y may be nudged, x is kept (clamped to canvas floor)
      assertNoBoxOverlap(custom);
      assertEdgesClearOfBoxes(custom, `moved graph @ ${pos.x},${pos.y}`);
      // At least the incident edges still exist and route as obstacle paths.
      const incident = custom.edges.filter((e) => e.from.module.id === "mod:src/graph" || e.to.module.id === "mod:src/graph");
      expect(incident.length).toBeGreaterThan(0);
      expect(incident.every((e) => e.routing === "obstacle")).toBe(true);
    }
  });

  it("ignores unknown / invalid positions and returns the base layout", () => {
    expect(layoutMap(map, { positions: {} })).toEqual(base);
    expect(layoutMap(map, { positions: { "mod:missing": { x: 1, y: 2 } } })).toEqual(base);
    expect(JSON.stringify(layoutMap(map, { positions: { "mod:src": { x: NaN, y: 5 } } }))).toBe(
      JSON.stringify(base),
    );
  });

  it("findFreeMapY nudges a dropped box along y to the nearest free slot (x kept)", () => {
    const others: Rect[] = [{ x: 100, y: 100, w: 200, h: 48 }];
    // Dropped straight on top of the obstacle → nearest free slot keeps x and clears the gap.
    const dropped = { x: 120, y: 110, w: 180, h: 48 };
    const y = findFreeMapY(dropped, others, 14);
    expect(y).not.toBe(dropped.y);
    const check = { ...dropped, y };
    const o = others[0];
    const gap = 14;
    const collides = check.x < o.x + o.w + gap && o.x < check.x + check.w + gap && check.y < o.y + o.h + gap && o.y < check.y + check.h + gap;
    expect(collides).toBe(false);
    // It is the nearest slot: one 8px step closer to the original position collides again.
    const nearer = y < dropped.y ? { ...dropped, y: y + 8 } : { ...dropped, y: y - 8 };
    const nearerCollides = nearer.x < o.x + o.w + gap && o.x < nearer.x + nearer.w + gap && nearer.y < o.y + o.h + gap && o.y < nearer.y + nearer.h + gap;
    expect(nearerCollides).toBe(true);
    // Dropping in a free spot changes nothing.
    expect(findFreeMapY({ x: 600, y: 100, w: 180, h: 48 }, others, 14)).toBe(100);
  });

  it("resolveMapPositions removes overlaps from saved positions", () => {
    const a = base.boxes[2];
    const b = base.boxes[3];
    // Save both boxes at the same spot (corrupt / stale storage).
    const raw: Record<string, MapPosition> = {
      [a.module.id]: { x: 200, y: 200 },
      [b.module.id]: { x: 200, y: 200 },
    };
    const resolved = resolveMapPositions(base.boxes, raw);
    expect(Object.keys(resolved).sort()).toEqual([a.module.id, b.module.id].sort());
    const layout = layoutMap(map, { positions: resolved });
    assertNoBoxOverlap(layout);
    assertEdgesClearOfBoxes(layout, "resolved");
    // Positions are deterministic.
    expect(resolveMapPositions(base.boxes, raw)).toEqual(resolved);
  });

  it("derives a stable, map-specific storage signature", () => {
    expect(signature).toBe(mapLayoutSignature(clutteredMap()));
    expect(signature).toMatch(/^v2-d3-[0-9a-f]{8}$/);
    // Different depth → different signature.
    expect(mapLayoutSignature(payload(map.modules, map.links, 2))).not.toBe(signature);
    // Different module set → different signature.
    expect(mapLayoutSignature(payload(map.modules.slice(0, 3), map.links, 3))).not.toBe(signature);
    // Different project root with identical module ids → different signature.
    expect(
      mapLayoutSignature({ ...clutteredMap(), root: "/Users/other/project" }),
    ).not.toBe(signature);
    expect(mapPositionsStorageKey(signature)).toBe(`wecode.map.pos.${signature}`);
    // Empty map still yields a valid signature.
    expect(mapLayoutSignature(null)).toMatch(/^v2-d0-[0-9a-f]{8}$/);
  });

  it("persists positions per signature via localStorage when available", () => {
    const store = new Map<string, string>();
    const fakeWindow = {
      localStorage: {
        getItem: (k: string) => (store.has(k) ? (store.get(k) as string) : null),
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
    };
    const g = globalThis as unknown as { window?: unknown };
    const prev = g.window;
    g.window = fakeWindow;
    try {
      const pos = { "mod:src": { x: 123.4, y: 56.7 } };
      writeMapPositions(signature, pos);
      expect(store.has(mapPositionsStorageKey(signature))).toBe(true);
      expect(readMapPositions(signature)).toEqual(pos);
      expect(readMapPositions("other-signature")).toEqual({});
      clearMapPositions(signature);
      expect(store.size).toBe(0);
      expect(readMapPositions(signature)).toEqual({});
      // Malformed stored payloads are ignored gracefully.
      store.set(mapPositionsStorageKey(signature), "{not json");
      expect(readMapPositions(signature)).toEqual({});
    } finally {
      g.window = prev;
    }
  });
});

/** Edges typed helper kept so unused-import checks stay happy if fields evolve. */
export type { MapEdge };
