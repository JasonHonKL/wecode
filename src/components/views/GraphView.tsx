import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  applyNodeChanges,
  useNodesInitialized,
  useReactFlow,
  type Node,
  type NodeChange,
  type NodeMouseHandler,
  type OnNodeDrag,
} from "@xyflow/react";
import { AlertTriangle, ArrowLeft, Code2, FileCode, LoaderCircle, RefreshCw, RotateCcw } from "lucide-react";
import {
  computeGraphLayout,
  mergeLayoutPositions,
  resolveDropPosition,
  type GraphFlowNode,
  type GraphLayout,
  type NodePosition,
} from "../../lib/graphLayout";
import { EDGE_COLORS, EDGE_LEGEND, edgeLabel } from "../../lib/kindMeta";
import { useResolvedTheme } from "../../lib/appSettings";
import { getCachedFileNodeId } from "../../lib/caches";
import { resolveFileNodeId } from "../../lib/nodes";
import { useBriefPresence } from "../../hooks/useBriefPresence";
import { useImpact } from "../../hooks/useImpact";
import { useNodeDetail } from "../../hooks/useNodeDetail";
import { useI18n } from "../../i18n";
import { graphNodeTypes } from "../graph/SymbolGraphNode";
import { KindGlyph } from "../KindGlyph";
import { PathText } from "../PathText";

const FIT_OPTIONS = { padding: 0.16, maxZoom: 1.05 };

/**
 * User-arranged node positions per layout session key (`${focusId}|${depth}`).
 * Module-level so React re-renders (annotation updates, 2-hop loading finishing) never
 * snap dragged nodes back. Cleared when the graph remounts on reindex.
 */
const savedPositions = new Map<string, Map<string, NodePosition>>();

function savedFor(sessionKey: string): Map<string, NodePosition> {
  let saved = savedPositions.get(sessionKey);
  if (!saved) {
    saved = new Map<string, NodePosition>();
    savedPositions.set(sessionKey, saved);
  }
  return saved;
}

/** Layout nodes with any user-dragged positions merged in by node id. */
function buildFlowNodes(layout: GraphLayout, sessionKey: string): GraphFlowNode[] {
  return mergeLayoutPositions(layout.nodes, savedPositions.get(sessionKey));
}

/** True when any node currently sits away from its computed layout position. */
function isLayoutDisplaced(nodes: readonly GraphFlowNode[], layout: GraphLayout): boolean {
  const computed = new Map(layout.nodes.map((n) => [n.id, n.position]));
  for (const node of nodes) {
    const base = computed.get(node.id);
    if (!base) continue;
    if (Math.abs(node.position.x - base.x) > 0.5 || Math.abs(node.position.y - base.y) > 0.5) {
      return true;
    }
  }
  return false;
}

function FitOnLayout({ layoutKey }: { layoutKey: string }) {
  const { fitView } = useReactFlow();
  const initialized = useNodesInitialized();
  useEffect(() => {
    if (!initialized) return;
    const t = window.setTimeout(() => {
      void fitView({ padding: 0.16, duration: 280, maxZoom: 1.05 });
    }, 40);
    return () => window.clearTimeout(t);
  }, [layoutKey, initialized, fitView]);
  return null;
}

const minimapColor = (node: Node): string => {
  if (node.type !== "symbol") return "transparent";
  const role = (node.data as { role?: string }).role;
  if (role === "focus") return "var(--accent)";
  if (role === "caller" || role === "caller-far") return "var(--muted)";
  return "var(--faint)";
};

interface GraphViewProps {
  focusId: string;
  onRefocus: (id: string) => void;
  onOpenSymbol: (id: string) => void;
  onShowOverview?: () => void;
}

