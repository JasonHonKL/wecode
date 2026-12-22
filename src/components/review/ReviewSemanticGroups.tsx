import { memo, useMemo } from "react";
import { ChevronDown, FolderTree, Layers } from "lucide-react";
import { useI18n } from "../../i18n";
import { kindLabel, shortenPath } from "../../lib/format";
import {
  RISK_TIER_LABELS,
  riskReasonsText,
  type SemanticFlowGroup,
} from "../../lib/reviewTriage";
import type { ReviewRiskAssessment } from "../../types/wire";

interface ReviewSemanticGroupsProps {
  groups: SemanticFlowGroup[];
  riskMap: Map<string, ReviewRiskAssessment>;
  activeFocusId: string | null;
  reviewed: Set<string>;
  reviewIdFor: (symbolId: string) => string;
  onSelect: (symbolId: string) => void;
  onToggleReviewed: (itemId: string) => void;
}

/** Cross-file hunk grouping by semantic feature/flow (e.g. IPC Contract, Rust Handler, UI Component). */
export const ReviewSemanticGroups = memo(function ReviewSemanticGroups({
  groups,
  riskMap,
  activeFocusId,
  reviewed,
  reviewIdFor,
  onSelect,
  onToggleReviewed,
}: ReviewSemanticGroupsProps) {
  const { t } = useI18n();
  const enriched = useMemo(
    () =>
      groups.map((group) => {
        const files = Array.from(new Set(group.symbols.map((item) => item.symbol.node.filePath))).sort();
        const high = group.symbols.filter(
          (item) => (riskMap.get(item.symbol.node.id)?.tier ?? item.risk.tier) === "high",
        ).length;
        const additions = group.symbols.reduce((sum, item) => sum + (item.symbol.additions ?? 0), 0);
        const deletions = group.symbols.reduce((sum, item) => sum + (item.symbol.deletions ?? 0), 0);
        return { group, files, high, additions, deletions };
      }),
    [groups, riskMap],
  );
  if (enriched.length === 0) return null;
  return (
    <section className="review-flows" aria-label={t("Semantic change groups")}>
      <div className="review-flows-head">
        <div>
          <div className="section-label">{t("Semantic change groups")}</div>
          <p className="review-flows-sub">
            {t("Related hunks across files grouped by feature / flow rather than raw file paths.")}
          </p>
        </div>
        <span className="review-flows-total">
          <Layers size={12} aria-hidden="true" /> {enriched.length} {t("flows")}
        </span>
      </div>
      <div className="review-flows-grid">
        {enriched.map(({ group, files, high, additions, deletions }) => (
          <details
            key={group.id}
            id={`review-flow-${group.id}`}
            className={`review-flow-card${high > 0 ? " has-high" : ""}`}
            open
          >
            <summary className="review-flow-head">
              <ChevronDown size={12} className="review-flow-chev" aria-hidden="true" />
              <span className="review-flow-title">{t(group.label)}</span>
              <span className="review-flow-count">{group.symbols.length}</span>
              {high > 0 ? (
                <span className="review-risk-pill is-high">
                  {t("High")} {high}
                </span>
              ) : null}
              <span className="review-flows-stats">
                <span className="review-add">+{additions}</span>{" "}
                <span className="review-del">−{deletions}</span>
              </span>
            </summary>
            <div className="review-flow-files" title={files.join("\n")}>
              <FolderTree size={11} aria-hidden="true" />
              <span>
                {files.length} {t("files")}:
              </span>
              {files.slice(0, 4).map((file) => (
                <code key={file} className="review-flow-file">{shortenPath(file, 28)}</code>
              ))}
              {files.length > 4 ? (
                <span className="review-flow-file-more">+{files.length - 4}</span>
              ) : null}
            </div>
            <ul className="review-flow-items">
              {group.symbols.map((item) => {
                const node = item.symbol.node;
                const risk = riskMap.get(node.id) ?? item.risk;
                const itemId = reviewIdFor(node.id);
                const checked = reviewed.has(itemId);
                const active = activeFocusId === node.id;
                return (
                  <li
                    key={node.id}
                    className={`review-flow-item${active ? " is-active" : ""}${checked ? " is-reviewed" : ""}`}
                  >
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      className={`review-check review-triage-check${checked ? " is-checked" : ""}`}
                      onClick={() => onToggleReviewed(itemId)}
                      aria-label={
                        checked
                          ? t("Mark {name} as not reviewed", { name: node.name })
                          : t("Mark {name} as reviewed", { name: node.name })
                      }
                    >
                      {checked ? "✓" : null}
                    </button>
                    <button
                      type="button"
                      className="review-flow-item-main"
                      onClick={() => onSelect(node.id)}
                      title={`${node.qualifiedName || node.name} · ${node.filePath}:${node.startLine}\n${riskReasonsText(risk)}`}
                    >
                      <span className={`review-risk-pill is-${risk.tier}`}>
                        {t(RISK_TIER_LABELS[risk.tier])}
                      </span>
                      <span className="review-flow-item-copy">
                        <span className="review-flow-item-name">{node.name}</span>
                        <span className="review-flow-item-meta">
                          {kindLabel(node.kind)} · <code>{shortenPath(node.filePath, 32)}</code>:{node.startLine}
                        </span>
                      </span>
                      <span className="review-flow-item-stats">
                        <span className="review-add">+{item.symbol.additions}</span>{" "}
                        <span className="review-del">−{item.symbol.deletions}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </details>
        ))}
      </div>
    </section>
  );
});
