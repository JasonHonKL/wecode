import { useId, useMemo } from "react";
import { CornerDownRight } from "lucide-react";
import { kindLabel, shortenPath } from "../../lib/format";
import { edgeColor, edgeLabel } from "../../lib/kindMeta";
import { useI18n } from "../../i18n";
import type { NodeRef } from "../../types/wire";
import type { Selection } from "../../types/ui";
import { KindGlyph } from "../KindGlyph";
import { FLOW_CARD_H, FLOW_CARD_W, type FlowLayoutResult } from "./flowLayout";
import { edgeKey, type FlowFocusState } from "./flowPaths";

interface CallFlowGraphProps {
  layout: FlowLayoutResult;
  /** Active nodes/edges to keep at full strength; inactive ones are dimmed. */
  focus: FlowFocusState;
  selection: Selection | null;
  onSelectNode: (id: string) => void;
  onStartHere: (node: NodeRef) => void;
}

function safeIdPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "");
}

/**
 * Layered left → right call-flow diagram: depth columns of calm two-line cards
 * connected by arrows. Pure HTML cards + an SVG edge layer, laid out
 * deterministically. Focus ("focus.active") highlights one path and dims the
 * rest; everything is full strength when inactive focus is "all".
 */
export function CallFlowGraph({
  layout,
  focus,
  selection,
  onSelectNode,
  onStartHere,
}: CallFlowGraphProps) {
  const { t } = useI18n();
  const rawUid = useId();
  const uid = useMemo(() => `flow-${safeIdPart(rawUid)}`, [rawUid]);
  const markerKinds = useMemo(
    () => Array.from(new Set(layout.edges.map((e) => e.kind))).sort(),
    [layout],
  );
  const markerId = (kind: string) => `${uid}-arrow-${safeIdPart(kind)}`;
  const rootName = useMemo(
    () => layout.nodes.find((item) => item.isRoot)?.node.name ?? "start",
    [layout],
  );

  const isEdgeActive = (edge: FlowLayoutResult["edges"][number]) =>
    !focus.active || focus.edges.has(edgeKey(edge.source, edge.target));

  return (
    <div
      className={`flow-graph${focus.active ? " is-focus" : " is-all"}`}
      style={{ width: layout.width, height: layout.height }}
      role="group"
      aria-label={t("Call flow from {name}", { name: rootName })}
    >
      <svg
        className="flow-graph-edges"
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        aria-hidden="true"
        focusable="false"
      >
        <defs>
          {markerKinds.map((kind) => (
            <marker
              key={kind}
              id={markerId(kind)}
              viewBox="0 0 8 8"
              markerWidth="8"
              markerHeight="8"
              refX="7"
              refY="4"
              orient="auto"
              markerUnits="userSpaceOnUse"
            >
              <path d="M0.6 0.7 L7.4 4 L0.6 7.3 Z" style={{ fill: edgeColor(kind) }} />
            </marker>
          ))}
        </defs>
        {layout.edges.map((e) => {
          const active = isEdgeActive(e);
          return (
            <path
              key={e.id}
              d={e.path}
              fill="none"
              className={`flow-gedge ${active ? "is-active" : "is-dim"}`}
              style={{ stroke: e.color }}
              strokeWidth={e.routing === "forward" ? 1.7 : 1.4}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeOpacity={e.routing === "forward" ? 0.9 : 0.62}
              strokeDasharray={e.routing === "forward" ? undefined : "4 3"}
              markerEnd={active ? `url(#${markerId(e.kind)})` : undefined}
            />
          );
        })}
      </svg>

      <div className="flow-graph-labels" aria-hidden="true">
        {layout.edges.map((e) => {
          // Labels only on active-path edges (all edges in "All" mode): this
          // removes most of the clutter in the one-path-at-a-time view.
          if (!isEdgeActive(e)) return null;
          const title = e.edges
            .map((edge) =>
              edge.line != null
                ? t("{kind} at line {line}", { kind: edgeLabel(edge.kind), line: edge.line })
                : edgeLabel(edge.kind),
            )
            .join("\n");
          return (
            <span
              key={e.id}
              className={`flow-graph-edge-label${e.routing === "lane" ? " is-back" : ""}`}
              style={{ left: e.labelX, top: e.labelY }}
              title={title}
            >
              <span className="edge-dot" style={{ background: e.color }} />
              <span className="flow-graph-edge-label-text">{e.label}</span>
            </span>
          );
        })}
      </div>

      {layout.nodes.map((item) => {
        const node = item.node;
        const selected = selection?.kind === "node" && selection.id === node.id;
        const onPath = !focus.active || focus.nodes.has(node.id);
        const dimmed = !onPath;
        const titleLines = [node.qualifiedName || node.name, `${node.filePath}:${node.startLine}`];
        if (node.signature) titleLines.push(node.signature);
        titleLines.push(t("Click to select"));
        const classes = [
          "flow-gnode",
          item.isRoot ? "is-start" : "",
          selected ? "is-selected" : "",
          focus.active && onPath ? "is-path" : "",
          dimmed ? "is-dim" : "",
        ]
          .filter(Boolean)
          .join(" ");
        return (
          <div
            key={node.id}
            className={classes}
            style={{
              left: item.x,
              top: item.y,
              width: FLOW_CARD_W,
              height: FLOW_CARD_H,
            }}
          >
            <button
              type="button"
              className="flow-gnode-main"
              onClick={() => onSelectNode(node.id)}
              title={titleLines.join("\n")}
              aria-pressed={selected}
            >
              <span className="flow-gnode-row">
                <KindGlyph kind={node.kind} size="sm" />
                <span className="flow-gnode-name">{node.name}</span>
              </span>
              <span className="flow-gnode-meta">
                <span className="flow-gnode-kind">{kindLabel(node.kind)}</span>
                <span className="flow-gnode-dot" aria-hidden="true">
                  ·
                </span>
                <span className="flow-gnode-loc" title={`${node.filePath}:${node.startLine}`}>
                  {shortenPath(node.filePath, 24)}:{node.startLine}
                </span>
              </span>
            </button>

            {item.isRoot ? (
              <span className="flow-gnode-start-pill">{t("Start")}</span>
            ) : (
              <button
                type="button"
                className="flow-gnode-startbtn"
                onClick={() => onStartHere(node)}
                title={t("Start here — follow the flow from {name}", { name: node.name })}
                aria-label={t("Start here — follow the flow from {name}", { name: node.name })}
              >
                <CornerDownRight size={13} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
