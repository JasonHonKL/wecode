import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  Background,
  BackgroundVariant,
  Handle,
  Position,
  ReactFlow,
  ReactFlowProvider,
  applyNodeChanges,
  getSmoothStepPath,
  useReactFlow,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeChange,
  type NodeProps,
  type OnNodeDrag,
} from "@xyflow/react";
import {
  Check,
  Code2,
  Compass,
  Maximize2,
  Minus,
  Plus,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import { useResolvedTheme } from "../../lib/appSettings";
import {
  LEARN_LEVELS,
  firstIncompleteItem,
  getCustomModuleState,
  getItemState,
  levelProgress,
  type LearnItemKind,
  type LearnItemState,
} from "../../lib/learnPlan";
import {
  clearMapPositions,
  loadMapPositions,
  saveMapPositions,
  type CustomLearnModule,
  type LabProgressMap,
  type MapPositions,
  type RoadmapState,
} from "../../lib/learnProgress";
import { useI18n } from "../../i18n";
import { useReducedMotion } from "./useReducedMotion";

const NODE_W = 232;
const LANE_PAD = 10;
const LANE_W = NODE_W + LANE_PAD * 2;
const COL_STEP = 276;
const ITEM_START_Y = 136;
const ITEM_STEP = 100;
const ITEM_TAIL = 100;
const ITEM_NODE_H = 88;
const LANE_HEAD_H = 112;
const EXTEND_NODE_H = 72;
const CUSTOM_LANE_INDEX = 3;
const EXTEND_NODE_ID = "custom-extend";

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

function nodeBox(node: LearnMapFlowNode): Box | null {
  if (node.type === "learnLaneBg") return null;
  const w = node.measured?.width ?? NODE_W;
  const fallback =
    node.type === "learnLane" || node.type === "learnCustomLane"
      ? LANE_HEAD_H
      : node.type === "learnCustomExtend"
        ? EXTEND_NODE_H
        : ITEM_NODE_H;
  const h = node.measured?.height ?? fallback;
  return { x: node.position.x, y: node.position.y, w, h };
}

function boxesOverlap(a: Box, b: Box): boolean {
  return (
    a.x < b.x + b.w + 8 && a.x + a.w + 8 > b.x && a.y < b.y + b.h + 6 && a.y + a.h + 6 > b.y
  );
}

/**
 * Keeps a dropped card where it is unless it overlaps another card or lane
 * header; overlapping drops snap to the nearest free lane slot so the tidy
 * column layout (and non-crossing vertical edges) is preserved.
 */
function resolveDropPosition(
  nodes: LearnMapFlowNode[],
  draggedId: string,
  raw: { x: number; y: number },
  customCount: number,
): { x: number; y: number } {
  const others: Box[] = [];
  for (const node of nodes) {
    if (node.id === draggedId) continue;
    const box = nodeBox(node);
    if (box) others.push(box);
  }
  const dragged = nodes.find((node) => node.id === draggedId);
  const draggedW = dragged?.measured?.width ?? NODE_W;
  const fallbackH =
    dragged?.type === "learnLane" || dragged?.type === "learnCustomLane"
      ? LANE_HEAD_H
      : dragged?.type === "learnCustomExtend"
        ? EXTEND_NODE_H
        : ITEM_NODE_H;
  const draggedH = dragged?.measured?.height ?? fallbackH;
  const fits = (pos: { x: number; y: number }) =>
    !others.some((other) => boxesOverlap({ x: pos.x, y: pos.y, w: draggedW, h: draggedH }, other));
  if (fits(raw)) return raw;
  const slotCounts = [
    ...LEARN_LEVELS.map((level) => level.items.length),
    customCount,
  ];
  let best: { x: number; y: number } | null = null;
  let bestDist = Infinity;
  slotCounts.forEach((count, laneIndex) => {
    const x = laneIndex * COL_STEP;
    for (let slot = 0; slot < count; slot++) {
      const pos = { x, y: ITEM_START_Y + slot * ITEM_STEP };
      const dist = (pos.x - raw.x) ** 2 + (pos.y - raw.y) ** 2;
      if (dist >= bestDist) continue;
      if (!fits(pos)) continue;
      best = pos;
      bestDist = dist;
    }
  });
  return best ?? raw;
}

interface LearnItemNodeData extends Record<string, unknown> {
  itemId: string;
  kind: LearnItemKind;
  title: string;
  minutes: number;
  levelId: number;
  state: LearnItemState;
  isCurrent: boolean;
}

type LearnItemFlowNode = Node<LearnItemNodeData, "learnItem">;

interface LearnCustomNodeData extends Record<string, unknown> {
  moduleId: string;
  title: string;
  minutes: number;
  state: LearnItemState;
  isCurrent: boolean;
}

type LearnCustomFlowNode = Node<LearnCustomNodeData, "learnCustom">;

interface LearnLaneNodeData extends Record<string, unknown> {
  levelId: number;
  title: string;
  minutes: number;
  done: number;
  total: number;
  complete: boolean;
}

type LearnLaneFlowNode = Node<LearnLaneNodeData, "learnLane">;

interface LearnCustomLaneData extends Record<string, unknown> {
  count: number;
  done: number;
}

type LearnCustomLaneFlowNode = Node<LearnCustomLaneData, "learnCustomLane">;

interface LearnLaneBgNodeData extends Record<string, unknown> {
  height: number;
  tone: string;
}

type LearnLaneBgFlowNode = Node<LearnLaneBgNodeData, "learnLaneBg">;

type LearnExtendFlowNode = Node<Record<string, never>, "learnCustomExtend">;

type LearnMapFlowNode =
  | LearnItemFlowNode
  | LearnCustomFlowNode
  | LearnLaneFlowNode
  | LearnCustomLaneFlowNode
  | LearnLaneBgFlowNode
  | LearnExtendFlowNode;

type EdgeState = "done" | "active" | "pending";

interface LearnMapEdgeData extends Record<string, unknown> {
  state: EdgeState;
}

type LearnMapEdgeType = Edge<LearnMapEdgeData, "learnEdge">;

const LearnMapContext = createContext<{
  openLevel: (levelId: number) => void;
  openComposer: () => void;
}>({
  openLevel: () => {},
  openComposer: () => {},
});

const LearnItemNode = memo(function LearnItemNode({ data }: NodeProps<LearnItemFlowNode>) {
  const { t } = useI18n();
  const { kind, title, minutes, levelId, state, isCurrent } = data;
  return (
    <div
      className={`learn-map-node is-${kind} is-${state} is-level-${levelId}${isCurrent ? " is-current" : ""}`}
    >
      <Handle
        type="target"
        position={Position.Top}
        id="top"
        className="learn-map-handle"
        isConnectable={false}
      />
      <Handle
        type="target"
        position={Position.Left}
        id="left"
        className="learn-map-handle"
        isConnectable={false}
      />
      <div className="learn-map-node-top">
        <span className="learn-map-kind">
          {kind === "lab" ? (
            <Code2 size={11} aria-hidden="true" />
          ) : (
            <Compass size={11} aria-hidden="true" />
          )}
          {kind === "lab" ? t("Code lab") : t("Explore")}
        </span>
        <span className="learn-map-mins">{t("~{n} min", { n: minutes })}</span>
      </div>
      <div className="learn-map-title" title={t(title)}>
        {t(title)}
      </div>
      <div className="learn-map-status">
        {state === "done" ? (
          <>
            <Check size={12} aria-hidden="true" /> {t("Done ✓")}
          </>
        ) : isCurrent ? (
          <>
            <span className="learn-map-pulse" aria-hidden="true" /> {t("Current")}
          </>
        ) : state === "in_progress" ? (
          t("In progress")
        ) : (
          t("Not started")
        )}
      </div>
      <Handle
        type="source"
        position={Position.Bottom}
        id="bottom"
        className="learn-map-handle"
        isConnectable={false}
      />
      <Handle
        type="source"
        position={Position.Right}
        id="right"
        className="learn-map-handle"
        isConnectable={false}
      />
    </div>
  );
});

const LearnCustomNode = memo(function LearnCustomNode({ data }: NodeProps<LearnCustomFlowNode>) {
  const { t } = useI18n();
  const { title, minutes, state, isCurrent } = data;
  return (
    <div
      className={`learn-map-node is-custom is-${state}${isCurrent ? " is-current" : ""}`}
    >
      <Handle
        type="target"
        position={Position.Top}
        id="top"
        className="learn-map-handle"
        isConnectable={false}
      />
      <Handle
        type="target"
        position={Position.Left}
        id="left"
        className="learn-map-handle"
        isConnectable={false}
      />
      <div className="learn-map-node-top">
        <span className="learn-map-kind">
          <Sparkles size={11} aria-hidden="true" /> {t("Agent-made")}
        </span>
        <span className="learn-map-mins">{t("~{n} min", { n: minutes })}</span>
      </div>
      <div className="learn-map-title" title={title}>
        {title}
      </div>
      <div className="learn-map-status">
        {state === "done" ? (
          <>
            <Check size={12} aria-hidden="true" /> {t("Done ✓")}
          </>
        ) : isCurrent ? (
          <>
            <span className="learn-map-pulse" aria-hidden="true" /> {t("Current")}
          </>
        ) : state === "in_progress" ? (
          t("In progress")
        ) : (
          t("Not started")
        )}
      </div>
      <Handle
        type="source"
        position={Position.Bottom}
        id="bottom"
        className="learn-map-handle"
        isConnectable={false}
      />
    </div>
  );
});

const LearnLaneNode = memo(function LearnLaneNode({ data }: NodeProps<LearnLaneFlowNode>) {
  const { t } = useI18n();
  const { openLevel } = useContext(LearnMapContext);
  const { levelId, title, minutes, done, total, complete } = data;
  return (
    <div className={`learn-map-lane-head is-level-${levelId}${complete ? " is-complete" : ""}`}>
      <div className="learn-map-lane-top">
        <span className="learn-map-lane-num">{t("Level {n}", { n: levelId })}</span>
        <span className="learn-map-lane-meta">
          {complete ? (
            <>
              <Check size={11} aria-hidden="true" /> {t("Completed ✓")}
            </>
          ) : (
            t("~{n} min", { n: minutes })
          )}
        </span>
      </div>
      <div className="learn-map-lane-title" title={t(title)}>
        {t(title)}
      </div>
      <div className="learn-map-lane-bar" aria-hidden="true">
        <span style={{ width: `${Math.round((done / Math.max(1, total)) * 100)}%` }} />
      </div>
      <div className="learn-map-lane-bottom">
        <span>{t("{done} of {total} done", { done, total })}</span>
        <button
          type="button"
          className="learn-map-lane-open nodrag nopan"
          onClick={(event) => {
            event.stopPropagation();
            openLevel(levelId);
          }}
        >
          {t("Open level →")}
        </button>
      </div>
    </div>
  );
});

const LearnCustomLaneNode = memo(function LearnCustomLaneNode({
  data,
}: NodeProps<LearnCustomLaneFlowNode>) {
  const { t } = useI18n();
  const { openComposer } = useContext(LearnMapContext);
  const { count, done } = data;
  const complete = count > 0 && done >= count;
  const laneTitle =
    count > 0
      ? count === 1
        ? t("1 agent-made lesson")
        : t("{n} agent-made lessons", { n: count })
      : t("Made with your agent");
  return (
    <div className={`learn-map-lane-head is-custom${complete ? " is-complete" : ""}`}>
      <div className="learn-map-lane-top">
        <span className="learn-map-lane-num">
          <Sparkles size={11} aria-hidden="true" /> {t("Your lessons")}
        </span>
        <span className="learn-map-lane-meta">{t("Agent-made")}</span>
      </div>
      <div className="learn-map-lane-title" title={laneTitle}>
        {laneTitle}
      </div>
      <div className="learn-map-lane-bar" aria-hidden="true">
        <span style={{ width: `${count > 0 ? Math.round((done / count) * 100) : 0}%` }} />
      </div>
      <div className="learn-map-lane-bottom">
        <span>
          {count > 0 ? t("{done} of {total} done", { done, total: count }) : t("Add a topic")}
        </span>
        <button
          type="button"
          className="learn-map-lane-open nodrag nopan"
          onClick={(event) => {
            event.stopPropagation();
            openComposer();
          }}
          title={t("Extend with agent")}
        >
          {t("Extend →")}
        </button>
      </div>
    </div>
  );
});

const LearnLaneBgNode = memo(function LearnLaneBgNode({ data }: NodeProps<LearnLaneBgFlowNode>) {
  return (
    <div
      className={`learn-map-lane-bg tone-${data.tone}`}
      style={{ height: data.height }}
    />
  );
});

const LearnExtendNode = memo(function LearnExtendNode(_props: NodeProps<LearnExtendFlowNode>) {
  const { t } = useI18n();
  return (
    <div className="learn-map-extend-node">
      <span className="learn-map-extend-icon" aria-hidden="true">
        <Sparkles size={14} />
      </span>
      <span className="learn-map-extend-copy">
        <span className="learn-map-extend-title">+ {t("Extend with agent")}</span>
        <span className="learn-map-extend-sub">{t("New lesson or lab")}</span>
      </span>
    </div>
  );
});

function LearnMapEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
}: EdgeProps<LearnMapEdgeType>) {
  const [path] = getSmoothStepPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
    borderRadius: 16,
    offset: 18,
  });
  const state: EdgeState = data?.state ?? "pending";
  const markerId = `learn-map-arr-${state}`;
  return (
    <>
      <defs>
        <marker
          id={markerId}
          className={`learn-marker learn-marker--${state === "pending" ? "idle" : "active"}`}
          viewBox="0 0 8 8"
          refX="6.4"
          refY="4"
          markerWidth="7"
          markerHeight="7"
          markerUnits="userSpaceOnUse"
          orient="auto"
        >
          <path className="learn-arr-head" d="M0 0.8 L7.4 4 L0 7.2 Z" />
        </marker>
      </defs>
      <path
        id={id}
        d={path}
        className={`learn-map-edge is-${state}`}
        markerEnd={`url(#${markerId})`}
        fill="none"
      />
    </>
  );
}

