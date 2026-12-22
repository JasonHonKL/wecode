import { describe, expect, it } from "vitest";
import type {
  CallFlowPayload,
  EdgeInfo,
  EdgeKind,
  ImpactNode,
  NodeRef,
  SymbolChange,
  SymbolChangeKind,
} from "../../types/wire";
import {
  FLOW_CARD_H,
  FLOW_CARD_W,
  layoutCallFlow,
  type FlowLayoutResult,
} from "../../components/flow/flowLayout";
import {
  REVIEW_ALL_CARD_H,
  REVIEW_ALL_CARD_W,
  REVIEW_FOCUS_H,
  REVIEW_FOCUS_W,
  REVIEW_NEIGHBOR_H,
  REVIEW_NEIGHBOR_W,
  layoutAllChanges,
  layoutFocusGraph,
  type ReviewGraphLayout,
} from "../reviewLayout";

interface Pt {
  x: number;
  y: number;
}
interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const EPS = 0.05;

/** True when the straight segment p→q enters the open interior of rect r. */
function segmentHitsRect(p: Pt, q: Pt, r: Rect): boolean {
  // Liang–Barshek style slab clipping against the shrunken rectangle.
  const x1 = r.x + EPS;
  const x2 = r.x + r.w - EPS;
  const y1 = r.y + EPS;
  const y2 = r.y + r.h - EPS;
  const dx = q.x - p.x;
  const dy = q.y - p.y;
  let t0 = 0;
  let t1 = 1;
  const clip = (denom: number, num: number): boolean => {
    if (Math.abs(denom) < 1e-9) return num <= 0;
    const t = num / denom;
    if (denom > 0) {
      if (t < t0) return false;
      if (t < t1) t1 = t;
    } else {
      if (t > t1) return false;
      if (t > t0) t0 = t;
    }
    return true;
  };
  // p + t*(q-p) inside [x1,x2] × [y1,y2]
  // x slab: x1 <= p.x + t*dx <= x2
  if (!clip(dx, x1 - p.x)) return false;
  if (!clip(-dx, p.x - x2)) return false;
  if (!clip(dy, y1 - p.y)) return false;
  if (!clip(-dy, p.y - y2)) return false;
  // Strict interior overlap: exclude pure boundary touches.
  const lo = Math.max(t0, 0);
  const hi = Math.min(t1, 1);
  if (hi - lo < 1e-6) return false;
  const midT = (lo + hi) / 2;
  const mx = p.x + dx * midT;
  const my = p.y + dy * midT;
  return mx > r.x + EPS && mx < r.x + r.w - EPS && my > r.y + EPS && my < r.y + r.h - EPS;
}

function assertPolylineClear(points: Pt[], rects: Array<Rect & { id: string }>, label: string) {
  expect(points.length, `${label} has points`).toBeGreaterThanOrEqual(2);
  for (const p of points) {
    expect(Number.isFinite(p.x) && Number.isFinite(p.y), `${label} finite points`).toBe(true);
  }
  for (let i = 0; i < points.length - 1; i++) {
    for (const r of rects) {
      if (segmentHitsRect(points[i], points[i + 1], r)) {
        throw new Error(
          `${label}: segment (${points[i].x.toFixed(1)},${points[i].y.toFixed(1)})→(${points[i + 1].x.toFixed(1)},${points[i + 1].y.toFixed(1)}) crosses ${r.id} @ (${r.x},${r.y},${r.w}x${r.h})`,
        );
      }
    }
  }
}

/* ------------------------------ Flow fixtures ------------------------------ */

function nodeRef(id: string, filePath = `src/${id}.ts`, name = id): NodeRef {
  return {
    id,
    kind: "function",
    name,
    qualifiedName: name,
    filePath,
    startLine: 1,
    endLine: 10,
    signature: `function ${name}()`,
    isExported: true,
  };
}

function edge(source: string, target: string, kind: EdgeKind = "calls", line = 1): EdgeInfo {
  return { source, target, kind, line, confidence: 1, provenance: "static" };
}

