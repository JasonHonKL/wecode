import { Fragment } from "react";
import { ArrowRight, CornerDownRight } from "lucide-react";
import { edgeSummary } from "../lib/citations";
import { rootKindHint, rootKindLabel } from "../lib/entries";
import { kindLabel, shortenPath } from "../lib/format";
import { edgeColor, edgeLabel } from "../lib/kindMeta";
import type { EntryPath, NodeRef } from "../types/wire";
import type { Selection } from "../types/ui";
import { KindGlyph } from "./KindGlyph";
import { tCount, useI18n } from "../i18n";

interface EntryPathStripProps {
  entryPath: EntryPath;
  index: number;
  selection: Selection | null;
  onSelectNode: (id: string) => void;
}

/** One upstream entry → target call chain rendered as a horizontal steps strip. */
export function EntryPathStrip({ entryPath, index, selection, onSelectNode }: EntryPathStripProps) {
  const { t } = useI18n();
  const { entry, rootKind, path } = entryPath;
  const nodes: NodeRef[] = path.nodes.length > 0 ? path.nodes : [entry];
  const edges = path.edges ?? [];
  const steps = nodes.length;
  const single = steps === 1;
  const kindText = rootKindLabel(rootKind);
  const hint = rootKindHint(rootKind);
  const targetNode = nodes[nodes.length - 1];

  return (
    <div className="entry-path">
      <div className="entry-path-head">
        <span className="entry-path-label">{t("Path {n}", { n: index + 1 })}</span>
        <span className="dot-sep" aria-hidden="true">
          ·
        </span>
        <span className={`entry-root-pill entry-root-pill--${rootKind}`} title={hint}>
          {kindText}
        </span>
        <span className="entry-path-sep" aria-hidden="true">
          →
        </span>
        <span className="entry-path-label">{tCount(steps, "{n} step", "{n} steps")}</span>
      </div>

      <div className="flow-strip entry-path-strip">
        {nodes.map((n, i) => {
          const isEntry = i === 0;
          const isTarget = i === nodes.length - 1;
          const edge = i > 0 ? edges[i - 1] : null;
          const selected = selection?.kind === "node" && selection.id === n.id;
          const classes = [
            "flow-card",
            "entry-flow-card",
            isEntry ? `entry-flow-card--entry entry-flow-card--${rootKind}` : "",
            isTarget && !single ? "entry-flow-card--target" : "",
            selected ? "is-selected" : "",
          ]
            .filter(Boolean)
            .join(" ");
          return (
            <Fragment key={`${n.id}-${i}`}>
              {i > 0 ? (
                <div className="flow-connector entry-path-connector">
                  <span
                    className="flow-edge-label"
                    title={
                      edge
                        ? `${edgeLabel(edge.kind)}${
                            edge.line != null ? ` · ${t("line {line}", { line: edge.line })}` : ""
                          }`
                        : t("step")
                    }
                  >
                    <span
                      className="edge-dot"
                      style={{ background: edgeColor(edge?.kind) }}
                      aria-hidden="true"
                    />
                    {edge ? edgeSummary([edge]) : "→"}
                  </span>
                  <div className="flow-arrow">
                    <span className="flow-arrow-line" />
                    <ArrowRight size={14} className="flow-arrow-head" />
                  </div>
                </div>
              ) : null}
              <button
                type="button"
                className={classes}
                onClick={() => onSelectNode(n.id)}
                title={`${n.qualifiedName || n.name}\n${n.filePath}:${n.startLine}\n${t("Click to select")}`}
              >
                {isEntry ? (
                  <div className="entry-card-root-row" title={hint}>
                    <span className={`entry-root-pill entry-root-pill--${rootKind}`}>{kindText}</span>
                    <span className="entry-root-hint">{hint}</span>
                  </div>
                ) : null}
                <div className="flow-card-top">
                  <KindGlyph kind={n.kind} size="sm" />
                  <span className="flow-card-name" title={n.qualifiedName || n.name}>
                    {n.name}
                  </span>
                </div>
                <div className="flow-card-kind">
                  {kindLabel(n.kind)}
                  {n.isExported ? ` · ${t("exported")}` : ""}
                  {isTarget && !single ? ` · ${t("target")}` : ""}
                </div>
                {n.signature ? (
                  <div className="flow-card-sig" title={n.signature}>
                    {n.signature}
                  </div>
                ) : null}
                <div className="flow-card-loc" title={`${n.filePath}:${n.startLine}`}>
                  {shortenPath(n.filePath, 30)}:{n.startLine}
                </div>
              </button>
            </Fragment>
          );
        })}
      </div>

      {single ? (
        <div className="entry-self-note">
          <CornerDownRight size={12} aria-hidden="true" />
          <span>
            <strong>{targetNode.name}</strong>{" "}
            {t("is itself an entry point — nothing else in the graph calls it, so the chain has a single step.")}
          </span>
        </div>
      ) : null}
    </div>
  );
}