function GraphCanvas({ focusId, onRefocus, onOpenSymbol, onShowOverview }: GraphViewProps) {
  const { t, lang } = useI18n();
  const theme = useResolvedTheme();
  const { detail, loading, error, reload } = useNodeDetail(focusId);
  const [depth, setDepth] = useState<1 | 2>(1);
  const useTwo = depth === 2;
  const inc = useImpact(focusId, "incoming", useTwo);
  const out = useImpact(focusId, "outgoing", useTwo);
  const sessionKey = `${focusId}|${depth}`;

  // Reindex remounts GraphView (key includes refreshTick) — start with a fresh layout.
  useEffect(() => {
    savedPositions.clear();
  }, []);

  const presenceIds = useMemo(() => {
    const ids = new Set<string>();
    if (detail) {
      for (const r of detail.incoming ?? []) if (r.node.id !== focusId) ids.add(r.node.id);
      for (const r of detail.outgoing ?? []) if (r.node.id !== focusId) ids.add(r.node.id);
    }
    if (useTwo) {
      for (const n of inc.data?.nodes ?? []) if (n.node.id !== focusId) ids.add(n.node.id);
      for (const n of out.data?.nodes ?? []) if (n.node.id !== focusId) ids.add(n.node.id);
    }
    ids.delete(focusId);
    return Array.from(ids).sort();
  }, [detail, focusId, useTwo, inc.data, out.data]);
  const annotated = useBriefPresence(presenceIds);

  const layout = useMemo(() => {
    if (!detail) return null;
    return computeGraphLayout({
      detail,
      depth,
      impactIncoming: useTwo ? inc.data : null,
      impactOutgoing: useTwo ? out.data : null,
      annotatedIds: annotated,
    });
    // `lang` is read inside the layout helpers (localized edge labels / notes).
  }, [detail, depth, useTwo, inc.data, out.data, annotated, lang]);

  // Controlled nodes: rebuilt from the layout whenever it changes for the session key,
  // merging saved drag positions by node id so nodes the user moved stay put.
  const [nodes, setNodes] = useState<GraphFlowNode[]>(() =>
    layout ? buildFlowNodes(layout, sessionKey) : [],
  );
  const [synced, setSynced] = useState<{ layout: GraphLayout; sessionKey: string } | null>(() =>
    layout ? { layout, sessionKey } : null,
  );

  if (layout && (synced?.layout !== layout || synced.sessionKey !== sessionKey)) {
    setSynced({ layout, sessionKey });
    setNodes(buildFlowNodes(layout, sessionKey));
  }

  const handleNodesChange = useCallback(
    (changes: NodeChange<GraphFlowNode>[]) => {
      const saved = changes.some((c) => c.type === "position" && c.position)
        ? savedFor(sessionKey)
        : null;
      if (saved) {
        for (const change of changes) {
          if (change.type === "position" && change.position) {
            saved.set(change.id, { x: change.position.x, y: change.position.y });
          }
        }
      }
      setNodes((prev) => applyNodeChanges(changes, prev));
    },
    [sessionKey],
  );

  const handleNodeDragStop = useCallback<OnNodeDrag<GraphFlowNode>>(
    (_evt, dragged) => {
      const droppedAt = { x: dragged.position.x, y: dragged.position.y };
      setNodes((prev) => {
        if (!prev.some((n) => n.id === dragged.id)) return prev;
        const withDrop = prev.map((n) =>
          n.id === dragged.id ? { ...n, position: droppedAt, dragging: false } : n,
        );
        const target = withDrop.find((n) => n.id === dragged.id);
        if (!target) return prev;
        // Never leave a dropped node overlapping a neighbour: slide along y to the nearest slot.
        const pos = resolveDropPosition(target, withDrop);
        savedFor(sessionKey).set(target.id, pos);
        if (pos.x === target.position.x && pos.y === target.position.y) return withDrop;
        return withDrop.map((n) => (n.id === target.id ? { ...n, position: pos } : n));
      });
    },
    [sessionKey],
  );

  const handleResetLayout = useCallback(() => {
    savedPositions.delete(sessionKey);
    if (layout) setNodes(buildFlowNodes(layout, sessionKey));
  }, [layout, sessionKey]);

  // A plain click refocuses, a double-click opens Symbol view. Refocus waits briefly so the
  // second click of a double-click still lands on the same node (a refocus would rearrange it).
  const clickTimerRef = useRef<number | null>(null);
  const cancelPendingClick = useCallback(() => {
    if (clickTimerRef.current != null) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
  }, []);
  useEffect(() => cancelPendingClick, [cancelPendingClick]);

  const handleNodeClick: NodeMouseHandler = useCallback(
    (_evt, node) => {
      cancelPendingClick();
      clickTimerRef.current = window.setTimeout(() => {
        clickTimerRef.current = null;
        if (node.type === "note") {
          onOpenSymbol(focusId);
        } else if (node.type === "symbol" && node.id !== focusId) {
          onRefocus(node.id);
        }
      }, 240);
    },
    [cancelPendingClick, focusId, onRefocus, onOpenSymbol],
  );

  const handleNodeDoubleClick: NodeMouseHandler = useCallback(
    (_evt, node) => {
      cancelPendingClick();
      if (node.type === "symbol") onOpenSymbol(node.id);
    },
    [cancelPendingClick, onOpenSymbol],
  );

  const [fileBusy, setFileBusy] = useState(false);
  const openFocusFile = useCallback(async () => {
    if (!detail || fileBusy) return;
    if (detail.node.kind === "file") {
      onOpenSymbol(detail.node.id);
      return;
    }
    setFileBusy(true);
    try {
      let id = detail.fileNodeId ?? getCachedFileNodeId(detail.node.filePath) ?? null;
      if (!id) id = await resolveFileNodeId(detail.node.filePath);
      if (id) onOpenSymbol(id);
    } catch {
      // Couldn't resolve the file node — ignore silently.
    } finally {
      setFileBusy(false);
    }
  }, [detail, fileBusy, onOpenSymbol]);

  if (!detail && loading) {
    return (
      <div className="graph-view">
        <div className="view-state">
          <LoaderCircle size={18} className="spin" />
          <div className="view-state-title">{t("Loading neighborhood…")}</div>
        </div>
      </div>
    );
  }

  if (!detail && error) {
    return (
      <div className="graph-view">
        <div className="view-state">
          <AlertTriangle size={20} className="view-state-icon view-state-icon--error" />
          <div className="view-state-title">{t("Couldn’t load this symbol")}</div>
          <div className="view-state-text">{error}</div>
          <button type="button" className="btn btn-ghost" onClick={reload}>
            <RefreshCw size={13} /> {t("Retry")}
          </button>
        </div>
      </div>
    );
  }

  if (!detail || !layout) return <div className="graph-view" />;

  const layoutKey = `${sessionKey}|${layout.nodes.length}|${layout.edges.length}`;
  const displaced = isLayoutDisplaced(nodes, layout);
  const expanding = useTwo && (inc.loading || out.loading);
  const impactError = useTwo ? inc.error ?? out.error : null;
  const retryImpact = () => {
    if (inc.error) inc.retry();
    if (out.error) out.retry();
  };

  return (
    <div className="graph-view">
      <ReactFlow
        nodes={nodes}
        edges={layout.edges}
        nodeTypes={graphNodeTypes}
        onNodesChange={handleNodesChange}
        onNodeDragStop={handleNodeDragStop}
        onNodeClick={handleNodeClick}
        onNodeDoubleClick={handleNodeDoubleClick}
        nodesDraggable
        nodeDragThreshold={4}
        nodesConnectable={false}
        elementsSelectable={false}
        onlyRenderVisibleElements
        panOnScroll={false}
        zoomOnScroll
        zoomOnPinch
        zoomOnDoubleClick={false}
        minZoom={0.18}
        maxZoom={1.9}
        fitView
        fitViewOptions={FIT_OPTIONS}
        colorMode={theme}
        deleteKeyCode={null}
        selectionKeyCode={null}
        multiSelectionKeyCode={null}
      >
        <Background
          variant={BackgroundVariant.Dots}
          gap={24}
          size={1}
          color={theme === "dark" ? "#2e2c24" : "#cdc7b8"}
        />
        <Controls showInteractive={false} position="bottom-left" />
        <MiniMap
          position="bottom-right"
          pannable
          zoomable
          nodeColor={minimapColor}
          nodeStrokeWidth={0}
          nodeBorderRadius={2}
          maskColor={theme === "dark" ? "rgba(8, 7, 5, 0.62)" : "rgba(48, 38, 24, 0.32)"}
          ariaLabel={t("Neighborhood minimap")}
        />
        <FitOnLayout layoutKey={layoutKey} />
      </ReactFlow>

      <div className="graph-toolbar">
        <div className="graph-toolbar-row">
          {onShowOverview ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onShowOverview}
              title="Back to the project overview"
            >
              <ArrowLeft size={12} /> {t("Show overview")}
            </button>
          ) : null}
          <span className="graph-toolbar-title">{t("Neighborhood")}</span>
          <div className="seg" role="group" aria-label={t("Expansion depth")}>
            <button
              type="button"
              className={`seg-btn${depth === 1 ? " is-active" : ""}`}
              onClick={() => setDepth(1)}
              aria-pressed={depth === 1}
              title={t("Direct callers and callees")}
            >
              {t("1-hop")}
            </button>
            <button
              type="button"
              className={`seg-btn${depth === 2 ? " is-active" : ""}`}
              onClick={() => setDepth(2)}
              aria-pressed={depth === 2}
              title={t("Include callers-of-callers and callees-of-callees")}
            >
              {t("2-hop")}
            </button>
          </div>
          <button
            type="button"
            className="btn btn-quiet btn-sm graph-reset-btn"
            onClick={handleResetLayout}
            disabled={!displaced}
            title={t("Restore the computed neighborhood layout")}
          >
            <RotateCcw size={13} /> {t("Reset layout")}
          </button>
          <button
            type="button"
            className="btn btn-quiet btn-sm"
            onClick={() => onOpenSymbol(focusId)}
            title={t("Open this symbol in the Symbol view")}
          >
            <Code2 size={13} /> {t("Symbol view")}
          </button>
          <button
            type="button"
            className="btn btn-quiet btn-sm"
            onClick={() => void openFocusFile()}
            disabled={fileBusy}
            title={
              detail.node.kind === "file"
                ? t("Open this file in the Symbol view")
                : t("Open {path} in the Symbol view", { path: detail.node.filePath })
            }
          >
            {fileBusy ? (
              <LoaderCircle size={13} className="spin" />
            ) : (
              <FileCode size={13} />
            )}{" "}
            {t("File")}
          </button>
        </div>
        <div
          className="graph-focus"
          title={`${detail.node.qualifiedName || detail.node.name} · ${detail.node.filePath}:${detail.node.startLine}`}
        >
          <KindGlyph kind={detail.node.kind} size="xs" />
          <span className="graph-focus-name">{detail.node.name}</span>
          <PathText
            className="graph-focus-path"
            path={detail.node.filePath}
            line={detail.node.startLine}
            maxDirChars={18}
          />
        </div>
        {expanding ? (
          <div className="graph-toolbar-status">
            <LoaderCircle size={12} className="spin" /> {t("Expanding to 2 hops…")}
          </div>
        ) : null}
        {impactError ? (
          <div className="graph-toolbar-status is-error">
            <AlertTriangle size={12} /> {t("2-hop failed: {error}", { error: impactError })}
            <button type="button" className="link-btn" onClick={retryImpact}>
              {t("Retry")}
            </button>
          </div>
        ) : null}
        {loading ? (
          <div className="graph-toolbar-status">
            <LoaderCircle size={12} className="spin" /> {t("Refreshing…")}
          </div>
        ) : null}
      </div>

      <div className="graph-legend" aria-label={t("Edge legend")}>
        {EDGE_LEGEND.map((item) => (
          <span key={item.kind} className="graph-legend-item">
            <span className="graph-legend-dot" style={{ background: EDGE_COLORS[item.kind] }} />
            {item.kind === "imports" ? t("imports / exports") : edgeLabel(item.kind)}
          </span>
        ))}
      </div>

      <div className="graph-hint">
        {layout.edgeCount === 0
          ? depth === 1
            ? t("No callers or callees found — try 2-hop or the Symbol view.")
            : t("No links found within two hops — references may be unresolved.")
          : t("Click a node to refocus · drag to rearrange · double-click to open in Symbol view")}
      </div>
    </div>
  );
}

/** Focused neighborhood graph: callers left, focus center, callees & other references right. */
export function GraphView(props: GraphViewProps) {
  return (
    <ReactFlowProvider>
      <GraphCanvas {...props} />
    </ReactFlowProvider>
  );
}
