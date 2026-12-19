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
  Folder,
  LayoutGrid,
  LoaderCircle,
  Maximize2,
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

function OpPill({ op }: { op: SymbolOpType }) {
  if (op === "add") return <span className="tac-op-tag is-add">+ Add</span>;
  if (op === "delete") return <span className="tac-op-tag is-del">− Del</span>;
  return <span className="tac-op-tag is-mod">~ Edit</span>;
}

function FitOnKey({ layoutKey }: { layoutKey: string }) {
  const { fitView } = useReactFlow();
  const initialized = useNodesInitialized();
  useEffect(() => {
    if (!initialized) return;
    const t = window.setTimeout(() => {
      void fitView({ padding: 0.16, duration: 240, maxZoom: 1.05 });
    }, 40);
    return () => window.clearTimeout(t);
  }, [layoutKey, initialized, fitView]);
  return null;
}

/* ==========================================================================
   LEVEL 1: Folder Card on the Whole-Project Map (Concise & Grouped by File!)
   ========================================================================== */

interface FolderAgentOwner {
  id: string;
  shortLabel: string;
  fullName: string;
  color: string;
  subAgentName?: string;
}

interface FolderFileGroup {
  filePath: string;
  fileName: string;
  owners: FolderAgentOwner[];
  contested: boolean;
  ops: Array<{ op: SymbolOpType; fnName: string; summary: string }>;
}

interface FolderMapCardData extends Record<string, unknown> {
  module: ModuleNode;
  fileGroups: FolderFileGroup[];
  contested: boolean;
  dimmed: boolean;
  spotlighted: boolean;
  primaryColor: string;
}

type FolderMapFlowNode = FlowNode<FolderMapCardData, "folderCard">;

const FOLDER_W = 316;

function computeFolderCardHeight(fileGroups: FolderFileGroup[]): number {
  if (fileGroups.length === 0) return 58;
  let h = 46; // header
  const shownGroups = fileGroups.slice(0, 3);
  for (const g of shownGroups) {
    const fnRows = Math.min(g.ops.length, 3);
    h += 28 + fnRows * 21 + 6;
  }
  if (fileGroups.length > 3) h += 20;
  return h;
}

