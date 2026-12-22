import { useId, useMemo } from "react";
import { FileCode, Sparkles } from "lucide-react";
import { kindLabel, shortenPath } from "../../lib/format";
import { edgeColor, edgeLabel } from "../../lib/kindMeta";
import { t, useI18n } from "../../i18n";
import { changeKindLabel } from "../../lib/prReview";
import { RISK_REASON_LABELS, RISK_TIER_LABELS, riskReasonsText } from "../../lib/reviewTriage";
import type { ReviewGraphLayout, ReviewLayoutEdge, ReviewLayoutNode } from "../../lib/reviewLayout";
import type { ReviewRiskAssessment } from "../../types/wire";
import { KindGlyph } from "../KindGlyph";
import { PathText } from "../PathText";

interface ReviewGraphProps {
  layout: ReviewGraphLayout;
  /** Focus-mode neighbor card click → open in Symbol view. */
  onOpenNeighbor: (id: string) => void;
  /** All-changes card click → focus that change and switch to Focus mode. */
  onFocusSymbol: (id: string) => void;
  /** Changed symbol ids that already have a fresh explanation (shows a quiet sparkle dot). */
  explainedIds?: Set<string>;
  /** Isolated focus fallback → switch to the All changes overview. */
  onSeeAllChanges?: () => void;
  /** Risk assessment keyed by symbol id (risk dots + titles on changed cards). */
  riskById?: Map<string, ReviewRiskAssessment>;
}

function safeIdPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "");
}

function neighborTitle(item: ReviewLayoutNode): string {
  const node = item.node;
  const side = item.side === "caller" ? t("Caller") : t("Callee");
  return [
    `${node.qualifiedName || node.name} — ${side}`,
    `${node.filePath}:${node.startLine}`,
    t("Click to open in Symbol view"),
  ].join("\n");
}

