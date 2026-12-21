import { memo } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import { Sparkles } from "lucide-react";
import { KindGlyph } from "../KindGlyph";
import { kindLabel, shortenPath } from "../../lib/format";
import { edgeLabel, kindTone } from "../../lib/kindMeta";
import type { NoteFlowNode, SymbolFlowNode } from "../../lib/graphLayout";
import { useI18n } from "../../i18n";

/** Custom React Flow node for a symbol in the neighborhood graph. */
export const SymbolGraphNode = memo(function SymbolGraphNode({ data }: NodeProps<SymbolFlowNode>) {
  const { t } = useI18n();
  const { ref, role, kinds, annotated } = data;
  const tone = kindTone(ref.kind);
  const isFocus = role === "focus";

  const title = [
    ref.name,
    ref.qualifiedName && ref.qualifiedName !== ref.name ? ref.qualifiedName : null,
    `${ref.filePath}:${ref.startLine} · ${kindLabel(ref.kind)}`,
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <>
      <Handle
        type="target"
        position={Position.Left}
        isConnectable={false}
        className={`sg-handle sg-tone--${tone}`}
      />
      <div className={`sg-node sg-tone--${tone}${isFocus ? " is-focus" : ""}`} title={title}>
        <div className="sg-node-row">
          <KindGlyph kind={ref.kind} size="sm" />
          <span className="sg-node-name">{ref.name}</span>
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