const FolderMapCard = memo(function FolderMapCard({ data }: NodeProps<FolderMapFlowNode>) {
  const { module, fileGroups, contested, dimmed, spotlighted, primaryColor } = data;
  const active = fileGroups.length > 0;

  return (
    <div
      className={`tac-sector${active ? " is-active" : " is-clear"}${contested ? " is-contested" : ""}${dimmed ? " is-dimmed" : ""}${spotlighted ? " is-spotlighted" : ""}`}
      style={
        active
          ? {
              borderColor: contested ? "#cfa76c" : `${primaryColor}88`,
              boxShadow: spotlighted
                ? `0 0 0 1.5px ${primaryColor}, 0 12px 28px rgba(0, 0, 0, 0.48)`
                : undefined,
            }
          : undefined
      }
    >
      <Handle type="target" position={Position.Top} isConnectable={false} className="sg-handle" />

      <div className="tac-sector-bar">
        <Folder size={13} className="tac-folder-icon" />
        <span className="tac-sector-path">{module.path === "." ? "root" : module.path}</span>
        {!active ? (
          <span className="tac-quiet-count">{module.fileCount} files</span>
        ) : (
          <span className="tac-sector-enlarge" title="Click to zoom into functions">
            <Maximize2 size={10} /> Zoom in
          </span>
        )}
      </div>

      {active ? (
        <div className="tac-file-groups">
          {fileGroups.slice(0, 3).map((group) => (
            <div
              key={group.filePath}
              className={`tac-file-group${group.contested ? " is-contested" : ""}`}
            >
              <div className="tac-file-head">
                <span className="tac-file-title">{group.fileName}</span>
                <div className="tac-file-owners">
                  {group.contested ? (
                    <span className="tac-contested-badge" title="2 agents editing this same file!">
                      <AlertTriangle size={10} /> {group.owners.map((o) => o.shortLabel).join(" & ")}
                    </span>
                  ) : (
                    group.owners.map((o) => (
                      <span
                        key={o.id}
                        className="tac-unit-chip"
                        style={{ borderColor: `${o.color}66`, color: o.color }}
                        title={o.subAgentName ? `${o.fullName} (${o.subAgentName})` : o.fullName}
                      >
                        <span className="tac-unit-pulse" style={{ background: o.color }} />
                        {o.shortLabel}
                        {o.subAgentName ? " ↳Sub" : ""}
                      </span>
                    ))
                  )}
                </div>
              </div>

              <div className="tac-file-fns">
                {group.ops.slice(0, 3).map((opItem, idx) => (
                  <div
                    key={`${opItem.fnName}:${idx}`}
                    className="tac-fn-line"
                    title={opItem.summary}
                  >
                    <OpPill op={opItem.op} />
                    <span className={`tac-op-fn${opItem.op === "delete" ? " is-strike" : ""}`}>
                      {opItem.fnName}()
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ))}
          {fileGroups.length > 3 ? (
            <div className="tac-op-more">+{fileGroups.length - 3} more edited files…</div>
          ) : null}
        </div>
      ) : null}

      <Handle type="source" position={Position.Bottom} isConnectable={false} className="sg-handle" />
    </div>
  );
});

/* ==========================================================================
   LEVEL 2: Zoomed-in Folder Function View
   ========================================================================== */

type BlueprintRole = "caller" | "added" | "modified" | "deleted" | "untouched" | "callee";

interface BlueprintFnData extends Record<string, unknown> {
  role: BlueprintRole;
  fnName: string;
  kindLabel: string;
  filePath: string;
  signature: string;
  summary: string;
  ownerLabels: string[];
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
    summary,
    ownerLabels,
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
      title={realNodeId ? "Click to open source code" : "New function planned by agent"}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} className="sg-handle" />

      <div className="tac-bp-top">
        {role === "added" ? (
          <span className="tac-op-tag is-add">+ New function</span>
        ) : role === "modified" ? (
          <span className="tac-op-tag is-mod">~ Edited function</span>
        ) : role === "deleted" ? (
          <span className="tac-op-tag is-del">− Deleted function</span>
        ) : role === "caller" ? (
          <span className="tac-bp-ext">Calls this</span>
        ) : role === "callee" ? (
          <span className="tac-bp-ext">Called by this</span>
        ) : (
          <span className="tac-bp-ext">Unchanged</span>
        )}

        {contested ? (
          <span className="tac-contested-badge">
            <AlertTriangle size={10} /> Conflict: {ownerLabels.join(" & ")}
          </span>
        ) : ownerLabels.length > 0 ? (
          <span className="tac-unit-chip" style={{ borderColor: `${unitColor}77`, color: unitColor }}>
            <span className="tac-unit-pulse" style={{ background: unitColor }} />
            {ownerLabels.join(", ")}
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

      {isChanged && summary ? (
        <div className="tac-bp-summary">{summary}</div>
      ) : (
        <div className="tac-bp-loc">{shortenPath(filePath, 30)}</div>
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

const mapNodeTypes = {
  folderCard: FolderMapCard,
  blueprintFn: BlueprintFnCard,
  blueprintHeader: BlueprintHeaderCard,
};

/* ==========================================================================
   Main Map Component
   ========================================================================== */

export interface AgentPlanGraphViewProps {
  map: MapPayload | null;
  mapLoading: boolean;
  onFocusNodeNeighborhood: (nodeId: string) => void;
  onOpenSymbolCode: (nodeId: string) => void;
  onShowProjectOverview: () => void;
}

function ProjectMapCanvas({
  map,
  mapLoading,
  onOpenSymbolCode,
  onShowProjectOverview,
}: AgentPlanGraphViewProps) {
  const ws = useAgentWorkspace();
  const conflicts = useMemo(() => computePathConflicts(ws.agents), [ws.agents]);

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
          label: sec === "." ? "root" : sec,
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
    return extraModules.length === 0 ? map : { ...map, modules: [...map.modules, ...extraModules] };
  }, [map, ws.mode, ws.agents, ws.prReview.sections]);

  /* ---------------- LEVEL 1: Whole-Project Map ---------------- */

  const projectMap = useMemo(() => {
    if (!augmentedMap || augmentedMap.modules.length === 0) {
      return { nodes: [] as FlowNode[], edges: [] as FlowEdge[], activeFolders: 0 };
    }
    const base = layoutMap(augmentedMap);

    // Build per-folder -> per-file grouped data so it's crystal clear who edits which file!
    const groupsByFolder = new Map<string, Map<string, FolderFileGroup>>();
    const riskByFolder = new Map<string, ReviewRiskLevel>();

    const ensureFileGroup = (folder: string, filePath: string): FolderFileGroup => {
      let fMap = groupsByFolder.get(folder);
      if (!fMap) {
        fMap = new Map();
        groupsByFolder.set(folder, fMap);
      }
      let grp = fMap.get(filePath);
      if (!grp) {
        grp = {
          filePath,
          fileName: basename(filePath),
          owners: [],
          contested: false,
          ops: [],
        };
        fMap.set(filePath, grp);
      }
      return grp;
    };

    if (ws.mode === "agents") {
      for (const ag of ws.agents) {
        for (const mod of ag.paths) {
          const folder = sectorForFilePath(mod.path);
          const grp = ensureFileGroup(folder, mod.path);
          if (!grp.owners.some((o) => o.id === ag.id)) {
            grp.owners.push({
              id: ag.id,
              shortLabel: ag.shortLabel,
              fullName: `${ag.shortLabel} · ${ag.name}`,
              color: ag.color,
              subAgentName: mod.subAgentName,
            });
          }
          if (conflicts.has(mod.path)) grp.contested = true;
          for (const op of mod.operations) {
            if (!grp.ops.some((x) => x.fnName === op.name && x.op === op.op)) {
              grp.ops.push({ op: op.op, fnName: op.name, summary: op.summary });
            }
          }
        }
      }
    } else {
      const riskRank: Record<ReviewRiskLevel, number> = { high: 3, medium: 2, low: 1 };
      for (const secObj of ws.prReview.sections) {
        const color =
          secObj.risk === "high" ? "#d98888" : secObj.risk === "medium" ? "#cfa76c" : "#8db58c";
        for (const mod of secObj.paths) {
          const folder = sectorForFilePath(mod.path);
          const curRisk = riskByFolder.get(folder);
          if (!curRisk || riskRank[secObj.risk] > riskRank[curRisk]) {
            riskByFolder.set(folder, secObj.risk);
          }
          const grp = ensureFileGroup(folder, mod.path);
          if (!grp.owners.some((o) => o.id === secObj.id)) {
            grp.owners.push({
              id: secObj.id,
              shortLabel: `${secObj.risk} risk`,
              fullName: secObj.title,
              color,
            });
          }
          for (const op of mod.operations) {
            grp.ops.push({ op: op.op, fnName: op.name, summary: op.summary });
          }
        }
      }
    }

    const byLayer = new Map<number, typeof base.boxes>();
    for (const b of base.boxes) {
      const list = byLayer.get(b.layer) ?? [];
      list.push(b);
      byLayer.set(b.layer, list);
    }
    const sortedLayers = Array.from(byLayer.keys()).sort((a, b) => a - b);

    const nodes: FolderMapFlowNode[] = [];
    const focusedId = ws.mode === "agents" ? ws.selectedAgentId : ws.selectedReviewSectionId;

    const H_SPACE = 48;
    const V_SPACE = 68;
    let yCursor = 18;
    let activeFolders = 0;

    const maxCols = Math.max(1, ...sortedLayers.map((l) => byLayer.get(l)?.length ?? 1));
    const maxRowWidth = maxCols * FOLDER_W + (maxCols - 1) * H_SPACE;

    for (const layerIdx of sortedLayers) {
      const rowBoxes = byLayer.get(layerIdx) ?? [];
      const rowW = rowBoxes.length * FOLDER_W + Math.max(0, rowBoxes.length - 1) * H_SPACE;
      let xCursor = (maxRowWidth - rowW) / 2;
      let rowMaxH = 58;

      for (const b of rowBoxes) {
        const folderPath = b.module.path;
        const fileGroups = Array.from(groupsByFolder.get(folderPath)?.values() ?? []);
        if (fileGroups.length > 0) activeFolders += 1;

        const contested = fileGroups.some((g) => g.contested);
        const matchesFocus =
          !focusedId || fileGroups.some((g) => g.owners.some((o) => o.id === focusedId));
        const dimmed = Boolean(focusedId) && !matchesFocus;
        const spotlighted = Boolean(focusedId) && matchesFocus && fileGroups.length > 0;

        const focusedOwner = focusedId
          ? fileGroups.flatMap((g) => g.owners).find((o) => o.id === focusedId)
          : fileGroups[0]?.owners[0];
        const risk = riskByFolder.get(folderPath);
        const primaryColor =
          focusedOwner?.color ??
          (risk === "high" ? "#d98888" : risk === "medium" ? "#cfa76c" : "#78afa7");

        const h = computeFolderCardHeight(fileGroups);
        rowMaxH = Math.max(rowMaxH, h);

        nodes.push({
          id: b.module.id,
          type: "folderCard",
          position: { x: xCursor, y: yCursor },
          data: {
            module: b.module,
            fileGroups,
            contested,
            dimmed,
            spotlighted,
            primaryColor,
          },
          draggable: false,
          selectable: false,
          width: FOLDER_W,
          height: h,
          measured: { width: FOLDER_W, height: h },
        });
        xCursor += FOLDER_W + H_SPACE;
      }
      yCursor += rowMaxH + V_SPACE;
    }

    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const edges: FlowEdge[] = [];
    for (const e of base.edges) {
      const srcNode = nodeById.get(e.from.module.id);
      const tgtNode = nodeById.get(e.to.module.id);
      if (!srcNode || !tgtNode) continue;

      const srcActive = srcNode.data.fileGroups.length > 0 && !srcNode.data.dimmed;
      const tgtActive = tgtNode.data.fileGroups.length > 0 && !tgtNode.data.dimmed;
      const hot = srcActive || tgtActive;
      const stroke = srcActive ? srcNode.data.primaryColor : e.color;

      edges.push({
        id: e.key,
        source: srcNode.id,
        target: tgtNode.id,
        type: "default",
        animated: hot,
        style: {
          stroke,
          strokeWidth: hot ? 1.8 : 1.1,
          opacity: hot ? 0.85 : 0.22,
        },
        markerEnd: { type: MarkerType.ArrowClosed, color: stroke, width: 14, height: 14 },
      });
    }

    return { nodes, edges, activeFolders };
  }, [augmentedMap, ws.mode, ws.agents, ws.prReview.sections, ws.selectedAgentId, ws.selectedReviewSectionId, conflicts]);

  /* ---------------- LEVEL 2: Zoomed-in Folder Function View ---------------- */

  const enlargedPath = ws.enlargedSectorPath;
  const [bpLoading, setBpLoading] = useState(false);
  const [bpGraph, setBpGraph] = useState<{ nodes: FlowNode[]; edges: FlowEdge[] }>({
    nodes: [],
    edges: [],
  });

  useEffect(() => {
    if (!enlargedPath || !augmentedMap) return;
    let alive = true;
    setBpLoading(true);

    async function loadZoomedFolder(secPath: string) {
      try {
        const mod = augmentedMap?.modules.find((m) => m.path === secPath);
        const filePaths = new Set<string>((mod?.files ?? []).map((f) => f.path));

        interface PlannedItem {
          filePath: string;
          op: SymbolOperation;
          ownerLabels: string[];
          color: string;
          contested: boolean;
        }
        const plannedOps: PlannedItem[] = [];

        if (ws.mode === "agents") {
          for (const ag of ws.agents) {
            for (const p of ag.paths) {
              if (sectorForFilePath(p.path) !== secPath) continue;
              filePaths.add(p.path);
              const overlap = conflicts.get(p.path) ?? [];
              const tag = p.subAgentName ? `${ag.shortLabel} (${p.subAgentName})` : `${ag.shortLabel} · ${ag.name}`;
              for (const op of p.operations) {
                const dup = plannedOps.find((x) => x.filePath === p.path && x.op.name === op.name);
                if (dup) {
                  if (!dup.ownerLabels.includes(ag.shortLabel)) dup.ownerLabels.push(ag.shortLabel);
                  dup.contested = true;
                } else {
                  plannedOps.push({
                    filePath: p.path,
                    op,
                    ownerLabels: overlap.length > 1 ? overlap.map((o) => o.shortLabel) : [tag],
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
                  ownerLabels: [`${secObj.risk} risk`],
                  color,
                  contested: false,
                });
              }
            }
          }
        }

        const realSymbols = new Map<string, NodeDetail>();
        for (const fp of filePaths) {
          const fid = await resolveFileNodeId(fp).catch(() => null);
          if (!fid) continue;
          const fDetail = await fetchNodeDetail(fid).catch(() => null);
          if (!fDetail) continue;
          for (const c of fDetail.outgoing.filter((r) => r.edge.kind === "contains")) {
            const symDetail = await fetchNodeDetail(c.node.id).catch(() => null);
            if (!symDetail) continue;
            realSymbols.set(symDetail.node.id, symDetail);
            if (symDetail.node.kind === "class") {
              for (const m of symDetail.outgoing.filter((r) => r.edge.kind === "contains")) {
                const mDetail = await fetchNodeDetail(m.node.id).catch(() => null);
                if (mDetail) realSymbols.set(mDetail.node.id, mDetail);
              }
            }
          }
        }

        const matchedIds = new Set<string>();
        interface CardSpec {
          id: string;
          data: BlueprintFnData;
          detail: NodeDetail | null;
        }
        const centerSpecs: CardSpec[] = [];

        for (const item of plannedOps) {
          let matched: NodeDetail | null = null;
          for (const d of realSymbols.values()) {
            if (
              d.node.filePath === item.filePath &&
              (d.node.name === item.op.name || d.node.qualifiedName === item.op.name)
            ) {
              matched = d;
              matchedIds.add(d.node.id);
              break;
            }
          }
          const role: BlueprintRole =
            item.op.op === "add" ? "added" : item.op.op === "delete" ? "deleted" : "modified";
          centerSpecs.push({
            id: matched ? matched.node.id : `planned:${item.filePath}:${item.op.name}`,
            detail: matched,
            data: {
              role,
              fnName: item.op.name,
              kindLabel: item.op.kind,
              filePath: item.filePath,
              signature: item.op.signature,
              summary: item.op.summary,
              ownerLabels: item.ownerLabels,
              unitColor: item.color,
              contested: item.contested,
              realNodeId: matched ? matched.node.id : null,
            },
          });
        }

        let untouchedAdded = 0;
        for (const d of realSymbols.values()) {
          if (matchedIds.has(d.node.id)) continue;
          if (d.node.kind === "constant" || d.node.kind === "variable") continue;
          if (untouchedAdded >= 4) break;
          untouchedAdded += 1;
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
              ownerLabels: [],
              unitColor: "#59564b",
              contested: false,
              realNodeId: d.node.id,
            },
          });
        }

        const sectorIds = new Set(centerSpecs.map((c) => c.id));
        const extCallers = new Map<string, NodeRef>();
        const extCallees = new Map<string, NodeRef>();
        const rawEdges: Array<{ source: string; target: string; kind: EdgeKind; hot: boolean }> = [];
        const seen = new Set<string>();

        for (const c of centerSpecs) {
          if (!c.detail) continue;
          const hot = c.data.role !== "untouched";
          for (const inc of c.detail.incoming) {
            if (inc.edge.kind === "contains" || inc.edge.kind === "exports" || inc.node.kind === "file") continue;
            if (!sectorIds.has(inc.node.id) && extCallers.size < 6) extCallers.set(inc.node.id, inc.node);
            const k = `${inc.node.id}->${c.id}`;
            if (!seen.has(k)) {
              seen.add(k);
              rawEdges.push({ source: inc.node.id, target: c.id, kind: inc.edge.kind, hot });
            }
          }
          for (const out of c.detail.outgoing) {
            if (out.edge.kind === "contains" || out.edge.kind === "exports" || out.node.kind === "file") continue;
            if (!sectorIds.has(out.node.id) && !extCallers.has(out.node.id) && extCallees.size < 6) {
              extCallees.set(out.node.id, out.node);
            }
            const k = `${c.id}->${out.node.id}`;
            if (!seen.has(k)) {
              seen.add(k);
              rawEdges.push({ source: c.id, target: out.node.id, kind: out.edge.kind, hot });
            }
          }
        }

        for (const added of centerSpecs.filter((c) => c.data.role === "added" && !c.detail)) {
          const sib = centerSpecs.find(
            (c) => c.id !== added.id && c.data.filePath === added.data.filePath && c.data.role === "modified",
          );
          if (sib) rawEdges.push({ source: sib.id, target: added.id, kind: "calls", hot: true });
        }

        const EXT_W = 236;
        const EXT_H = 70;
        const CENTER_W = 324;
        const H_CHANGED = 96;
        const H_QUIET = 70;
        const GX = 86;
        const GY = 14;

        const callersList = Array.from(extCallers.values());
        const calleesList = Array.from(extCallees.values());

        const centerTotalH = centerSpecs.reduce(
          (sum, c, idx) => sum + (c.data.role === "untouched" ? H_QUIET : H_CHANGED) + (idx > 0 ? GY : 0),
          0,
        );
        const callerH = callersList.length * EXT_H + Math.max(0, callersList.length - 1) * GY;
        const calleeH = calleesList.length * EXT_H + Math.max(0, calleesList.length - 1) * GY;
        const midY = Math.max(centerTotalH, callerH, calleeH, 220) / 2 + 58;

        const nodes: FlowNode[] = [];
        const placed = new Set<string>();
        const x0 = 0;
        const x1 = EXT_W + GX;
        const x2 = EXT_W + GX + CENTER_W + GX;

        nodes.push(
          {
            id: "bp-in",
            type: "blueprintHeader",
            position: { x: x0, y: 0 },
            data: { title: `Callers (${callersList.length})`, subtitle: "Upstream functions" },
            draggable: false,
            selectable: false,
            width: EXT_W,
            height: 40,
          },
          {
            id: "bp-mid",
            type: "blueprintHeader",
            position: { x: x1, y: 0 },
            data: { title: `Functions in ${secPath}`, subtitle: "Click any function to read code", accent: true },
            draggable: false,
            selectable: false,
            width: CENTER_W,
            height: 40,
          },
          {
            id: "bp-out",
            type: "blueprintHeader",
            position: { x: x2, y: 0 },
            data: { title: `Dependencies (${calleesList.length})`, subtitle: "Functions called" },
            draggable: false,
            selectable: false,
            width: EXT_W,
            height: 40,
          },
        );

        let yIn = midY - callerH / 2;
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
              signature: "",
              summary: "",
              ownerLabels: [],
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
          yIn += EXT_H + GY;
        }

        let yMid = midY - centerTotalH / 2;
        for (const c of centerSpecs) {
          const h = c.data.role === "untouched" ? H_QUIET : H_CHANGED;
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
          yMid += h + GY;
        }

        let yOut = midY - calleeH / 2;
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
              signature: "",
              summary: "",
              ownerLabels: [],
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
          yOut += EXT_H + GY;
        }

        const edges: FlowEdge[] = [];
        for (const e of rawEdges) {
          if (!placed.has(e.source) || !placed.has(e.target)) continue;
          const isNew = e.target.startsWith("planned:");
          const color = isNew ? "#8db58c" : edgeColor(e.kind);
          edges.push({
            id: `bp:${e.source}->${e.target}`,
            source: e.source,
            target: e.target,
            type: "default",
            animated: e.hot,
            label: isNew ? "new call" : edgeLabel(e.kind),
            style: {
              stroke: color,
              strokeWidth: e.hot ? 1.8 : 1.1,
              strokeDasharray: isNew ? "5 4" : undefined,
              opacity: e.hot ? 0.9 : 0.35,
            },
            labelStyle: { fill: color, fontFamily: "var(--font-mono)", fontSize: 9.5 },
            labelBgStyle: { fill: "#16150f", fillOpacity: 0.9 },
            labelBgPadding: [4, 2],
            markerEnd: { type: MarkerType.ArrowClosed, color, width: 14, height: 14 },
          });
        }

        if (alive) setBpGraph({ nodes, edges });
      } finally {
        if (alive) setBpLoading(false);
      }
    }

    void loadZoomedFolder(enlargedPath);
    return () => {
      alive = false;
    };
  }, [enlargedPath, augmentedMap, ws.mode, ws.agents, ws.prReview.sections, conflicts]);

  const handleNodeClick: NodeMouseHandler = useCallback(
    (_ev, node) => {
      if (node.type === "folderCard") {
        const d = node.data as FolderMapCardData;
        setEnlargedSector(d.module.path);
      } else if (node.type === "blueprintFn") {
        const d = node.data as BlueprintFnData;
        if (d.realNodeId) onOpenSymbolCode(d.realNodeId);
      }
    },
    [onOpenSymbolCode],
  );

  const isZoomed = Boolean(enlargedPath);
  const activeNodes = isZoomed ? bpGraph.nodes : projectMap.nodes;
  const activeEdges = isZoomed ? bpGraph.edges : projectMap.edges;
  const layoutKey = isZoomed
    ? `zoom|${enlargedPath}|${ws.mode}|${bpGraph.nodes.length}`
    : `map|${ws.mode}|${ws.selectedAgentId ?? "all"}|${ws.selectedReviewSectionId ?? "all"}|${projectMap.nodes.length}`;

  return (
    <div className="graph-view tac-map-view">
      {/* Concise, Single-Row Top Bar */}
      <div className="tac-hud-docked">
        {!isZoomed ? (
          <div className="graph-toolbar-row">
            <span className="apg-live-badge">
              {ws.mode === "agents" ? "Project Map" : "PR Review Map"}
            </span>

            {ws.mode === "agents" ? (
              <div className="seg" role="group" aria-label="Filter map by agent">
                <button
                  type="button"
                  className={`seg-btn apg-seg-btn${ws.selectedAgentId === null ? " is-active" : ""}`}
                  onClick={() => selectWatchedAgent(null)}
                >
                  All Agents ({ws.agents.length})
                </button>
                {ws.agents.map((ag) => (
                  <button
                    key={ag.id}
                    type="button"
                    className={`seg-btn apg-seg-btn${ws.selectedAgentId === ag.id ? " is-active" : ""}`}
                    onClick={() =>
                      selectWatchedAgent(ws.selectedAgentId === ag.id ? null : ag.id)
                    }
                  >
                    <span className="apg-agent-dot" style={{ background: ag.color }} />
                    {ag.shortLabel} · {ag.name}
                  </button>
                ))}
              </div>
            ) : (
              <div className="seg" role="group" aria-label="Filter map by PR step">
                <button
                  type="button"
                  className={`seg-btn apg-seg-btn${ws.selectedReviewSectionId === null ? " is-active" : ""}`}
                  onClick={() => selectReviewSection(null)}
                >
                  All Steps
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
                    {sec.shortLabel} ({sec.risk})
                  </button>
                ))}
              </div>
            )}

            <button
              type="button"
              className="btn btn-quiet btn-sm"
              style={{ marginLeft: "auto" }}
              onClick={onShowProjectOverview}
            >
              <LayoutGrid size={12} /> Stats
            </button>
          </div>
        ) : (
          <div className="graph-toolbar-row">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => setEnlargedSector(null)}
            >
              <ArrowLeft size={12} /> Back to Project Map
            </button>
            <span className="apg-live-badge">{enlargedPath}</span>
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
        )}
      </div>

      <div className="tac-canvas-wrap">
        {mapLoading && !augmentedMap ? (
          <div className="view-state">
            <LoaderCircle size={18} className="spin" />
            <div className="view-state-title">Loading project map…</div>
          </div>
        ) : isZoomed && bpLoading && bpGraph.nodes.length === 0 ? (
          <div className="view-state">
            <LoaderCircle size={18} className="spin" />
            <div className="view-state-title">Opening {enlargedPath}…</div>
          </div>
        ) : (
          <ReactFlow
            nodes={activeNodes}
            edges={activeEdges}
            nodeTypes={mapNodeTypes}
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
                if (n.type === "folderCard") {
                  const d = n.data as FolderMapCardData;
                  if (d.contested) return "#cfa76c";
                  if (d.fileGroups.length > 0) return d.primaryColor;
                  return "#2b2921";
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
          {!isZoomed ? (
            "Click any folder on the map to zoom in and see its exact functions"
          ) : (
            <>
              Click any function to open its code{" "}
              <Code2 size={11} style={{ verticalAlign: "middle", marginLeft: 3 }} />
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
      <ProjectMapCanvas {...props} />
    </ReactFlowProvider>
  );
}
