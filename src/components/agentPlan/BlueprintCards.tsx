import { memo } from "react";
import { Handle, Position, type Node as FlowNode, type NodeProps } from "@xyflow/react";
import { AlertTriangle } from "lucide-react";
import { basename, shortenPath } from "../../lib/format";
import { KindGlyph } from "../KindGlyph";

/* ==========================================================================
   LEVEL 2: Zoomed-in Folder Function View
   ========================================================================== */

export type BlueprintRole = "caller" | "added" | "modified" | "deleted" | "untouched" | "callee";

export interface BlueprintFnData extends Record<string, unknown> {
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

export type BlueprintFnNode = FlowNode<BlueprintFnData, "blueprintFn">;

export interface BlueprintHeaderData extends Record<string, unknown> {
  title: string;
  subtitle: string;
  accent?: boolean;
}
export type BlueprintHeaderNode = FlowNode<BlueprintHeaderData, "blueprintHeader">;

export const BlueprintFnCard = memo(function BlueprintFnCard({ data }: NodeProps<BlueprintFnNode>) {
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
          <span className="tac-unit-chip" style={{ borderColor: `${unitColor}77`, color: "var(--ink-2)" }}>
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

export const BlueprintHeaderCard = memo(function BlueprintHeaderCard({
  data,
}: NodeProps<BlueprintHeaderNode>) {
  return (
    <div className={`apg-col-header${data.accent ? " is-planned" : ""}`}>
      <div className="apg-col-title">{data.title}</div>
      <div className="apg-col-sub">{data.subtitle}</div>
    </div>
  );
});
