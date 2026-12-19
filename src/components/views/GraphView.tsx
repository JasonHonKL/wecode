import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useNodesInitialized,
  useReactFlow,
  type Node,
  type NodeMouseHandler,
} from "@xyflow/react";
import { AlertTriangle, ArrowLeft, Code2, FileCode, LoaderCircle, RefreshCw } from "lucide-react";
import { computeGraphLayout } from "../../lib/graphLayout";
import { EDGE_COLORS, EDGE_LEGEND, edgeLabel } from "../../lib/kindMeta";
import { getCachedFileNodeId } from "../../lib/caches";
import { resolveFileNodeId } from "../../lib/nodes";
import { useBriefPresence } from "../../hooks/useBriefPresence";
import { useImpact } from "../../hooks/useImpact";
import { useNodeDetail } from "../../hooks/useNodeDetail";
import { graphNodeTypes } from "../graph/SymbolGraphNode";
import { KindGlyph } from "../KindGlyph";
import { PathText } from "../PathText";

const FIT_OPTIONS = { padding: 0.16, maxZoom: 1.05 };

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
  if (role === "focus") return "#d48b96";
  if (role === "caller" || role === "caller-far") return "#757265";
  return "#59564b";
};

interface GraphViewProps {
  focusId: string;
  onRefocus: (id: string) => void;
  onOpenSymbol: (id: string) => void;
  onBackToPlanGraph?: () => void;
}

function GraphCanvas({ focusId, onRefocus, onOpenSymbol, onBackToPlanGraph }: GraphViewProps) {
  const { detail, loading, error, reload } = useNodeDetail(focusId);
  const [depth, setDepth] = useState<1 | 2>(1);
  const useTwo = depth === 2;
  const inc = useImpact(focusId, "incoming", useTwo);
  const out = useImpact(focusId, "outgoing", useTwo);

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
  }, [detail, depth, useTwo, inc.data, out.data, annotated]);

  const handleNodeClick: NodeMouseHandler = useCallback(
    (_evt, node) => {
      if (node.type === "note") {
        onOpenSymbol(focusId);
      } else if (node.type === "symbol" && node.id !== focusId) {
        onRefocus(node.id);
      }
    },
    [focusId, onRefocus, onOpenSymbol],
  );

  const handleNodeDoubleClick: NodeMouseHandler = useCallback(
    (_evt, node) => {
      if (node.type === "symbol") onOpenSymbol(node.id);
    },
    [onOpenSymbol],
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
          <div className="view-state-title">Loading neighborhood…</div>
        </div>
      </div>
    );
  }

  if (!detail && error) {
    return (
      <div className="graph-view">
        <div className="view-state">
          <AlertTriangle size={20} className="view-state-icon view-state-icon--error" />
          <div className="view-state-title">Couldn’t load this symbol</div>
          <div className="view-state-text">{error}</div>
          <button type="button" className="btn btn-ghost" onClick={reload}>
            <RefreshCw size={13} /> Retry
          </button>
        </div>
      </div>
    );
  }

  if (!detail || !layout) return <div className="graph-view" />;

  const layoutKey = `${focusId}|${depth}|${layout.nodes.length}|${layout.edges.length}`;
  const expanding = useTwo && (inc.loading || out.loading);
  const impactError = useTwo ? inc.error ?? out.error : null;
  const retryImpact = () => {
    if (inc.error) inc.retry();
    if (out.error) out.retry();
  };

  return (
    <div className="graph-view">
      <ReactFlow
        nodes={layout.nodes}
        edges={layout.edges}
        nodeTypes={graphNodeTypes}
        onNodeClick={handleNodeClick}
        onNodeDoubleClick={handleNodeDoubleClick}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        panOnScroll={false}
        zoomOnScroll
        zoomOnPinch
        zoomOnDoubleClick={false}
        minZoom={0.18}
        maxZoom={1.9}
        fitView
        fitViewOptions={FIT_OPTIONS}
        colorMode="dark"
        deleteKeyCode={null}
        selectionKeyCode={null}
        multiSelectionKeyCode={null}
      >
        <Background variant={BackgroundVariant.Dots} gap={24} size={1} color="#2e2c24" />
        <Controls showInteractive={false} position="bottom-left" />
        <MiniMap
          position="bottom-right"
          pannable
          zoomable
          nodeColor={minimapColor}
          nodeStrokeWidth={0}
          nodeBorderRadius={2}
          maskColor="rgba(12, 11, 8, 0.74)"
          ariaLabel="Neighborhood minimap"
        />
        <FitOnLayout layoutKey={layoutKey} />
      </ReactFlow>

      <div className="graph-toolbar">
        <div className="graph-toolbar-row">
          {onBackToPlanGraph ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onBackToPlanGraph}
              title="Back to full Agent Pre-Change Node Plan Graph"
            >
              <ArrowLeft size={12} /> Agent Plan Graph
            </button>
          ) : null}
          <span className="graph-toolbar-title">Neighborhood</span>
          <div className="seg" role="group" aria-label="Expansion depth">
            <button
              type="button"
              className={`seg-btn${depth === 1 ? " is-active" : ""}`}
              onClick={() => setDepth(1)}
              aria-pressed={depth === 1}
              title="Direct callers and callees"
            >
              1-hop
            </button>
            <button
              type="button"
              className={`seg-btn${depth === 2 ? " is-active" : ""}`}
              onClick={() => setDepth(2)}
              aria-pressed={depth === 2}
              title="Include callers-of-callers and callees-of-callees"
            >
              2-hop
            </button>
          </div>
          <button
            type="button"
            className="btn btn-quiet btn-sm"
            onClick={() => onOpenSymbol(focusId)}
            title="Open this symbol in the Symbol view"
          >
            <Code2 size={13} /> Symbol view
          </button>
          <button
            type="button"
            className="btn btn-quiet btn-sm"
            onClick={() => void openFocusFile()}
            disabled={fileBusy}
            title={
              detail.node.kind === "file"
                ? "Open this file in the Symbol view"
                : `Open ${detail.node.filePath} in the Symbol view`
            }
          >
            {fileBusy ? (
              <LoaderCircle size={13} className="spin" />
            ) : (
              <FileCode size={13} />
            )}{" "}
            File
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
            <LoaderCircle size={12} className="spin" /> Expanding to 2 hops…
          </div>
        ) : null}
        {impactError ? (
          <div className="graph-toolbar-status is-error">
            <AlertTriangle size={12} /> 2-hop failed: {impactError}
            <button type="button" className="link-btn" onClick={retryImpact}>
              Retry
            </button>
          </div>
        ) : null}
        {loading ? (
          <div className="graph-toolbar-status">
            <LoaderCircle size={12} className="spin" /> Refreshing…
          </div>
        ) : null}
      </div>

      <div className="graph-legend" aria-label="Edge legend">
        {EDGE_LEGEND.map((item) => (
          <span key={item.kind} className="graph-legend-item">
            <span className="graph-legend-dot" style={{ background: EDGE_COLORS[item.kind] }} />
            {item.kind === "imports" ? "imports / exports" : edgeLabel(item.kind)}
          </span>
        ))}
      </div>

      <div className="graph-hint">
        {layout.edgeCount === 0
          ? depth === 1
            ? "No callers or callees found — try 2-hop or the Symbol view."
            : "No links found within two hops — references may be unresolved."
          : "Click a node to refocus · double-click to open it in the Symbol view"}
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