function flowFixture(): CallFlowPayload {
  const root = nodeRef("root");
  const defs: Array<[string, number]> = [
    ["a1", 1],
    ["a2", 1],
    ["a3", 1],
    ["b1", 2],
    ["b2", 2],
    ["c1", 3],
    ["c2", 3],
    ["c3", 3],
  ];
  const nodes: ImpactNode[] = [root, ...defs].map((item) => {
    if (item === root) return { node: root, depth: 0 };
    const [id, depth] = item as [string, number];
    return { node: nodeRef(id), depth };
  });
  const edges: EdgeInfo[] = [
    edge("root", "a1"),
    edge("root", "a2"),
    edge("root", "a3"),
    edge("a1", "b1"),
    edge("a2", "b2"),
    edge("a3", "b2"),
    edge("b1", "c1"),
    edge("b2", "c2"),
    edge("b1", "c3"),
    // Back edges to earlier columns.
    edge("b2", "a2"),
    edge("c2", "root"),
    edge("c1", "b1"),
    // Same-column calls (card stacked above another card in the same column).
    edge("a3", "a1"),
    edge("c3", "c1"),
    // Multi-column forward jump.
    edge("root", "c2"),
    edge("a1", "c3"),
  ];
  return {
    root,
    depth: 3,
    nodes,
    edges,
    truncated: false,
  };
}

function flowRects(layout: FlowLayoutResult): Array<Rect & { id: string }> {
  return layout.nodes.map((n) => ({
    id: n.node.id,
    x: n.x,
    y: n.y,
    w: FLOW_CARD_W,
    h: FLOW_CARD_H,
  }));
}

/** Y of the longest horizontal segment of an orthogonal polyline (its "lane"). */
function laneSegmentY(points: Pt[]): number {
  let bestLen = -1;
  let y = NaN;
  for (let i = 0; i < points.length - 1; i++) {
    if (Math.abs(points[i].y - points[i + 1].y) < 0.01) {
      const len = Math.abs(points[i + 1].x - points[i].x);
      if (len > bestLen) {
        bestLen = len;
        y = points[i].y;
      }
    }
  }
  return y;
}

/* ------------------------------ Review fixtures ---------------------------- */

function sym(
  filePath: string,
  name: string,
  line: number,
  change: SymbolChangeKind = "modified",
): SymbolChange {
  return {
    node: { ...nodeRef(`${filePath}:${name}`, filePath, name), startLine: line, endLine: line + 8 },
    change,
    additions: 4,
    deletions: 2,
    diff: [],
  };
}

function reviewRects(layout: ReviewGraphLayout): Array<Rect & { id: string }> {
  return layout.nodes.map((n) => ({
    id: n.node.id,
    x: n.x,
    y: n.y,
    w: n.w,
    h: n.h,
  }));
}

/* -------------------------------------------------------------------------- */
/* Flow layout tests                                                           */
/* -------------------------------------------------------------------------- */