const LEARN_NODE_TYPES = {
  learnItem: LearnItemNode,
  learnCustom: LearnCustomNode,
  learnLane: LearnLaneNode,
  learnCustomLane: LearnCustomLaneNode,
  learnLaneBg: LearnLaneBgNode,
  learnCustomExtend: LearnExtendNode,
};

const LEARN_EDGE_TYPES = {
  learnEdge: LearnMapEdge,
};

function laneHeight(rowCount: number): number {
  return LANE_PAD * 2 + ITEM_START_Y + Math.max(0, rowCount - 1) * ITEM_STEP + ITEM_TAIL;
}

function buildNodes(
  roadmap: Pick<RoadmapState, "done">,
  labProgress: LabProgressMap,
  customModules: CustomLearnModule[],
  customDone: string[],
  overrides: MapPositions,
): LearnMapFlowNode[] {
  const current = firstIncompleteItem(roadmap, labProgress);
  const nodes: LearnMapFlowNode[] = [];

  LEARN_LEVELS.forEach((level, levelIndex) => {
    const colX = levelIndex * COL_STEP;
    const progress = levelProgress(level, roadmap, labProgress);
    const height = laneHeight(level.items.length);
    nodes.push({
      id: `lane-bg-${level.id}`,
      type: "learnLaneBg",
      position: { x: colX - LANE_PAD, y: -LANE_PAD },
      data: { height, tone: `level-${level.id}` },
      draggable: false,
      selectable: false,
      connectable: false,
      focusable: false,
      style: { width: LANE_W, height },
    });
    nodes.push({
      id: `lane-head-${level.id}`,
      type: "learnLane",
      position: { x: colX, y: 0 },
      data: {
        levelId: level.id,
        title: level.title,
        minutes: level.minutes,
        done: progress.done,
        total: progress.total,
        complete: progress.complete,
      },
      draggable: false,
      selectable: false,
      connectable: false,
      focusable: false,
      style: { width: NODE_W },
    });
    level.items.forEach((item, itemIndex) => {
      const base = { x: colX, y: ITEM_START_Y + itemIndex * ITEM_STEP };
      const position = overrides[item.id] ?? base;
      nodes.push({
        id: item.id,
        type: "learnItem",
        position,
        data: {
          itemId: item.id,
          kind: item.kind,
          title: item.title,
          minutes: item.minutes,
          levelId: level.id,
          state: getItemState(item, roadmap, labProgress),
          isCurrent: current?.id === item.id,
        },
        draggable: true,
        selectable: false,
        connectable: false,
        style: { width: NODE_W },
      });
    });
  });

  // Fourth lane: agent-made lessons + the dashed "Extend with agent" card.
  const colX = CUSTOM_LANE_INDEX * COL_STEP;
  const customDoneCount = customModules.filter(
    (module) => getCustomModuleState(module, labProgress, customDone) === "done",
  ).length;
  const currentCustom =
    customModules.find(
      (module) => getCustomModuleState(module, labProgress, customDone) !== "done",
    ) ?? null;
  const rows = customModules.length + 1;
  const height = laneHeight(rows);
  nodes.push({
    id: "lane-bg-custom",
    type: "learnLaneBg",
    position: { x: colX - LANE_PAD, y: -LANE_PAD },
    data: { height, tone: "custom" },
    draggable: false,
    selectable: false,
    connectable: false,
    focusable: false,
    style: { width: LANE_W, height },
  });
  nodes.push({
    id: "lane-head-custom",
    type: "learnCustomLane",
    position: { x: colX, y: 0 },
    data: { count: customModules.length, done: customDoneCount },
    draggable: false,
    selectable: false,
    connectable: false,
    focusable: false,
    style: { width: NODE_W },
  });
  customModules.forEach((module, index) => {
    const base = { x: colX, y: ITEM_START_Y + index * ITEM_STEP };
    const position = overrides[module.id] ?? base;
    nodes.push({
      id: module.id,
      type: "learnCustom",
      position,
      data: {
        moduleId: module.id,
        title: module.title,
        minutes: module.minutes,
        state: getCustomModuleState(module, labProgress, customDone),
        isCurrent: currentCustom?.id === module.id,
      },
      draggable: true,
      selectable: false,
      connectable: false,
      style: { width: NODE_W },
    });
  });
  nodes.push({
    id: EXTEND_NODE_ID,
    type: "learnCustomExtend",
    position:
      overrides[EXTEND_NODE_ID] ?? {
        x: colX,
        y: ITEM_START_Y + customModules.length * ITEM_STEP,
      },
    data: {} as Record<string, never>,
    draggable: false,
    selectable: false,
    connectable: false,
    focusable: false,
    style: { width: NODE_W },
  });

  return nodes;
}

