import { memo, useCallback, useEffect, useMemo, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useNodesInitialized,
  useReactFlow,
  type Edge as FlowEdge,
  type Node as FlowNode,
  type NodeMouseHandler,
  type NodeProps,
} from "@xyflow/react";
import {
  AlertTriangle,
  ArrowLeft,
  Code2,
  Crosshair,
  LayoutGrid,
  LoaderCircle,
  Maximize2,
  Radar,
  ShieldAlert,
} from "lucide-react";
import { layoutMap } from "../../lib/mapLayout";
import { fetchNodeDetail, resolveFileNodeId } from "../../lib/nodes";
import { basename, shortenPath } from "../../lib/format";
import { edgeColor, edgeLabel } from "../../lib/kindMeta";
import {
  computePathConflicts,
  sectorForFilePath,
  selectReviewSection,
  selectWatchedAgent,
  setEnlargedSector,
  useAgentWorkspace,
  type ReviewRiskLevel,
  type SymbolOpType,
  type SymbolOperation,
} from "../../lib/agentWorkspace";
import type { EdgeKind, MapPayload, ModuleNode, NodeDetail, NodeRef } from "../../types/wire";
import { KindGlyph } from "../KindGlyph";

/* ==========================================================================
   Shared Helpers & Tactical Badges
   ========================================================================== */

function OpTag({ op }: { op: SymbolOpType }) {
  if (op === "add") {
    return <span className="tac-op-tag is-add">+ ADD</span>;
  }
  if (op === "delete") {
    return <span className="tac-op-tag is-del">− DEL</span>;
  }
  return <span className="tac-op-tag is-mod">~ MOD</span>;
}

function FitOnKey({ layoutKey }: { layoutKey: string }) {
  const { fitView } = useReactFlow();
  const initialized = useNodesInitialized();
  useEffect(() => {
    if (!initialized) return;
    const t = window.setTimeout(() => {
      void fitView({ padding: 0.14, duration: 260, maxZoom: 1.05 });
    }, 45);
    return () => window.clearTimeout(t);
  }, [layoutKey, initialized, fitView]);
  return null;
}

/* ==========================================================================
   LEVEL 1: Full-Theatre Sector Node (Whole-Repo Military Command Map)
   ========================================================================== */

interface SectorUnitBadge {
  id: string;
  callsign: string;
  name: string;
  color: string;
}

interface SectorOpRow {
  filePath: string;
  op: SymbolOpType;
  kind: SymbolOperation["kind"];
  fnName: string;
  summary: string;
  unitCallsigns: string[];
  unitColor: string;
  contested: boolean;
}

interface TheatreSectorData extends Record<string, unknown> {
  sectorIndex: string;
  module: ModuleNode;
  units: SectorUnitBadge[];
  ops: SectorOpRow[];
  contested: boolean;
  dimmed: boolean;
  spotlighted: boolean;
  risk: ReviewRiskLevel | null;
}

type TheatreSectorFlowNode = FlowNode<TheatreSectorData, "theatreSector">;

const SECTOR_W = 310;

function computeSectorHeight(opCount: number, hasUnits: boolean): number {
  if (!hasUnits || opCount === 0) return 96;
  const shown = Math.min(opCount, 5);
  const extraRow = opCount > 5 ? 20 : 0;
  return 104 + shown * 24 + extraRow;
}