describe("layoutCallFlow — cards never overlap and edges never cross cards", () => {
  const payload = flowFixture();
  const layout = layoutCallFlow(payload);

  it("places every node as a non-overlapping fixed-size card", () => {
    expect(layout.nodes.length).toBe(payload.nodes.length);
    const rects = flowRects(layout);
    for (let i = 0; i < rects.length; i++) {
      const a = rects[i];
      expect(a.w).toBe(FLOW_CARD_W);
      expect(a.h).toBe(FLOW_CARD_H);
      expect(a.x).toBeGreaterThanOrEqual(0);
      expect(a.y).toBeGreaterThanOrEqual(0);
      expect(a.x + a.w).toBeLessThanOrEqual(layout.width + 0.001);
      expect(a.y + a.h).toBeLessThanOrEqual(layout.height + 0.001);
      for (let j = i + 1; j < rects.length; j++) {
        const b = rects[j];
        const overlap = a.x < b.x + b.w - EPS && b.x < a.x + a.w - EPS && a.y < b.y + b.h - EPS && b.y < a.y + a.h - EPS;
        expect(overlap, `${a.id} overlaps ${b.id}`).toBe(false);
      }
    }
  });

  it("routes forward edges as gap-respecting beziers and all others through the lanes below cards", () => {
    const byKey = new Map(layout.edges.map((e) => [`${e.source}->${e.target}`, e]));
    expect(byKey.get("root->a1")?.routing).toBe("forward");
    expect(byKey.get("a1->b1")?.routing).toBe("forward");
    // Back edge, same-column edge, multi-column jump → lane.
    expect(byKey.get("b2->a2")?.routing).toBe("lane");
    expect(byKey.get("a3->a1")?.routing).toBe("lane");
    expect(byKey.get("root->c2")?.routing).toBe("lane");
    const laneEdges = layout.edges.filter((e) => e.routing === "lane");
    expect(laneEdges.length).toBeGreaterThanOrEqual(6);
    const maxBottom = Math.max(...layout.nodes.map((n) => n.y + FLOW_CARD_H));
    for (const e of laneEdges) {
      // Lane edges travel below every card; their label sits on that lane.
      expect(e.labelY).toBeGreaterThan(maxBottom);
      expect(e.points.some((p) => Math.abs(p.y - e.labelY) < 0.01)).toBe(true);
      // Exit from source's right edge, enter target's left edge (never through the column stack).
      const src = layout.nodes.find((n) => n.node.id === e.source)!;
      const tgt = layout.nodes.find((n) => n.node.id === e.target)!;
      const first = e.points[0];
      const last = e.points[e.points.length - 1];
      expect(first.x).toBeCloseTo(src.x + FLOW_CARD_W, 1);
      expect(first.y).toBeCloseTo(src.y + FLOW_CARD_H / 2, 1);
      expect(last.x).toBeCloseTo(tgt.x, 1);
      expect(last.y).toBeCloseTo(tgt.y + FLOW_CARD_H / 2, 1);
    }
  });

  it("never lets any edge segment intersect any card (lane, back, same-column, jump, forward)", () => {
    const rects = flowRects(layout);
    for (const e of layout.edges) {
      assertPolylineClear(e.points, rects, `${e.routing} edge ${e.id}`);
      for (const p of e.points) {
        expect(p.x, `${e.id} x in canvas`).toBeGreaterThanOrEqual(0);
        expect(p.x, `${e.id} x in canvas`).toBeLessThanOrEqual(layout.width + 0.001);
        expect(p.y, `${e.id} y in canvas`).toBeGreaterThanOrEqual(0);
        expect(p.y, `${e.id} y in canvas`).toBeLessThanOrEqual(layout.height + 0.001);
      }
    }
    // Sanity: the fixture really does have stacked cards in a column where a naive
    // straight drop would have failed.
    const cCols = layout.nodes.filter((n) => n.node.id.startsWith("c"));
    expect(new Set(cCols.map((n) => n.x)).size).toBe(1);
    expect(cCols.length).toBeGreaterThan(1);
  });

  it("is deterministic and keeps labels finite", () => {
    const again = layoutCallFlow(flowFixture());
    expect(JSON.stringify(again)).toBe(JSON.stringify(layout));
    for (const e of layout.edges) {
      expect(Number.isFinite(e.labelX) && Number.isFinite(e.labelY)).toBe(true);
      expect(e.path.startsWith("M ")).toBe(true);
      expect(e.path.includes("NaN")).toBe(false);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Review layout tests                                                         */
/* -------------------------------------------------------------------------- */

describe("layoutFocusGraph — callers → focus → callees without overlaps", () => {
  const focus = sym("src/app.tsx", "mountApp", 10, "modified");
  const callers = Array.from({ length: 6 }, (_, i) => nodeRef(`caller${i}`, `src/callers/c${i}.tsx`));
  const callees = Array.from({ length: 5 }, (_, i) => nodeRef(`callee${i}`, `src/callees/d${i}.tsx`));
  const edges: EdgeInfo[] = [
    ...callers.map((c) => edge(c.id, focus.node.id)),
    ...callees.map((c) => edge(focus.node.id, c.id)),
  ];
  const layout = layoutFocusGraph(focus, [...callers, ...callees], edges);

  it("lays out fixed-size cards with zero overlap and every edge clear of cards", () => {
    expect(layout.mode).toBe("focus");
    expect(layout.nodes.length).toBe(1 + callers.length + callees.length);
    const rects = reviewRects(layout);
    for (let i = 0; i < rects.length; i++) {
      const a = rects[i];
      expect(a.x).toBeGreaterThanOrEqual(0);
      expect(a.y).toBeGreaterThanOrEqual(0);
      expect(a.x + a.w).toBeLessThanOrEqual(layout.width + 0.001);
      expect(a.y + a.h).toBeLessThanOrEqual(layout.height + 0.001);
      for (let j = i + 1; j < rects.length; j++) {
        const b = rects[j];
        const overlap = a.x < b.x + b.w - EPS && b.x < a.x + a.w - EPS && a.y < b.y + b.h - EPS && b.y < a.y + a.h - EPS;
        expect(overlap, `${a.id} overlaps ${b.id}`).toBe(false);
      }
    }
    for (const n of layout.nodes) {
      if (n.role === "focus") {
        expect(n.w).toBe(REVIEW_FOCUS_W);
        expect(n.h).toBe(REVIEW_FOCUS_H);
      } else {
        expect(n.w).toBe(REVIEW_NEIGHBOR_W);
        expect(n.h).toBe(REVIEW_NEIGHBOR_H);
      }
    }
    expect(layout.edges.length).toBe(callers.length + callees.length);
    for (const e of layout.edges) {
      expect(e.routing).toBe("forward");
      assertPolylineClear(e.points, rects, `focus edge ${e.id}`);
    }
  });

  it("handles an isolated focus symbol with the empty note", () => {
    const isolated = layoutFocusGraph(focus, [], []);
    expect(isolated.nodes).toHaveLength(1);
    expect(isolated.edges).toHaveLength(0);
    expect(isolated.emptyNote).toBeTruthy();
    const again = layoutFocusGraph(focus, [...callers, ...callees], edges);
    expect(JSON.stringify(again)).toBe(JSON.stringify(layout));
  });
});

describe("layoutAllChanges — edges stay clear of cards (same-column, backward and jump edges route via lanes)", () => {
  const symbols: SymbolChange[] = [
    sym("src/app.tsx", "mountApp", 10, "modified"),
    sym("src/app.tsx", "selectNode", 30, "added"),
    sym("src/app.tsx", "goBack", 50, "deleted"),
    sym("src/lib/ipc.ts", "invokeSearch", 12, "modified"),
    sym("src/lib/ipc.ts", "callBackend", 44, "modified"),
    sym("src/ui/Inspector.tsx", "renderInspector", 80, "added"),
    sym("src/ui/Inspector.tsx", "AskPanel", 20, "modified"),
  ];
  const id = (file: string, name: string) => `${file}:${name}`;
  const edges: EdgeInfo[] = [
    // Adjacent column forward (col 0 → col 1): bezier in the gap.
    edge(id("src/app.tsx", "mountApp"), id("src/lib/ipc.ts", "invokeSearch")),
    edge(id("src/app.tsx", "selectNode"), id("src/lib/ipc.ts", "callBackend")),
    // Adjacent forward (col 1 → col 2).
    edge(id("src/lib/ipc.ts", "callBackend"), id("src/ui/Inspector.tsx", "renderInspector")),
    // Same column (col 0 → col 0) — would cut through stacked cards without lanes.
    edge(id("src/app.tsx", "mountApp"), id("src/app.tsx", "goBack")),
    edge(id("src/app.tsx", "selectNode"), id("src/app.tsx", "mountApp")),
    // Backward (col 2 → col 0).
    edge(id("src/ui/Inspector.tsx", "renderInspector"), id("src/app.tsx", "mountApp")),
    // Forward jump over a column (col 0 → col 2).
    edge(id("src/app.tsx", "selectNode"), id("src/ui/Inspector.tsx", "AskPanel")),
    // Same column in the last column.
    edge(id("src/ui/Inspector.tsx", "AskPanel"), id("src/ui/Inspector.tsx", "renderInspector")),
    // Unrelated edge (missing endpoint) is ignored.
    edge("missing", id("src/app.tsx", "mountApp")),
  ];
  const layout = layoutAllChanges(symbols, edges);

  it("places cards in file columns with no overlaps and inside bounds", () => {
    expect(layout.mode).toBe("all");
    expect(layout.nodes.length).toBe(symbols.length);
    const rects = reviewRects(layout);
    for (let i = 0; i < rects.length; i++) {
      const a = rects[i];
      expect(a.w).toBe(REVIEW_ALL_CARD_W);
      expect(a.h).toBe(REVIEW_ALL_CARD_H);
      expect(a.x).toBeGreaterThanOrEqual(0);
      expect(a.y).toBeGreaterThanOrEqual(0);
      expect(a.x + a.w).toBeLessThanOrEqual(layout.width + 0.001);
      expect(a.y + a.h).toBeLessThanOrEqual(layout.height + 0.001);
      for (let j = i + 1; j < rects.length; j++) {
        const b = rects[j];
        const overlap = a.x < b.x + b.w - EPS && b.x < a.x + a.w - EPS && a.y < b.y + b.h - EPS && b.y < a.y + a.h - EPS;
        expect(overlap, `${a.id} overlaps ${b.id}`).toBe(false);
      }
    }
    expect(layout.fileHeaders.length).toBe(3);
    // Bounds mirror the canvas size.
    expect(layout.bounds).toEqual({ x: 0, y: 0, w: layout.width, h: layout.height });
  });

  it("routes only adjacent-column forward edges directly; others go through lanes below all cards", () => {
    const byKey = new Map(layout.edges.map((e) => [e.id, e]));
    expect(byKey.get(`${id("src/app.tsx", "mountApp")}->${id("src/lib/ipc.ts", "invokeSearch")}`)?.routing).toBe("forward");
    expect(byKey.get(`${id("src/lib/ipc.ts", "callBackend")}->${id("src/ui/Inspector.tsx", "renderInspector")}`)?.routing).toBe("forward");
    for (const key of [
      `${id("src/app.tsx", "mountApp")}->${id("src/app.tsx", "goBack")}`,
      `${id("src/ui/Inspector.tsx", "renderInspector")}->${id("src/app.tsx", "mountApp")}`,
      `${id("src/app.tsx", "selectNode")}->${id("src/ui/Inspector.tsx", "AskPanel")}`,
      `${id("src/ui/Inspector.tsx", "AskPanel")}->${id("src/ui/Inspector.tsx", "renderInspector")}`,
    ]) {
      expect(byKey.get(key)?.routing, key).toBe("lane");
    }
    const maxBottom = Math.max(...layout.nodes.map((n) => n.y + n.h));
    const laneEdges = layout.edges.filter((e) => e.routing === "lane");
    expect(laneEdges.length).toBe(5);
    for (const e of laneEdges) {
      // The long horizontal lane runs below every card; short side stubs stay in the column gutters.
      const laneY = laneSegmentY(e.points);
      expect(laneY).toBeGreaterThan(maxBottom);
    }
    // Height grew to make room for the lanes below the cards.
    const cardsBottom = maxBottom;
    expect(layout.height).toBeGreaterThan(cardsBottom + 18);
  });

  it("never lets any edge segment intersect any card", () => {
    const rects = reviewRects(layout);
    for (const e of layout.edges) {
      assertPolylineClear(e.points, rects, `${e.routing} edge ${e.id}`);
      expect(e.path.startsWith("M ")).toBe(true);
      expect(e.path.includes("NaN")).toBe(false);
      for (const p of e.points) {
        expect(p.x, `${e.id} x in canvas`).toBeGreaterThanOrEqual(0);
        expect(p.x, `${e.id} x in canvas`).toBeLessThanOrEqual(layout.width + 0.001);
        expect(p.y, `${e.id} y in canvas`).toBeGreaterThanOrEqual(0);
        expect(p.y, `${e.id} y in canvas`).toBeLessThanOrEqual(layout.height + 0.001);
      }
    }
  });

  it("caps columns and cards for very large change sets", () => {
    const huge: SymbolChange[] = [];
    for (let f = 0; f < 9; f++) {
      for (let i = 0; i < 7; i++) {
        huge.push(sym(`src/file${f}.tsx`, `fn${f}_${i}`, 10 + i * 8));
      }
    }
    const layout = layoutAllChanges(huge, []);
    expect(layout.fileHeaders.length).toBeLessThanOrEqual(4);
    expect(layout.nodes.length).toBeLessThanOrEqual(24);
    expect(layout.moreNotes.length).toBe(1);
    expect(layout.moreNotes[0].text).toContain("4");
    expect(layout.moreNotes[0].text).toContain("9");
    expect(layout.width).toBeLessThan(1200);
  });

  it("keeps the hidden-changes note clear of lanes and is deterministic", () => {
    const many: SymbolChange[] = [];
    for (let i = 0; i < 12; i++) many.push(sym("src/a.tsx", `fnA${i}`, 1 + i * 10));
    for (let i = 0; i < 12; i++) many.push(sym("src/b.tsx", `fnB${i}`, 1 + i * 10));
    for (let i = 0; i < 22; i++) many.push(sym("src/c.tsx", `fnC${i}`, 1 + i * 10));
    const manyEdges: EdgeInfo[] = [edge(many[0].node.id, many[0].node.id.replace("fnA0", "fnA5")), edge(many[0].node.id, many[30].node.id.replace("fnC8", "fnC9"))];
    const big = layoutAllChanges(many, manyEdges);
    expect(big.nodes.length).toBeLessThanOrEqual(40);
    expect(big.moreNotes.length).toBe(1);
    const note = big.moreNotes[0];
    const rects = reviewRects(big);
    // Every card stays above the note.
    for (const r of rects) expect(r.y + r.h).toBeLessThanOrEqual(note.y);
    // Lanes sit below the note.
    for (const e of big.edges) {
      if (e.routing === "lane") {
        expect(laneSegmentY(e.points)).toBeGreaterThan(note.y + 20);
      }
    }
    for (const e of big.edges) assertPolylineClear(e.points, rects, `hidden-note edge ${e.id}`);
    expect(JSON.stringify(layoutAllChanges(symbols, edges))).toBe(JSON.stringify(layout));
  });
});
