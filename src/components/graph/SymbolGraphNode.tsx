import { memo, useMemo } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import { AlertTriangle, Sparkles } from "lucide-react";
import { KindGlyph } from "../KindGlyph";
import { kindLabel, shortenPath } from "../../lib/format";
import { edgeLabel, kindTone } from "../../lib/kindMeta";
import { computeWatchedPathIndex, useAgentWorkspace } from "../../lib/agentWorkspace";
import type { NoteFlowNode, SymbolFlowNode } from "../../lib/graphLayout";
import { useI18n } from "../../i18n";

/** Custom React Flow node for a symbol in the neighborhood graph. */
export const SymbolGraphNode = memo(function SymbolGraphNode({ data }: NodeProps<SymbolFlowNode>) {
  const { t } = useI18n();
  const { ref, role, kinds, annotated } = data;
  const tone = kindTone(ref.kind);
  const isFocus = role === "focus";

  const agentWs = useAgentWorkspace();
  const badge = useMemo(
    () => computeWatchedPathIndex(agentWs).exactFiles.get(ref.filePath),
    [agentWs, ref.filePath],
  );

  const title = [
    ref.name,
    ref.qualifiedName && ref.qualifiedName !== ref.name ? ref.qualifiedName : null,
    `${ref.filePath}:${ref.startLine} · ${kindLabel(ref.kind)}`,
    badge ? `Watched by: ${badge.agentNames.join(", ")}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  const ringStyle =
    badge && badge.isFocused && badge.agentColors[0]
      ? { boxShadow: `0 0 0 1.5px ${badge.agentColors[0]}, 0 8px 22px rgba(0, 0, 0, 0.35)` }
      : undefined;

  return (
    <>
      <Handle
        type="target"
        position={Position.Left}
        isConnectable={false}
        className={`sg-handle sg-tone--${tone}`}
      />
      <div
        className={`sg-node sg-tone--${tone}${isFocus ? " is-focus" : ""}${badge?.isFocused ? " is-agent-watched" : ""}`}
        style={ringStyle}
        title={title}
      >
        <div className="sg-node-row">
          <KindGlyph kind={ref.kind} size="sm" />
          <span className="sg-node-name">{ref.name}</span>
          {badge && badge.agentColors.length > 0 ? (
            <span className="sg-agent-dots">
              {badge.hasConflict ? <AlertTriangle size={11} className="tree-conflict-icon" /> : null}
              {badge.agentColors.slice(0, 3).map((c, idx) => (
                <span key={`${c}-${idx}`} className="sg-agent-dot" style={{ background: c }} />
              ))}
            </span>
          ) : null}
          {ref.isExported ? (
            <span className="sg-exported" title={t("Exported")} aria-label={t("Exported")} />
          ) : null}
          {annotated ? (
            <span className="sg-brief-badge" title={t("Has an AI brief")}>
              <Sparkles size={11} />
            </span>
          ) : null}
        </div>
        {isFocus && ref.signature ? (
          <div className="sg-node-sig" title={ref.signature}>
            {ref.signature}
          </div>
        ) : null}
        <div className="sg-node-sub">
          <span className="sg-node-loc">
            {shortenPath(ref.filePath, 24)}:{ref.startLine}
          </span>
          {!isFocus && kinds.length > 0 ? (
            <span className="sg-node-kind">{edgeLabel(kinds[0])}</span>
          ) : null}
        </div>
      </div>
      <Handle
        type="source"
        position={Position.Right}
        isConnectable={false}
        className={`sg-handle sg-tone--${tone}`}
      />
    </>
  );
});

/** Small "+N more" note node placed under truncated columns. */
export const GraphNoteNode = memo(function GraphNoteNode({ data }: NodeProps<NoteFlowNode>) {
  const { t } = useI18n();
  return (
    <div
      className="sg-note"
      title={t("Open the Symbol view to see every caller / callee")}
    >
      {data.text}
    </div>
  );
});

export const graphNodeTypes = { symbol: SymbolGraphNode, note: GraphNoteNode };