const TheatreSectorCard = memo(function TheatreSectorCard({
  data,
}: NodeProps<TheatreSectorFlowNode>) {
  const { sectorIndex, module, units, ops, contested, dimmed, spotlighted, risk } = data;
  const active = units.length > 0;
  const primaryColor = contested
    ? "#cfa76c"
    : units[0]?.color ?? (risk === "high" ? "#d98888" : "#4b483c");

  const addCount = ops.filter((o) => o.op === "add").length;
  const modCount = ops.filter((o) => o.op === "modify").length;
  const delCount = ops.filter((o) => o.op === "delete").length;

  return (
    <div
      className={`tac-sector${active ? " is-active" : " is-clear"}${contested ? " is-contested" : ""}${dimmed ? " is-dimmed" : ""}${spotlighted ? " is-spotlighted" : ""}`}
      style={
        active
          ? {
              borderColor: contested ? "#cfa76c" : `${primaryColor}99`,
              boxShadow: spotlighted
                ? `0 0 0 1.5px ${primaryColor}, 0 14px 34px rgba(0, 0, 0, 0.52)`
                : undefined,
            }
          : undefined
      }
    >
      <Handle type="target" position={Position.Top} isConnectable={false} className="sg-handle" />

      {/* Top Radar Coordinate Bar */}
      <div className="tac-sector-bar">
        <span className="tac-sector-coord">{sectorIndex}</span>
        <span className="tac-sector-path">{module.path === "." ? "root (.)" : module.path}</span>
        <span className="tac-sector-enlarge" title="Click sector to enlarge function blueprint">
          <Maximize2 size={11} /> ENLARGE
        </span>
      </div>

      {/* Deployed Unit Callsigns or Clear Status */}
      <div className="tac-sector-units">
        {contested ? (
          <span className="tac-contested-badge">
            <AlertTriangle size={11} /> CONTESTED · {units.map((u) => u.callsign).join(" + ")}
          </span>
        ) : null}
        {active ? (
          units.map((u) => (
            <span
              key={u.id}
              className="tac-unit-chip"
              style={{ borderColor: `${u.color}77`, color: u.color }}
              title={u.name}
            >
              <span className="tac-unit-pulse" style={{ background: u.color }} />
              {u.callsign}
            </span>
          ))
        ) : (
          <span className="tac-clear-label">SECTOR CLEAR · {module.fileCount} files · {module.symbolCount} symbols</span>
        )}
      </div>

      {/* Explicit Function Operation Rows (+ADD / ~MOD / -DEL) */}
      {ops.length > 0 ? (
        <div className="tac-sector-ops">
          {ops.slice(0, 5).map((row, idx) => (
            <div
              key={`${row.filePath}:${row.fnName}:${idx}`}
              className={`tac-op-row${row.contested ? " is-contested" : ""}`}
              title={`${row.filePath}\n${row.op.toUpperCase()} ${row.kind} ${row.fnName}\n${row.summary}`}
            >
              <OpTag op={row.op} />
              <span className="tac-op-fn">
                <span className="tac-op-kind">{row.kind === "interface" ? "type" : "fn"}</span>{" "}
                <strong className={row.op === "delete" ? "is-strike" : ""}>{row.fnName}()</strong>
              </span>
              <span className="tac-op-file">{basename(row.filePath)}</span>
            </div>
          ))}
          {ops.length > 5 ? (
            <div className="tac-op-more">+{ops.length - 5} more function ops — click to enlarge</div>
          ) : null}
        </div>
      ) : (
        <div className="tac-sector-quiet-files">
          {module.files
            .slice(0, 3)
            .map((f) => f.name)
            .join(" · ")}
          {module.files.length > 3 ? ` +${module.files.length - 3}` : ""}
        </div>
      )}

      {/* Footer Tally */}
      {active ? (
        <div className="tac-sector-foot">
          <span>
            {module.fileCount} files · {module.symbolCount} sym
          </span>
          <span className="tac-tally">
            {addCount > 0 ? <span className="is-add">+{addCount} new fn</span> : null}
            {modCount > 0 ? <span className="is-mod">~{modCount} mod fn</span> : null}
            {delCount > 0 ? <span className="is-del">−{delCount} del fn</span> : null}
          </span>
        </div>
      ) : null}

      <Handle type="source" position={Position.Bottom} isConnectable={false} className="sg-handle" />
    </div>
  );
});

/* ==========================================================================
   LEVEL 2: Enlarged Sector Function Blueprint Nodes
   ========================================================================== */

type BlueprintRole = "caller" | "added" | "modified" | "deleted" | "untouched" | "callee";

interface BlueprintFnData extends Record<string, unknown> {
  role: BlueprintRole;
  fnName: string;
  kindLabel: string;
  filePath: string;
  signature: string;
  summary: string;
  unitCallsigns: string[];
  unitColor: string;
  contested: boolean;
  realNodeId: string | null;
}

type BlueprintFnNode = FlowNode<BlueprintFnData, "blueprintFn">;

interface BlueprintHeaderData extends Record<string, unknown> {
  title: string;
  subtitle: string;
  accent?: boolean;
}
type BlueprintHeaderNode = FlowNode<BlueprintHeaderData, "blueprintHeader">;

const BlueprintFnCard = memo(function BlueprintFnCard({ data }: NodeProps<BlueprintFnNode>) {
  const {
    role,
    fnName,
    kindLabel,
    filePath,
    signature,
    summary,
    unitCallsigns,
    unitColor,
    contested,
    realNodeId,
  } = data;

  const isChanged = role === "added" || role === "modified" || role === "deleted";

  return (
    <div
      className={`tac-bp-card is-${role}${contested ? " is-contested" : ""}${realNodeId ? " is-clickable" : ""}`}
      style={
        role === "modified" && !contested
          ? { borderColor: `${unitColor}99`, borderLeftColor: unitColor }
          : undefined
      }
      title={realNodeId ? "Click to open function source code & brief" : "Planned new function (not written to disk yet)"}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} className="sg-handle" />

      <div className="tac-bp-top">
        {role === "added" ? (
          <span className="tac-op-tag is-add">+ NEW {kindLabel.toUpperCase()}</span>
        ) : role === "modified" ? (
          <span className="tac-op-tag is-mod">~ MODIFY {kindLabel.toUpperCase()}</span>
        ) : role === "deleted" ? (
          <span className="tac-op-tag is-del">− REMOVE {kindLabel.toUpperCase()}</span>
        ) : role === "caller" ? (
          <span className="tac-bp-ext">EXTERNAL CALLER</span>
        ) : role === "callee" ? (
          <span className="tac-bp-ext">EXTERNAL CALLEE</span>
        ) : (
          <span className="tac-bp-ext">UNCHANGED IN SECTOR</span>
        )}

        {contested ? (
          <span className="tac-contested-badge">
            <AlertTriangle size={10} /> {unitCallsigns.join(" + ")}
          </span>
        ) : unitCallsigns.length > 0 ? (
          <span className="tac-unit-chip" style={{ borderColor: `${unitColor}77`, color: unitColor }}>
            <span className="tac-unit-pulse" style={{ background: unitColor }} />
            {unitCallsigns.join(", ")}
          </span>
        ) : null}
      </div>

      <div className="tac-bp-title-row">
        <KindGlyph
          kind={
            kindLabel === "class"
              ? "class"
              : kindLabel === "interface"
                ? "interface"
                : kindLabel === "method"
                  ? "method"
                  : "function"
          }
          size="xs"
        />
        <span className={`tac-bp-name${role === "deleted" ? " is-strike" : ""}`}>{fnName}()</span>
        <span className="tac-bp-file">{basename(filePath)}</span>
      </div>

      {isChanged && signature ? <div className="tac-bp-sig">{signature}</div> : null}
      {isChanged && summary ? (
        <div className="tac-bp-summary">{summary}</div>
      ) : (
        <div className="tac-bp-loc">{shortenPath(filePath, 32)}</div>
      )}

      <Handle type="source" position={Position.Right} isConnectable={false} className="sg-handle" />
    </div>
  );
});