function changedTitle(item: ReviewLayoutNode, risk?: ReviewRiskAssessment): string {
  const node = item.node;
  return [
    `${node.qualifiedName || node.name} — ${changeKindLabel(item.change ?? "modified")}`,
    risk
      ? `${risk.tier.toUpperCase()} risk · ${risk.score} · ${riskReasonsText(risk) || RISK_REASON_LABELS.leaf_helper}`
      : null,
    `${node.filePath}:${node.startLine}`,
    t("Click to focus this change"),
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Canvas content for the Review graph (rendered inside FlowViewport). Pure HTML cards
 * positioned deterministically plus an SVG edge layer with arrow markers.
 */
export function ReviewGraph({
  layout,
  onOpenNeighbor,
  onFocusSymbol,
  explainedIds,
  onSeeAllChanges,
  riskById,
}: ReviewGraphProps) {
  const { t: tr } = useI18n();
  const rawUid = useId();
  const uid = useMemo(() => `review-${safeIdPart(rawUid)}`, [rawUid]);
  const markerKinds = useMemo(
    () => Array.from(new Set(layout.edges.map((e) => e.kind))).sort(),
    [layout],
  );
  const markerId = (kind: string) => `${uid}-arrow-${safeIdPart(kind)}`;
  const isFocus = layout.mode === "focus";

  return (
    <div
      className={`review-graph-inner is-${layout.mode}`}
      style={{ width: layout.width, height: layout.height }}
      role="group"
      aria-label={
        isFocus
          ? tr("Focused change and its direct neighbors")
          : tr("All changed symbols grouped by file")
      }
    >
      <svg
        className="review-graph-edges"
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
        {layout.edges.map((edge: ReviewLayoutEdge) => (
          <path
            key={edge.id}
            d={edge.path}
            fill="none"
            className={`review-gedge${isFocus ? " is-focus" : " is-subtle"}`}
            style={{ stroke: edge.color }}
            strokeWidth={isFocus ? 1.7 : 1.3}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeOpacity={isFocus ? 0.88 : 0.45}
            markerEnd={`url(#${markerId(edge.kind)})`}
          />
        ))}
      </svg>

      {isFocus ? (
        <div className="review-gedge-labels" aria-hidden="true">
          {layout.edges.map((edge) => {
            if (!edge.label) return null;
            const title = edge.edges
              .map((e) =>
                e.line != null
                  ? tr("{kind} at line {line}", { kind: edgeLabel(e.kind), line: e.line })
                  : edgeLabel(e.kind),
              )
              .join("\n");
            return (
              <span
                key={edge.id}
                className="review-gedge-label"
                style={{ left: edge.labelX, top: edge.labelY }}
                title={title}
              >
                <span className="edge-dot" style={{ background: edge.color }} />
                <span className="review-gedge-label-text">{edge.label}</span>
              </span>
            );
          })}
        </div>
      ) : null}

      {layout.fileHeaders.map((header) => (
        <div
          key={header.path}
          className="review-all-file"
          style={{ left: header.x, top: header.y, width: header.w }}
          title={header.path}
        >
          <FileCode size={12} aria-hidden="true" />
          <PathText path={header.path} maxDirChars={16} className="review-all-file-path" />
        </div>
      ))}

      {layout.moreNotes.map((note, i) => (
        <div
          key={`more-${i}`}
          className={`review-gmore is-${note.align}`}
          style={{ left: note.x, top: note.y, width: note.w }}
        >
          {note.text}
        </div>
      ))}

      {layout.emptyNote ? (
        <div
          className="review-gempty-wrap"
          style={{
            left: layout.emptyNote.x,
            top: layout.emptyNote.y,
            width: layout.emptyNote.w,
          }}
        >
          <div className="review-gempty" role="note">
            {layout.emptyNote.text}
          </div>
          {onSeeAllChanges ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm review-gempty-btn"
              onClick={onSeeAllChanges}
            >
              {tr("See all changes")}
            </button>
          ) : null}
        </div>
      ) : null}

      {layout.nodes.map((item) => {
        const node = item.node;
        const loc = `${node.filePath}:${node.startLine}`;
        const risk = riskById?.get(node.id) ?? null;

        if (item.role === "focus") {
          const change = item.change ?? "modified";
          const explained = Boolean(explainedIds?.has(node.id));
          return (
            <div
              key={node.id}
              className="review-gnode review-gnode--focus"
              style={{ left: item.x, top: item.y, width: item.w, height: item.h }}
              role="group"
              aria-label={tr("Focused change: {name}, {change}", {
                name: node.name,
                change: changeKindLabel(change),
              })}
              title={[
                node.qualifiedName || node.name,
                risk ? `${tr(RISK_TIER_LABELS[risk.tier])} · ${risk.score}` : null,
                loc,
              ]
                .filter(Boolean)
                .join("\n")}
            >
              <div className="review-gnode-top">
                <span className="review-gnode-tags">
                  <span className={`review-gbadge is-${change}`}>{changeKindLabel(change)}</span>
                  {risk ? (
                    <span className={`review-risk-pill is-${risk.tier}`} title={riskReasonsText(risk)}>
                      {risk.tier}
                    </span>
                  ) : null}
                  {explained ? (
                    <span className="review-explained-dot" title={tr("Explanation ready")}>
                      <Sparkles size={9} aria-hidden="true" />
                    </span>
                  ) : null}
                </span>
                <span className="review-gstats">
                  <span className="review-add">+{item.additions}</span>{" "}
                  <span className="review-del">−{item.deletions}</span>
                </span>
              </div>
              <div className="review-gnode-row">
                <KindGlyph kind={node.kind} size="sm" />
                <span className="review-gnode-name">{node.name}</span>
              </div>
              <div className="review-gnode-meta">
                <span>{kindLabel(node.kind)}</span>
                <span className="review-gnode-dot" aria-hidden="true">
                  ·
                </span>
                <span className="review-gnode-loc" title={loc}>
                  {shortenPath(node.filePath, 28)}:{node.startLine}
                </span>
              </div>
            </div>
          );
        }

        if (item.role === "neighbor") {
          return (
            <button
              key={node.id}
              type="button"
              className={`review-gnode review-gnode--neighbor is-${item.side ?? "caller"}`}
              style={{ left: item.x, top: item.y, width: item.w, height: item.h }}
              onClick={() => onOpenNeighbor(node.id)}
              title={neighborTitle(item)}
              aria-label={tr("Open {name} in Symbol view", { name: node.name })}
            >
              <span className="review-gnode-row">
                <KindGlyph kind={node.kind} size="xs" />
                <span className="review-gnode-name">{node.name}</span>
              </span>
              <span className="review-gnode-meta">
                <span>{kindLabel(node.kind)}</span>
                <span className="review-gnode-dot" aria-hidden="true">
                  ·
                </span>
                <span className="review-gnode-loc" title={loc}>
                  {shortenPath(node.filePath, 22)}:{node.startLine}
                </span>
              </span>
            </button>
          );
        }

        const change = item.change ?? "modified";
        const explained = Boolean(explainedIds?.has(node.id));
        return (
          <button
            key={node.id}
            type="button"
            className="review-gnode review-gnode--all"
            style={{ left: item.x, top: item.y, width: item.w, height: item.h }}
            onClick={() => onFocusSymbol(node.id)}
            title={changedTitle(item, risk ?? undefined)}
            aria-label={tr("Focus the {change} symbol {name}", {
              change: changeKindLabel(change),
              name: node.name,
            })}
          >
            <span className="review-gnode-top">
              <span className="review-gnode-tags">
                <span className={`review-gbadge is-${change}`}>{changeKindLabel(change)}</span>
                {risk ? (
                  <span className={`review-risk-dot is-${risk.tier}`} title={riskReasonsText(risk)} aria-hidden="true" />
                ) : null}
                {explained ? (
                  <span className="review-explained-dot" title={tr("Explanation ready")}>
                    <Sparkles size={9} aria-hidden="true" />
                  </span>
                ) : null}
              </span>
              <span className="review-gstats">
                <span className="review-add">+{item.additions}</span>{" "}
                <span className="review-del">−{item.deletions}</span>
              </span>
            </span>
            <span className="review-gnode-row">
              <KindGlyph kind={node.kind} size="xs" />
              <span className="review-gnode-name">{node.name}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
