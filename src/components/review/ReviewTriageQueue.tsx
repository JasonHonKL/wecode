import { memo, useState } from "react";
import { AlertTriangle, Check, ChevronDown, ShieldAlert } from "lucide-react";
import { useI18n } from "../../i18n";
import {
  RISK_REASON_LABELS,
  RISK_TIER_LABELS,
  riskReasonsText,
  semanticReviewGroup,
  type RankedSymbol,
  type TriageGroup,
} from "../../lib/reviewTriage";
import { kindLabel, shortenPath } from "../../lib/format";
import type { ReviewRiskTier } from "../../types/wire";

interface ReviewTriageQueueProps {
  groups: TriageGroup[];
  activeFocusId: string | null;
  reviewed: Set<string>;
  onSelect: (symbolId: string) => void;
  onToggleReviewed: (itemId: string) => void;
  reviewIdFor: (symbolId: string) => string;
}

function TriageRow({
  item,
  active,
  checked,
  onSelect,
  onToggleReviewed,
  reviewIdFor,
}: {
  item: RankedSymbol;
  active: boolean;
  checked: boolean;
  onSelect: (symbolId: string) => void;
  onToggleReviewed: (itemId: string) => void;
  reviewIdFor: (symbolId: string) => string;
}) {
  const { t } = useI18n();
  const node = item.symbol.node;
  const risk = item.risk;
  const group = semanticReviewGroup(node.filePath);
  const reasons = riskReasonsText(risk);
  const itemId = reviewIdFor(node.id);
  return (
    <li
      className={`review-triage-item${active ? " is-active" : ""}${checked ? " is-reviewed" : ""}`}
    >
      <button
        type="button"
        role="checkbox"
        aria-checked={checked}
        aria-label={
          checked
            ? t("Mark {name} as not reviewed", { name: node.name })
            : t("Mark {name} as reviewed", { name: node.name })
        }
        className={`review-check review-triage-check${checked ? " is-checked" : ""}`}
        onClick={() => onToggleReviewed(itemId)}
      >
        {checked ? <Check size={11} strokeWidth={2.5} /> : null}
      </button>
      <button
        type="button"
        className="review-triage-main"
        onClick={() => onSelect(node.id)}
        title={`${node.qualifiedName || node.name} · ${risk.tier} (${risk.score})\n${reasons}`}
      >
        <span className={`review-risk-dot is-${risk.tier}`} aria-hidden="true" />
        <span className="review-triage-copy">
          <span className="review-triage-name">{node.name}</span>
          <span className="review-triage-meta">
            <span>{kindLabel(node.kind)}</span>
            <span className="dot-sep">·</span>
            <span className="review-triage-loc">{shortenPath(node.filePath, 34)}:{node.startLine}</span>
            <span className="dot-sep">·</span>
            <span className="review-triage-flow">{group.label}</span>
          </span>
        </span>
      </button>
      <span
        className={`review-risk-pill is-${risk.tier}`}
        title={`${RISK_TIER_LABELS[risk.tier]} · ${t("score {score}", { score: risk.score })}\n${reasons}`}
      >
        {risk.tier === "high" ? (
          <ShieldAlert size={10} aria-hidden="true" />
        ) : risk.tier === "medium" ? (
          <AlertTriangle size={10} aria-hidden="true" />
        ) : null}
        {risk.score}
      </span>
      <span className="review-triage-stats">
        <span className="review-add">+{item.symbol.additions}</span>{" "}
        <span className="review-del">−{item.symbol.deletions}</span>
      </span>
    </li>
  );
}

/** Risk-ranked 3-tier review queue (High → Medium → Low, low auto-collapsed). */
export const ReviewTriageQueue = memo(function ReviewTriageQueue({
  groups,
  activeFocusId,
  reviewed,
  onSelect,
  onToggleReviewed,
  reviewIdFor,
}: ReviewTriageQueueProps) {
  const { t } = useI18n();
  const [lowOpen, setLowOpen] = useState(false);
  if (groups.length === 0) return null;
  const renderItems = (items: RankedSymbol[]) => (
    <ul className="review-triage-list">
      {items.map((item) => (
        <TriageRow
          key={item.symbol.node.id}
          item={item}
          active={activeFocusId === item.symbol.node.id}
          checked={reviewed.has(reviewIdFor(item.symbol.node.id))}
          onSelect={onSelect}
          onToggleReviewed={onToggleReviewed}
          reviewIdFor={reviewIdFor}
        />
      ))}
    </ul>
  );
  const lowGroups = groups.filter((g) => g.tier === "low");
  const openGroups = groups.filter((g) => g.tier !== "low");
  const renderGroup = (group: TriageGroup) => (
    <div key={group.tier} className={`review-triage-group is-${group.tier as ReviewRiskTier}`}>
      <div className="review-triage-group-head">
        <span className={`review-risk-dot is-${group.tier as ReviewRiskTier}`} aria-hidden="true" />
        <span className="review-triage-group-title">{t(group.label)}</span>
        <span className="review-triage-count">{group.items.length}</span>
        {group.tier === "high" ? (
          <span className="review-triage-group-hint">{t("Review these first")}</span>
        ) : null}
      </div>
      {renderItems(group.items)}
    </div>
  );
  return (
    <section className="review-triage" aria-label={t("Risk-ranked triage queue")}>
      <div className="review-triage-head">
        <div>
          <div className="section-label">{t("Triage queue")}</div>
          <p className="review-triage-sub">
            {t("Sorted by blast radius, public API impact and boundary sensitivity — not filenames.")}
          </p>
        </div>
        <div className="review-shortcut-hints" aria-label={t("Keyboard shortcuts")}>
          <span><kbd>J</kbd><kbd>K</kbd> {t("navigate")}</span>
          <span><kbd>V</kbd> {t("reviewed")}</span>
          <span><kbd>C</kbd> {t("note")}</span>
          <span><kbd>R</kbd> {t("fix")}</span>
          <span><kbd>A</kbd> {t("approve")}</span>
        </div>
      </div>
      <div className="review-triage-groups">
        {openGroups.map(renderGroup)}
        {lowGroups.map((group) => (
          <details
            key={group.tier}
            className={`review-triage-group review-triage-low is-${group.tier}`}
            open={openGroups.length === 0 || lowOpen}
            onToggle={(e) => setLowOpen(e.currentTarget.open)}
          >
            <summary className="review-triage-group-head review-triage-low-summary">
              <ChevronDown size={12} className="review-triage-low-chev" aria-hidden="true" />
              <span className="review-risk-dot is-low" aria-hidden="true" />
              <span className="review-triage-group-title">{t(group.label)}</span>
              <span className="review-triage-count">{group.items.length}</span>
              <span className="review-triage-group-hint">{t("Auto-collapsed — docs, tests, leaf helpers")}</span>
            </summary>
            {renderItems(group.items)}
          </details>
        ))}
      </div>
      {groups.some((g) => g.items.some((i) => (i.risk.reasons ?? []).length > 0)) ? (
        <p className="review-triage-legend">
          {Object.entries(RISK_REASON_LABELS)
            .slice(0, 6)
            .map(([key, label]) => (
              <span key={key} title={key}>{t(label)}</span>
            ))}
        </p>
      ) : null}
    </section>
  );
});