const BlueprintHeaderCard = memo(function BlueprintHeaderCard({
  data,
}: NodeProps<BlueprintHeaderNode>) {
  return (
    <div className={`apg-col-header${data.accent ? " is-planned" : ""}`}>
      <div className="apg-col-title">{data.title}</div>
      <div className="apg-col-sub">{data.subtitle}</div>
    </div>
  );
});

const tacticalNodeTypes = {
  theatreSector: TheatreSectorCard,
  blueprintFn: BlueprintFnCard,
  blueprintHeader: BlueprintHeaderCard,
};

/* ==========================================================================
   Main Component: Full Theatre Map <-> Enlarged Sector Function Blueprint
   ========================================================================== */

export interface AgentPlanGraphViewProps {
  map: MapPayload | null;
  mapLoading: boolean;
  onFocusNodeNeighborhood: (nodeId: string) => void;
  onOpenSymbolCode: (nodeId: string) => void;
  onShowProjectOverview: () => void;
}

function TacticalMapCanvas({
  map,
  mapLoading,
  onOpenSymbolCode,
  onShowProjectOverview,
}: AgentPlanGraphViewProps) {
  const ws = useAgentWorkspace();
  const conflicts = useMemo(() => computePathConflicts(ws.agents), [ws.agents]);

  // Ensure every agent-modified sector exists on the theatre map (even brand-new folders not indexed yet)
  const augmentedMap = useMemo<MapPayload | null>(() => {
    if (!map) return null;
    const existingByPath = new Map(map.modules.map((m) => [m.path, m]));
    const extraModules: ModuleNode[] = [];

    const allModPaths =
      ws.mode === "agents"
        ? ws.agents.flatMap((a) => a.paths.map((p) => p.path))
        : ws.prReview.sections.flatMap((s) => s.paths.map((p) => p.path));

    for (const fp of allModPaths) {
      const sec = sectorForFilePath(fp);
      if (!existingByPath.has(sec)) {
        const mod: ModuleNode = {
          id: `mod:${sec}`,
          label: sec === "." ? "project root" : sec,
          path: sec,
          fileCount: 1,
          symbolCount: 2,
          dependents: 0,
          files: [{ path: fp, name: basename(fp) }],
        };
        existingByPath.set(sec, mod);
        extraModules.push(mod);
      }
    }

    if (extraModules.length === 0) return map;
    return {
      ...map,
      modules: [...map.modules, ...extraModules],
    };
  }, [map, ws.mode, ws.agents, ws.prReview.sections]);

  /* ---------------- LEVEL 1: Full-Theatre Layout ---------------- */

  const theatre = useMemo(() => {
    if (!augmentedMap || augmentedMap.modules.length === 0) {
      return { nodes: [] as FlowNode[], edges: [] as FlowEdge[], activeSectors: 0, totalOps: 0 };
    }
    const base = layoutMap(augmentedMap);

    // Group operations & deployed units per sector path
    const unitsBySector = new Map<string, SectorUnitBadge[]>();
    const opsBySector = new Map<string, SectorOpRow[]>();
    const riskBySector = new Map<string, ReviewRiskLevel>();

    if (ws.mode === "agents") {
      for (const ag of ws.agents) {
        for (const mod of ag.paths) {
          const sec = sectorForFilePath(mod.path);
          const uList = unitsBySector.get(sec) ?? [];
          if (!uList.some((u) => u.id === ag.id)) {
            uList.push({ id: ag.id, callsign: ag.callsign, name: ag.name, color: ag.color });
            unitsBySector.set(sec, uList);
          }

          const oList = opsBySector.get(sec) ?? [];
          const overlappingAgents = conflicts.get(mod.path) ?? [];
          for (const op of mod.operations) {
            const existingOp = oList.find(
              (o) => o.filePath === mod.path && o.fnName === op.name && o.op === op.op,
            );
            if (existingOp) {
              if (!existingOp.unitCallsigns.includes(ag.callsign)) {
                existingOp.unitCallsigns.push(ag.callsign);
              }
              existingOp.contested = true;
            } else {
              oList.push({
                filePath: mod.path,
                op: op.op,
                kind: op.kind,
                fnName: op.name,
                summary: op.summary,
                unitCallsigns:
                  overlappingAgents.length > 1
                    ? overlappingAgents.map((a) => a.callsign)
                    : [ag.callsign],
                unitColor: ag.color,
                contested: overlappingAgents.length > 1,
              });
            }
          }
          opsBySector.set(sec, oList);
        }
      }
    } else {
      const riskRank: Record<ReviewRiskLevel, number> = { high: 3, medium: 2, low: 1 };
      for (const secObj of ws.prReview.sections) {
        const color =
          secObj.risk === "high" ? "#d98888" : secObj.risk === "medium" ? "#cfa76c" : "#8db58c";
        for (const mod of secObj.paths) {
          const sec = sectorForFilePath(mod.path);
          const curRisk = riskBySector.get(sec);
          if (!curRisk || riskRank[secObj.risk] > riskRank[curRisk]) {
            riskBySector.set(sec, secObj.risk);
          }
          const uList = unitsBySector.get(sec) ?? [];
          if (!uList.some((u) => u.id === secObj.id)) {
            uList.push({
              id: secObj.id,
              callsign: secObj.callsign,
              name: secObj.title,
              color,
            });
            unitsBySector.set(sec, uList);
          }
          const oList = opsBySector.get(sec) ?? [];
          for (const op of mod.operations) {
            oList.push({
              filePath: mod.path,
              op: op.op,
              kind: op.kind,
              fnName: op.name,
              summary: op.summary,
              unitCallsigns: [secObj.callsign],
              unitColor: color,
              contested: false,
            });
          }
          opsBySector.set(sec, oList);
        }
      }
    }

    // Group boxes by layer from layoutMap so we space tall cards cleanly without overlap
    const byLayer = new Map<number, typeof base.boxes>();
    for (const b of base.boxes) {
      const list = byLayer.get(b.layer) ?? [];
      list.push(b);
      byLayer.set(b.layer, list);
    }
    const sortedLayers = Array.from(byLayer.keys()).sort((a, b) => a - b);

    const nodes: TheatreSectorFlowNode[] = [];
    const focusedUnitId =
      ws.mode === "agents" ? ws.selectedAgentId : ws.selectedReviewSectionId;

    const H_SPACE = 56;
    const V_SPACE = 92;
    let yCursor = 24;
    let sectorCounter = 1;
    let activeSectors = 0;
    let totalOps = 0;

    const maxCols = Math.max(1, ...sortedLayers.map((l) => byLayer.get(l)?.length ?? 1));
    const maxRowWidth = maxCols * SECTOR_W + (maxCols - 1) * H_SPACE;

    for (const layerIdx of sortedLayers) {
      const rowBoxes = byLayer.get(layerIdx) ?? [];
      const rowW = rowBoxes.length * SECTOR_W + Math.max(0, rowBoxes.length - 1) * H_SPACE;
      let xCursor = (maxRowWidth - rowW) / 2;
      let rowMaxH = 96;

      for (const b of rowBoxes) {
        const secPath = b.module.path;
        const units = unitsBySector.get(secPath) ?? [];
        const ops = opsBySector.get(secPath) ?? [];
        if (units.length > 0) activeSectors += 1;
        totalOps += ops.length;

        const contested =
          ws.mode === "agents" && ops.some((o) => o.contested);

        const matchesSpotlight =
          !focusedUnitId || units.some((u) => u.id === focusedUnitId);
        const dimmed = Boolean(focusedUnitId) && !matchesSpotlight;
        const spotlighted = Boolean(focusedUnitId) && matchesSpotlight;

        const h = computeSectorHeight(ops.length, units.length > 0);
        rowMaxH = Math.max(rowMaxH, h);

        const sectorCode = `SEC-0${sectorCounter++}`;
        nodes.push({
          id: b.module.id,
          type: "theatreSector",
          position: { x: xCursor, y: yCursor },
          data: {
            sectorIndex: sectorCode,
            module: b.module,
            units,
            ops,
            contested,
            dimmed,
            spotlighted,
            risk: riskBySector.get(secPath) ?? null,
          },
          draggable: false,
          selectable: false,
          width: SECTOR_W,
          height: h,
          measured: { width: SECTOR_W, height: h },
        });
        xCursor += SECTOR_W + H_SPACE;
      }
      yCursor += rowMaxH + V_SPACE;
    }

    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const edges: FlowEdge[] = [];
    for (const e of base.edges) {
      const srcNode = nodeById.get(e.from.module.id);
      const tgtNode = nodeById.get(e.to.module.id);
      if (!srcNode || !tgtNode) continue;

      const srcActive = srcNode.data.units.length > 0 && !srcNode.data.dimmed;
      const tgtActive = tgtNode.data.units.length > 0 && !tgtNode.data.dimmed;
      const hotLink = srcActive || tgtActive;
      const stroke =
        srcActive && srcNode.data.units[0]
          ? srcNode.data.units[0].color
          : e.color;

      edges.push({
        id: e.key,
        source: srcNode.id,
        target: tgtNode.id,
        type: "default",
        animated: hotLink,
        label: `${e.link.count} link${e.link.count === 1 ? "" : "s"}`,
        style: {
          stroke,
          strokeWidth: hotLink ? 2 : 1.2,
          opacity: hotLink ? 0.92 : 0.28,
        },
        labelStyle: {
          fill: hotLink ? "#d3d0c5" : "#7a776a",
          fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
          fontSize: 9.5,
        },
        labelBgStyle: {
          fill: "#16150f",
          fillOpacity: 0.9,
          stroke: "#29271f",
          strokeWidth: 1,
        },
        labelBgPadding: [5, 2],
        labelBgBorderRadius: 3,
        markerEnd: { type: MarkerType.ArrowClosed, color: stroke, width: 15, height: 15 },
      });
    }

    return { nodes, edges, activeSectors, totalOps };
  }, [augmentedMap, ws.mode, ws.agents, ws.prReview.sections, ws.selectedAgentId, ws.selectedReviewSectionId, conflicts]);

  /* ---------------- LEVEL 2: Enlarged Sector Function Blueprint ---------------- */

  const enlargedPath = ws.enlargedSectorPath;
  const [bpLoading, setBpLoading] = useState(false);
  const [bpGraph, setBpGraph] = useState<{
    nodes: FlowNode[];
    edges: FlowEdge[];
    counts: { add: number; mod: number; del: number; untouched: number };
  }>({
    nodes: [],
    edges: [],
    counts: { add: 0, mod: 0, del: 0, untouched: 0 },
  });

  useEffect(() => {
    if (!enlargedPath || !augmentedMap) return;
    let alive = true;
    setBpLoading(true);

    async function loadSectorBlueprint(secPath: string) {
      try {
        const mod = augmentedMap?.modules.find((m) => m.path === secPath);
        const filePaths = new Set<string>((mod?.files ?? []).map((f) => f.path));

        // Gather all planned function operations targeting this sector
        interface PlannedOpItem {
          filePath: string;
          op: SymbolOperation;
          callsigns: string[];
          color: string;
          contested: boolean;
        }
        const plannedOps: PlannedOpItem[] = [];

        if (ws.mode === "agents") {
          for (const ag of ws.agents) {
            for (const p of ag.paths) {
              if (sectorForFilePath(p.path) !== secPath) continue;
              filePaths.add(p.path);
              const overlap = conflicts.get(p.path) ?? [];
              for (const op of p.operations) {
                const dup = plannedOps.find(
                  (x) => x.filePath === p.path && x.op.name === op.name,
                );
                if (dup) {
                  if (!dup.callsigns.includes(ag.callsign)) dup.callsigns.push(ag.callsign);
                  dup.contested = true;
                } else {
                  plannedOps.push({
                    filePath: p.path,
                    op,
                    callsigns: overlap.length > 1 ? overlap.map((o) => o.callsign) : [ag.callsign],
                    color: ag.color,
                    contested: overlap.length > 1 && op.op === "modify",
                  });
                }
              }
            }
          }
        } else {
          for (const secObj of ws.prReview.sections) {
            const color =
              secObj.risk === "high" ? "#d98888" : secObj.risk === "medium" ? "#cfa76c" : "#8db58c";
            for (const p of secObj.paths) {
              if (sectorForFilePath(p.path) !== secPath) continue;
              filePaths.add(p.path);
              for (const op of p.operations) {
                plannedOps.push({
                  filePath: p.path,
                  op,
                  callsigns: [secObj.callsign],
                  color,
                  contested: false,
                });
              }
            }
          }
        }

        // Load real indexed symbols inside every file of this sector via fileNode -> contains edges
        const realSymbols = new Map<string, NodeDetail>();
        for (const fp of filePaths) {
          const fid = await resolveFileNodeId(fp).catch(() => null);
          if (!fid) continue;
          const fDetail = await fetchNodeDetail(fid).catch(() => null);
          if (!fDetail) continue;
          const contained = fDetail.outgoing.filter((r) => r.edge.kind === "contains");
          for (const c of contained) {
            const symDetail = await fetchNodeDetail(c.node.id).catch(() => null);
            if (!symDetail) continue;
            realSymbols.set(symDetail.node.id, symDetail);
            // Also load class methods if it's a class!
            if (symDetail.node.kind === "class") {
              for (const m of symDetail.outgoing.filter((r) => r.edge.kind === "contains")) {
                const mDetail = await fetchNodeDetail(m.node.id).catch(() => null);
                if (mDetail) realSymbols.set(mDetail.node.id, mDetail);
              }
            }
          }
        }

        // Match plannedOps against realSymbols by name / qualifiedName
        const matchedRealIds = new Set<string>();
        interface CenterCardSpec {
          id: string;
          data: BlueprintFnData;
          detail: NodeDetail | null;
        }
        const centerSpecs: CenterCardSpec[] = [];

        let addCount = 0;
        let modCount = 0;
        let delCount = 0;

        for (const item of plannedOps) {
          let matched: NodeDetail | null = null;
          for (const d of realSymbols.values()) {
            if (
              d.node.filePath === item.filePath &&
              (d.node.name === item.op.name || d.node.qualifiedName === item.op.name)
            ) {
              matched = d;
              matchedRealIds.add(d.node.id);
              break;
            }
          }

          const role: BlueprintRole =
            item.op.op === "add" ? "added" : item.op.op === "delete" ? "deleted" : "modified";
          if (role === "added") addCount += 1;
          else if (role === "modified") modCount += 1;
          else delCount += 1;

          const cardId = matched ? matched.node.id : `planned:${item.filePath}:${item.op.name}`;
          centerSpecs.push({
            id: cardId,
            detail: matched,
            data: {
              role,
              fnName: item.op.name,
              kindLabel: item.op.kind,
              filePath: item.filePath,
              signature: item.op.signature,
              summary: item.op.summary,
              unitCallsigns: item.callsigns,
              unitColor: item.color,
              contested: item.contested,
              realNodeId: matched ? matched.node.id : null,
            },
          });
        }

        // Add untouched sibling functions in this sector (capped at 6 so blueprint stays clean)
        let untouchedCount = 0;
        for (const d of realSymbols.values()) {
          if (matchedRealIds.has(d.node.id)) continue;
          if (d.node.kind === "constant" || d.node.kind === "variable") continue;
          untouchedCount += 1;
          if (untouchedCount <= 5) {
            centerSpecs.push({
              id: d.node.id,
              detail: d,
              data: {
                role: "untouched",
                fnName: d.node.qualifiedName || d.node.name,
                kindLabel: d.node.kind,
                filePath: d.node.filePath,
                signature: d.node.signature ?? "",
                summary: "",
                unitCallsigns: [],
                unitColor: "#59564b",
                contested: false,
                realNodeId: d.node.id,
              },
            });
          }
        }

        // Collect external upstream caller functions & downstream callee functions
        const sectorIds = new Set(centerSpecs.map((c) => c.id));
        const extCallers = new Map<string, NodeRef>();
        const extCallees = new Map<string, NodeRef>();
        const rawEdges: Array<{ source: string; target: string; kind: EdgeKind; hot: boolean }> = [];
        const seenEdge = new Set<string>();

        for (const c of centerSpecs) {
          if (!c.detail) continue;
          const isHot = c.data.role !== "untouched";
          for (const inc of c.detail.incoming) {
            if (inc.edge.kind === "contains" || inc.edge.kind === "exports" || inc.node.kind === "file") {
              continue;
            }
            if (!sectorIds.has(inc.node.id) && extCallers.size < 7) {
              extCallers.set(inc.node.id, inc.node);
            }
            const k = `${inc.node.id}->${c.id}:${inc.edge.kind}`;
            if (!seenEdge.has(k)) {
              seenEdge.add(k);
              rawEdges.push({ source: inc.node.id, target: c.id, kind: inc.edge.kind, hot: isHot });
            }
          }
          for (const out of c.detail.outgoing) {
            if (out.edge.kind === "contains" || out.edge.kind === "exports" || out.node.kind === "file") {
              continue;
            }
            if (!sectorIds.has(out.node.id) && !extCallers.has(out.node.id) && extCallees.size < 7) {
              extCallees.set(out.node.id, out.node);
            }
            const k = `${c.id}->${out.node.id}:${out.edge.kind}`;
            if (!seenEdge.has(k)) {
              seenEdge.add(k);
              rawEdges.push({ source: c.id, target: out.node.id, kind: out.edge.kind, hot: isHot });
            }
          }
        }

        // Connect newly added functions visually to modified functions in the same file so their wiring is clear!
        for (const added of centerSpecs.filter((c) => c.data.role === "added" && !c.detail)) {
          const siblingMod = centerSpecs.find(
            (c) => c.id !== added.id && c.data.filePath === added.data.filePath && c.data.role === "modified",
          );
          if (siblingMod) {
            rawEdges.push({
              source: siblingMod.id,
              target: added.id,
              kind: "calls",
              hot: true,
            });
          }
        }

        const EXT_W = 244;
        const EXT_H = 74;
        const CENTER_W = 336;
        const CENTER_H_CHANGED = 114;
        const CENTER_H_QUIET = 74;
        const GAP_X = 94;
        const GAP_Y = 14;

        const callersList = Array.from(extCallers.values());
        const calleesList = Array.from(extCallees.values());

        const centerTotalH = centerSpecs.reduce(
          (sum, c, idx) =>
            sum +
            (c.data.role === "untouched" ? CENTER_H_QUIET : CENTER_H_CHANGED) +
            (idx > 0 ? GAP_Y : 0),
          0,
        );
        const callerTotalH = callersList.length * EXT_H + Math.max(0, callersList.length - 1) * GAP_Y;
        const calleeTotalH = calleesList.length * EXT_H + Math.max(0, calleesList.length - 1) * GAP_Y;
        const maxH = Math.max(centerTotalH, callerTotalH, calleeTotalH, 240);
        const midY = maxH / 2 + 64;

        const nodes: FlowNode[] = [];
        const placed = new Set<string>();

        const x0 = 0;
        const x1 = EXT_W + GAP_X;
        const x2 = EXT_W + GAP_X + CENTER_W + GAP_X;

        nodes.push({
          id: "bp-head-in",
          type: "blueprintHeader",
          position: { x: x0, y: 0 },
          data: {
            title: `External Callers (${callersList.length})`,
            subtitle: "Functions calling into this sector",
          },
          draggable: false,
          selectable: false,
          width: EXT_W,
          height: 44,
        });

        nodes.push({
          id: "bp-head-mid",
          type: "blueprintHeader",
          position: { x: x1, y: 0 },
          data: {
            title: `Sector Blueprint · ${secPath}`,
            subtitle: `+${addCount} new · ~${modCount} modified · −${delCount} removed`,
            accent: true,
          },
          draggable: false,
          selectable: false,
          width: CENTER_W,
          height: 44,
        });

        nodes.push({
          id: "bp-head-out",
          type: "blueprintHeader",
          position: { x: x2, y: 0 },
          data: {
            title: `External Callees (${calleesList.length})`,
            subtitle: "Functions invoked by this sector",
          },
          draggable: false,
          selectable: false,
          width: EXT_W,
          height: 44,
        });

        let yIn = midY - callerTotalH / 2;
        for (const ref of callersList) {
          placed.add(ref.id);
          nodes.push({
            id: ref.id,
            type: "blueprintFn",
            position: { x: x0, y: yIn },
            data: {
              role: "caller",
              fnName: ref.qualifiedName || ref.name,
              kindLabel: ref.kind,
              filePath: ref.filePath,
              signature: ref.signature ?? "",
              summary: "",
              unitCallsigns: [],
              unitColor: "#757265",
              contested: false,
              realNodeId: ref.id,
            } satisfies BlueprintFnData,
            draggable: false,
            selectable: false,
            width: EXT_W,
            height: EXT_H,
            measured: { width: EXT_W, height: EXT_H },
          });
          yIn += EXT_H + GAP_Y;
        }

        let yMid = midY - centerTotalH / 2;
        for (const c of centerSpecs) {
          const h = c.data.role === "untouched" ? CENTER_H_QUIET : CENTER_H_CHANGED;
          placed.add(c.id);
          nodes.push({
            id: c.id,
            type: "blueprintFn",
            position: { x: x1, y: yMid },
            data: c.data,
            draggable: false,
            selectable: false,
            width: CENTER_W,
            height: h,
            measured: { width: CENTER_W, height: h },
          });
          yMid += h + GAP_Y;
        }

        let yOut = midY - calleeTotalH / 2;
        for (const ref of calleesList) {
          placed.add(ref.id);
          nodes.push({
            id: ref.id,
            type: "blueprintFn",
            position: { x: x2, y: yOut },
            data: {
              role: "callee",
              fnName: ref.qualifiedName || ref.name,
              kindLabel: ref.kind,
              filePath: ref.filePath,
              signature: ref.signature ?? "",
              summary: "",
              unitCallsigns: [],
              unitColor: "#757265",
              contested: false,
              realNodeId: ref.id,
            } satisfies BlueprintFnData,
            draggable: false,
            selectable: false,
            width: EXT_W,
            height: EXT_H,
            measured: { width: EXT_W, height: EXT_H },
          });
          yOut += EXT_H + GAP_Y;
        }

        const edges: FlowEdge[] = [];
        for (const e of rawEdges) {
          if (!placed.has(e.source) || !placed.has(e.target)) continue;
          const isPlannedLink = e.target.startsWith("planned:");
          const color = isPlannedLink ? "#8db58c" : edgeColor(e.kind);
          edges.push({
            id: `bp:${e.source}->${e.target}:${e.kind}`,
            source: e.source,
            target: e.target,
            type: "default",
            animated: e.hot,
            label: isPlannedLink ? "will call (planned)" : edgeLabel(e.kind),
            style: {
              stroke: color,
              strokeWidth: e.hot ? 1.8 : 1.2,
              strokeDasharray: isPlannedLink ? "5 4" : undefined,
              opacity: e.hot ? 0.94 : 0.4,
            },
            labelStyle: {
              fill: color,
              fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
              fontSize: 9.5,
            },
            labelBgStyle: { fill: "#16150f", fillOpacity: 0.92, stroke: "#29271f", strokeWidth: 1 },
            labelBgPadding: [5, 2],
            labelBgBorderRadius: 3,
            markerEnd: { type: MarkerType.ArrowClosed, color, width: 15, height: 15 },
          });
        }

        if (!alive) return;
        setBpGraph({
          nodes,
          edges,
          counts: { add: addCount, mod: modCount, del: delCount, untouched: untouchedCount },
        });
      } finally {
        if (alive) setBpLoading(false);
      }
    }

    void loadSectorBlueprint(enlargedPath);
    return () => {
      alive = false;
    };
  }, [enlargedPath, augmentedMap, ws.mode, ws.agents, ws.prReview.sections, conflicts]);

  const handleNodeClick: NodeMouseHandler = useCallback(
    (_ev, node) => {
      if (node.type === "theatreSector") {
        const d = node.data as TheatreSectorData;
        setEnlargedSector(d.module.path);
      } else if (node.type === "blueprintFn") {
        const d = node.data as BlueprintFnData;
        if (d.realNodeId) {
          onOpenSymbolCode(d.realNodeId);
        }
      }
    },
    [onOpenSymbolCode],
  );

  const isEnlarged = Boolean(enlargedPath);
  const activeNodes = isEnlarged ? bpGraph.nodes : theatre.nodes;
  const activeEdges = isEnlarged ? bpGraph.edges : theatre.edges;
  const layoutKey = isEnlarged
    ? `bp|${enlargedPath}|${ws.mode}|${bpGraph.nodes.length}`
    : `theatre|${ws.mode}|${ws.selectedAgentId ?? "all"}|${ws.selectedReviewSectionId ?? "all"}|${theatre.nodes.length}`;

  return (
    <div className="graph-view tac-map-view">
      {/* Docked Tactical Command HUD Bar (never overlaps map sectors!) */}
      <div className="tac-hud-docked">
        {!isEnlarged ? (
          <>
            <div className="graph-toolbar-row">
              <span className="apg-live-badge">
                <Radar size={12} />
                {ws.mode === "agents" ? "THEATRE COMMAND MAP" : "PR TACTICAL MAP"}
              </span>

              {ws.mode === "agents" ? (
                <div className="seg" role="group" aria-label="Unit radar filter">
                  <button
                    type="button"
                    className={`seg-btn apg-seg-btn${ws.selectedAgentId === null ? " is-active" : ""}`}
                    onClick={() => selectWatchedAgent(null)}
                  >
                    <Crosshair size={11} /> All Units ({ws.agents.length})
                  </button>
                  {ws.agents.map((ag) => (
                    <button
                      key={ag.id}
                      type="button"
                      className={`seg-btn apg-seg-btn${ws.selectedAgentId === ag.id ? " is-active" : ""}`}
                      onClick={() =>
                        selectWatchedAgent(ws.selectedAgentId === ag.id ? null : ag.id)
                      }
                      title={`${ag.callsign} — ${ag.name}`}
                    >
                      <span className="apg-agent-dot" style={{ background: ag.color }} />
                      {ag.callsign}
                    </button>
                  ))}
                </div>
              ) : (
                <div className="seg" role="group" aria-label="PR zone filter">
                  <button
                    type="button"
                    className={`seg-btn apg-seg-btn${ws.selectedReviewSectionId === null ? " is-active" : ""}`}
                    onClick={() => selectReviewSection(null)}
                  >
                    <ShieldAlert size={11} /> Full PR
                  </button>
                  {ws.prReview.sections.map((sec) => (
                    <button
                      key={sec.id}
                      type="button"
                      className={`seg-btn apg-seg-btn${ws.selectedReviewSectionId === sec.id ? " is-active" : ""}`}
                      onClick={() =>
                        selectReviewSection(ws.selectedReviewSectionId === sec.id ? null : sec.id)
                      }
                    >
                      {sec.callsign} ({sec.risk})
                    </button>
                  ))}
                </div>
              )}

              <button
                type="button"
                className="btn btn-quiet btn-sm"
                onClick={onShowProjectOverview}
                title="View tabular project stats"
              >
                <LayoutGrid size={12} /> Stats
              </button>
            </div>

            <div className="apg-summary-line">
              <span>
                Whole repo visible: <strong>{augmentedMap?.modules.length ?? 0} sectors</strong> ·{" "}
                <strong>{theatre.activeSectors} active</strong> ·{" "}
                <strong>{theatre.totalOps} planned function ops</strong>
              </span>
              <span className="tac-legend-inline">
                <span className="tac-op-tag is-add">+ ADD</span> new fn
                <span className="tac-op-tag is-mod">~ MOD</span> edit fn
                <span className="tac-op-tag is-del">− DEL</span> remove fn
              </span>
            </div>
          </>
        ) : (
          <>
            <div className="graph-toolbar-row">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setEnlargedSector(null)}
              >
                <ArrowLeft size={12} /> Full Theatre Map
              </button>
              <span className="apg-live-badge">
                SECTOR ZOOM · {enlargedPath}
              </span>
              <div className="seg">
                {(augmentedMap?.modules ?? []).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className={`seg-btn apg-seg-btn${m.path === enlargedPath ? " is-active" : ""}`}
                    onClick={() => setEnlargedSector(m.path)}
                  >
                    {m.path === "." ? "root" : m.path.replace(/^src\//, "")}
                  </button>
                ))}
              </div>
            </div>
            <div className="apg-summary-line">
              <strong>Enlarged Function Blueprint:</strong>{" "}
              <span className="tac-op-tag is-add">+{bpGraph.counts.add} NEW FN</span>
              <span className="tac-op-tag is-mod">~{bpGraph.counts.mod} MODIFIED FN</span>
              {bpGraph.counts.del > 0 ? (
                <span className="tac-op-tag is-del">−{bpGraph.counts.del} REMOVED FN</span>
              ) : null}
              <span>· {bpGraph.counts.untouched} unchanged sibling functions in sector</span>
            </div>
          </>
        )}
      </div>

      <div className="tac-canvas-wrap">
        {mapLoading && !augmentedMap ? (
          <div className="view-state">
            <LoaderCircle size={18} className="spin" />
            <div className="view-state-title">Scanning repository sectors…</div>
          </div>
        ) : isEnlarged && bpLoading && bpGraph.nodes.length === 0 ? (
          <div className="view-state">
            <LoaderCircle size={18} className="spin" />
            <div className="view-state-title">Enlarging sector {enlargedPath}…</div>
          </div>
        ) : (
          <ReactFlow
            nodes={activeNodes}
            edges={activeEdges}
            nodeTypes={tacticalNodeTypes}
            onNodeClick={handleNodeClick}
            nodesDraggable={false}
            nodesConnectable={false}
            elementsSelectable={false}
            zoomOnScroll
            zoomOnPinch
            minZoom={0.2}
            maxZoom={1.75}
            fitView
            fitViewOptions={{ padding: 0.16, maxZoom: 1.05 }}
            colorMode="dark"
          >
            <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="#2c2a21" />
            <Controls showInteractive={false} position="bottom-left" />
            <MiniMap
              position="bottom-right"
              pannable
              zoomable
              nodeColor={(n) => {
                if (n.type === "theatreSector") {
                  const d = n.data as TheatreSectorData;
                  if (d.contested) return "#cfa76c";
                  if (d.units[0]) return d.units[0].color;
                  return "#2f2d24";
                }
                if (n.type === "blueprintFn") {
                  const d = n.data as BlueprintFnData;
                  if (d.role === "added") return "#8db58c";
                  if (d.role === "deleted") return "#d98888";
                  if (d.role === "modified") return d.contested ? "#cfa76c" : d.unitColor;
                  return "#3f3c31";
                }
                return "transparent";
              }}
              maskColor="rgba(12, 11, 8, 0.76)"
            />
            <FitOnKey layoutKey={layoutKey} />
          </ReactFlow>
        )}

        <div className="graph-hint">
          {!isEnlarged ? (
            "Full-repo overview · Click any Sector territory to ENLARGE its exact function blueprint (+ADD / ~MOD / −DEL)"
          ) : (
            <>
              Click any existing function card to inspect its source code & AI brief{" "}
              <Code2 size={11} style={{ verticalAlign: "middle", marginLeft: 3 }} /> · Click{" "}
              <strong>Full Theatre Map</strong> to zoom back out
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export function AgentPlanGraphView(props: AgentPlanGraphViewProps) {
  return (
    <ReactFlowProvider>
      <TacticalMapCanvas {...props} />
    </ReactFlowProvider>
  );
}
