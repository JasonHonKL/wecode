import { memo } from "react";
import { Handle, Position, type Node as FlowNode, type NodeProps } from "@xyflow/react";
import { AlertTriangle, Folder, Maximize2 } from "lucide-react";
import type { ModuleNode } from "../../types/wire";
import type { SymbolOpType } from "../../lib/agentWorkspace";
import { OpTag } from "../OpTag";

/* ==========================================================================
   LEVEL 1: Folder Card on the Whole-Project Map (Concise & Grouped by File!)
   ========================================================================== */

export interface FolderAgentOwner {
  id: string;
  shortLabel: string;
  fullName: string;
  color: string;
  subAgentName?: string;
}

export interface FolderFileGroup {
  filePath: string;
  fileName: string;
  owners: FolderAgentOwner[];
  contested: boolean;
  ops: Array<{ op: SymbolOpType; fnName: string; summary: string }>;
}

export interface FolderMapCardData extends Record<string, unknown> {
  module: ModuleNode;
  fileGroups: FolderFileGroup[];
  contested: boolean;
  dimmed: boolean;
  spotlighted: boolean;
  primaryColor: string;
}

export type FolderMapFlowNode = FlowNode<FolderMapCardData, "folderCard">;

export const FOLDER_W = 316;

export function computeFolderCardHeight(fileGroups: FolderFileGroup[]): number {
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

export const FolderMapCard = memo(function FolderMapCard({ data }: NodeProps<FolderMapFlowNode>) {
  const { module, fileGroups, contested, dimmed, spotlighted, primaryColor } = data;
  const active = fileGroups.length > 0;

  return (
    <div
      className={`tac-sector${active ? " is-active" : " is-clear"}${contested ? " is-contested" : ""}${dimmed ? " is-dimmed" : ""}${spotlighted ? " is-spotlighted" : ""}`}
      style={
        active
          ? {
              borderColor: contested ? "var(--amber)" : `${primaryColor}88`,
              boxShadow: spotlighted
                ? `0 0 0 1.5px ${primaryColor}, var(--shadow-float)`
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
                        style={{ borderColor: `${o.color}66`, color: "var(--ink-2)" }}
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
                    <OpTag op={opItem.op} />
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