function buildEdges(
  roadmap: Pick<RoadmapState, "done">,
  labProgress: LabProgressMap,
  customModules: CustomLearnModule[],
  customDone: string[],
): LearnMapEdgeType[] {
  const edges: LearnMapEdgeType[] = [];
  const stateFor = (srcDone: boolean, tgtDone: boolean): EdgeState => {
    if (!srcDone) return "pending";
    return tgtDone ? "done" : "active";
  };
  const itemDone = (itemId: string) => {
    for (const level of LEARN_LEVELS) {
      const item = level.items.find((entry) => entry.id === itemId);
      if (item) return getItemState(item, roadmap, labProgress) === "done";
    }
    return false;
  };
  for (let li = 0; li < LEARN_LEVELS.length; li++) {
    const level = LEARN_LEVELS[li];
    for (let i = 1; i < level.items.length; i++) {
      const source = level.items[i - 1];
      const target = level.items[i];
      edges.push({
        id: `edge-${source.id}-${target.id}`,
        source: source.id,
        target: target.id,
        sourceHandle: "bottom",
        targetHandle: "top",
        type: "learnEdge",
        data: { state: stateFor(itemDone(source.id), itemDone(target.id)) },
        selectable: false,
        focusable: false,
      });
    }
    if (li > 0) {
      const prev = LEARN_LEVELS[li - 1];
      const source = prev.items[prev.items.length - 1];
      const target = level.items[0];
      if (source && target) {
        edges.push({
          id: `edge-${source.id}-${target.id}`,
          source: source.id,
          target: target.id,
          sourceHandle: "right",
          targetHandle: "left",
          type: "learnEdge",
          data: { state: stateFor(itemDone(source.id), itemDone(target.id)) },
          selectable: false,
          focusable: false,
        });
      }
    }
  }
  for (let i = 1; i < customModules.length; i++) {
    const source = customModules[i - 1];
    const target = customModules[i];
    const srcDone = getCustomModuleState(source, labProgress, customDone) === "done";
    const tgtDone = getCustomModuleState(target, labProgress, customDone) === "done";
    edges.push({
      id: `edge-${source.id}-${target.id}`,
      source: source.id,
      target: target.id,
      sourceHandle: "bottom",
      targetHandle: "top",
      type: "learnEdge",
      data: { state: stateFor(srcDone, tgtDone) },
      selectable: false,
      focusable: false,
    });
  }
  return edges;
}

