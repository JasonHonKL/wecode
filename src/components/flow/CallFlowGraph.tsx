import { useId, useMemo } from "react";
import { CornerDownRight } from "lucide-react";
import { kindLabel, shortenPath } from "../../lib/format";
import { edgeColor } from "../../lib/kindMeta";
import type { CallFlowPayload, NodeRef } from "../../types/wire";
import type { Selection } from "../../types/ui";
import { KindGlyph } from "../KindGlyph";
import { FLOW_CARD_H, FLOW_CARD_W, layoutCallFlow } from "./flowLayout";

interface CallFlowGraphProps {
  payload: CallFlowPayload;
  selection: Selection | null;
  onSelectNode: (id: string) => void;
  onStartHere: (node: NodeRef) => void;
}

function safeIdPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "");
}

/**
 * Layered left → right call-flow diagram: depth columns of cards connected by
 * arrows. Pure HTML cards + an SVG edge layer, laid out deterministically.
 */
export function CallFlowGraph({ payload, selection, onSelectNode, onStartHere }: CallFlowGraphProps) {
  const layout = useMemo(() => layoutCallFlow(payload), [payload]);
  const rawUid = useId();
  const uid = useMemo(() => `flow-${safeIdPart(rawUid)}`, [rawUid]);
  const markerKinds = useMemo(
    () => Array.from(new Set(layout.edges.map((e) => e.kind))).sort(),
    [layout],
  );
  const markerId = (kind: string) => `${uid}-arrow-${safeIdPart(kind)}`;

  return (
    <div
      className="flow-graph"
      style={{ width: layout.width, height: layout.height }}
      role="group"
      aria-label={`Call flow from ${payload.root.name}`}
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
        {layout.edges.map((e) => (
          <path
            key={e.id}
            d={e.path}
            fill="none"
            style={{ stroke: e.color }}
            strokeWidth={e.routing === "forward" ? 1.6 : 1.4}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeOpacity={e.routing === "forward" ? 0.9 : 0.62}
            strokeDasharray={e.routing === "forward" ? undefined : "4 3"}
            markerEnd={`url(#${markerId(e.kind)})`}
          />
        ))}
      </svg>

      <div className="flow-graph-labels" aria-hidden="true">
        {layout.edges.map((e) => {
          const title = e.edges
            .map((edge) => `${edge.kind}${edge.line != null ? ` at line ${edge.line}` : ""}`)
            .join("\n");
          return (
            <span
              key={e.id}
              className={`flow-graph-edge-label${e.routing === "lane" ? " is-back" : ""}`}
              style={{ left: e.labelX, top: e.labelY }}
              title={title}
            >
              <span className="edge-dot" style={{ background: e.color }} />
              {e.label}
            </span>
          );
        })}
      </div>

      {layout.nodes.map((item) => {
        const node = item.node;
        const selected = selection?.kind === "node" && selection.id === node.id;
        const title = `${node.qualifiedName || node.name}\n${node.filePath}:${node.startLine}\nClick to select`;
        const classes = [
          "flow-gnode",
          item.isRoot ? "is-start" : "",
          selected ? "is-selected" : "",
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
              title={title}
              aria-pressed={selected}
            >
              <span className="flow-gnode-row">
                <KindGlyph kind={node.kind} size="sm" />
                <span className="flow-gnode-name">{node.name}</span>
              </span>
              <span className="flow-gnode-meta">
                <span className="flow-gnode-kind">{kindLabel(node.kind)}</span>
                {node.signature ? (
                  <span className="flow-gnode-sig" title={node.signature}>
                    {node.signature}
                  </span>
                ) : null}
              </span>
              <span className="flow-gnode-loc" title={`${node.filePath}:${node.startLine}`}>
                {shortenPath(node.filePath, 28)}:{node.startLine}
              </span>
            </button>

            {item.isRoot ? (
              <span className="flow-gnode-start-pill">Start</span>
            ) : (
              <button
                type="button"
                className="flow-gnode-startbtn"
                onClick={() => onStartHere(node)}
                title={`Start here — follow the flow from ${node.name}`}
                aria-label={`Start here — follow the flow from ${node.name}`}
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