export interface LearnMapProps {
  projectRoot: string;
  roadmap: Pick<RoadmapState, "done">;
  labProgress: LabProgressMap;
  customModules: CustomLearnModule[];
  customDone: string[];
  onOpenItem: (itemId: string) => void;
  onOpenCustom: (moduleId: string) => void;
  onOpenLevel: (levelId: number) => void;
  onOpenComposer: () => void;
}

function LearnMapInner({
  projectRoot,
  roadmap,
  labProgress,
  customModules,
  customDone,
  onOpenItem,
  onOpenCustom,
  onOpenLevel,
  onOpenComposer,
}: LearnMapProps) {
  const { t } = useI18n();
  const theme = useResolvedTheme();
  const reduced = useReducedMotion();
  const { fitView, zoomIn, zoomOut } = useReactFlow();
  const [nodes, setNodes] = useState<LearnMapFlowNode[]>(() =>
    buildNodes(roadmap, labProgress, customModules, customDone, loadMapPositions(projectRoot)),
  );
  const openLevelRef = useRef(onOpenLevel);
  const openComposerRef = useRef(onOpenComposer);
  openLevelRef.current = onOpenLevel;
  openComposerRef.current = onOpenComposer;

  useEffect(() => {
    setNodes((prev) => {
      const fresh = buildNodes(roadmap, labProgress, customModules, customDone, {});
      const prevById = new Map(prev.map((node) => [node.id, node]));
      return fresh.map((node) => {
        const old = prevById.get(node.id);
        if (!old) return node;
        return {
          ...node,
          position: old.position,
          measured: old.measured,
          dragging: old.dragging,
        } as LearnMapFlowNode;
      });
    });
  }, [roadmap, labProgress, customModules, customDone]);

  const edges = useMemo(
    () => buildEdges(roadmap, labProgress, customModules, customDone),
    [roadmap, labProgress, customModules, customDone],
  );

  const handleNodesChange = useCallback((changes: NodeChange<LearnMapFlowNode>[]) => {
    setNodes((prev) => applyNodeChanges(changes, prev));
  }, []);

  const handleDragStop = useCallback<OnNodeDrag<LearnMapFlowNode>>(
    (_event, node) => {
      if (node.type !== "learnItem" && node.type !== "learnCustom") return;
      setNodes((prev) => {
        const resolved = resolveDropPosition(
          prev,
          node.id,
          { x: node.position.x, y: node.position.y },
          customModules.length,
        );
        const next = prev.map((entry) =>
          entry.id === node.id
            ? ({ ...entry, position: resolved, dragging: false } as LearnMapFlowNode)
            : entry,
        );
        const positions: MapPositions = {};
        for (const entry of next) {
          if (entry.type !== "learnItem" && entry.type !== "learnCustom") continue;
          positions[entry.id] = { x: entry.position.x, y: entry.position.y };
        }
        saveMapPositions(projectRoot, positions);
        return next;
      });
    },
    [customModules.length, projectRoot],
  );

  const handleNodeClick = useCallback(
    (_event: ReactMouseEvent, node: LearnMapFlowNode) => {
      if (node.type === "learnItem") onOpenItem(node.id);
      else if (node.type === "learnCustom") onOpenCustom(node.id);
      else if (node.type === "learnCustomExtend") onOpenComposer();
    },
    [onOpenItem, onOpenCustom, onOpenComposer],
  );

  const fitAll = useCallback(() => {
    void fitView({
      padding: 0.04,
      minZoom: 0.5,
      duration: reduced ? 0 : 280,
      maxZoom: 0.95,
    });
  }, [fitView, reduced]);

  const focusLevel = useCallback(
    (levelId: number) => {
      const level = LEARN_LEVELS.find((entry) => entry.id === levelId);
      if (!level) return;
      void fitView({
        nodes: [
          { id: `lane-head-${levelId}` },
          ...level.items.map((item) => ({ id: item.id })),
        ],
        padding: 0.2,
        duration: reduced ? 0 : 300,
        maxZoom: 1.05,
      });
    },
    [fitView, reduced],
  );

  const focusCustomLane = useCallback(() => {
    void fitView({
      nodes: [
        { id: "lane-bg-custom" },
        { id: "lane-head-custom" },
        ...customModules.map((module) => ({ id: module.id })),
        { id: EXTEND_NODE_ID },
      ],
      padding: 0.2,
      duration: reduced ? 0 : 300,
      maxZoom: 1.05,
    });
  }, [customModules, fitView, reduced]);

  const resetLayout = useCallback(() => {
    clearMapPositions(projectRoot);
    setNodes(buildNodes(roadmap, labProgress, customModules, customDone, {}));
    window.setTimeout(() => {
      void fitView({ padding: 0.04, minZoom: 0.5, duration: reduced ? 0 : 280, maxZoom: 0.95 });
    }, 60);
  }, [customDone, customModules, fitView, labProgress, projectRoot, reduced, roadmap]);

  const contextValue = useMemo(
    () => ({
      openLevel: (levelId: number) => openLevelRef.current(levelId),
      openComposer: () => openComposerRef.current(),
    }),
    [],
  );

  const customDoneCount = customModules.filter(
    (module) => getCustomModuleState(module, labProgress, customDone) === "done",
  ).length;
  const customAllDone = customModules.length > 0 && customDoneCount >= customModules.length;

  return (
    <div className="learn-map">
      <div className="learn-map-top">
        <div className="learn-map-chips" role="group" aria-label={t("Levels")}>
          {LEARN_LEVELS.map((level) => {
            const progress = levelProgress(level, roadmap, labProgress);
            return (
              <button
                key={level.id}
                type="button"
                className={`learn-map-chip is-level-${level.id}${progress.complete ? " is-complete" : ""}`}
                onClick={() => focusLevel(level.id)}
                title={t("Focus level {n}", { n: level.id })}
              >
                <span className="learn-map-chip-num" aria-hidden="true">
                  {progress.complete ? <Check size={11} /> : level.id}
                </span>
                <span className="learn-map-chip-body">
                  <span className="learn-map-chip-title">{t(level.title)}</span>
                  <span className="learn-map-chip-bar" aria-hidden="true">
                    <span
                      style={{
                        width: `${Math.round((progress.done / Math.max(1, progress.total)) * 100)}%`,
                      }}
                    />
                  </span>
                </span>
                <span className="learn-map-chip-count">
                  {progress.done}/{progress.total}
                </span>
              </button>
            );
          })}
          <button
            type="button"
            className={`learn-map-chip is-custom${customAllDone ? " is-complete" : ""}`}
            onClick={focusCustomLane}
            title={t("Focus your lessons")}
          >
            <span className="learn-map-chip-num" aria-hidden="true">
              {customAllDone ? <Check size={11} /> : <Sparkles size={11} />}
            </span>
            <span className="learn-map-chip-body">
              <span className="learn-map-chip-title">{t("Your lessons")}</span>
              <span className="learn-map-chip-bar" aria-hidden="true">
                <span
                  style={{
                    width: `${
                      customModules.length > 0
                        ? Math.round((customDoneCount / customModules.length) * 100)
                        : 0
                    }%`,
                  }}
                />
              </span>
            </span>
            <span className="learn-map-chip-count">
              {customModules.length > 0 ? `${customDoneCount}/${customModules.length}` : "+"}
            </span>
          </button>
        </div>

        <div className="learn-map-toolbar" role="group" aria-label={t("Map controls")}>
          <button
            type="button"
            className="learn-map-tool"
            onClick={() => void zoomOut({ duration: reduced ? 0 : 160 })}
            aria-label={t("Zoom out")}
            title={t("Zoom out")}
          >
            <Minus size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="learn-map-tool"
            onClick={() => void zoomIn({ duration: reduced ? 0 : 160 })}
            aria-label={t("Zoom in")}
            title={t("Zoom in")}
          >
            <Plus size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="learn-map-tool is-accent"
            onClick={onOpenComposer}
            title={t(
              "Generate a new lesson or coding lab for this project with your local coding agent",
            )}
          >
            <Sparkles size={13} aria-hidden="true" />
            <span>{t("Extend with agent")}</span>
          </button>
          <button type="button" className="learn-map-tool" onClick={fitAll} title={t("Fit view")}>
            <Maximize2 size={13} aria-hidden="true" />
            <span>{t("Fit view")}</span>
          </button>
          <button
            type="button"
            className="learn-map-tool"
            onClick={resetLayout}
            title={t("Reset layout")}
          >
            <RotateCcw size={13} aria-hidden="true" />
            <span>{t("Reset layout")}</span>
          </button>
        </div>
      </div>

      <div className="learn-map-canvas">
        <LearnMapContext.Provider value={contextValue}>
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={LEARN_NODE_TYPES}
            edgeTypes={LEARN_EDGE_TYPES}
            onNodesChange={handleNodesChange}
            onNodeDragStop={handleDragStop}
            onNodeClick={handleNodeClick}
            nodesDraggable
            nodeDragThreshold={5}
            nodesConnectable={false}
            elementsSelectable={false}
            onlyRenderVisibleElements
            panOnScroll={false}
            zoomOnScroll
            zoomOnPinch
            zoomOnDoubleClick={false}
            minZoom={0.35}
            maxZoom={1.6}
            fitView
            fitViewOptions={{ padding: 0.04, minZoom: 0.5, maxZoom: 0.95 }}
            colorMode={theme}
            deleteKeyCode={null}
            selectionKeyCode={null}
            multiSelectionKeyCode={null}
          >
            <Background
              variant={BackgroundVariant.Dots}
              gap={22}
              size={1}
              color={theme === "dark" ? "#2e2c24" : "#cdc7b8"}
            />
          </ReactFlow>
        </LearnMapContext.Provider>
      </div>
    </div>
  );
}

/** Node-editor style learning map: 10 items in 3 draggable level lanes + a custom lane. */
export function LearnMap(props: LearnMapProps) {
  return (
    <ReactFlowProvider>
      <LearnMapInner {...props} />
    </ReactFlowProvider>
  );
}
