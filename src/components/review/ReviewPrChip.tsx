import { useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ExternalLink, GitPullRequest, MessageSquare } from "lucide-react";
import {
  formatPrUpdatedAt,
  prMergeStateBadge,
  prPrimaryBadge,
  prReviewDecisionBadge,
  type PrTone,
} from "../../lib/pullRequests";
import { useI18n } from "../../i18n";
import type { OpenPullRequest } from "../../types/wire";
import { useDismiss } from "./overlayHooks";

interface ReviewPrChipProps {
  pr: OpenPullRequest;
  /** Opens the calm Submit review dialog. */
  onSubmitReview: () => void;
}

function pillToneClass(tone: PrTone): string {
  if (tone === "ok") return "pill pill--ok";
  if (tone === "warn") return "pill pill--warn";
  if (tone === "danger") return "pill pill--danger";
  return "pill pill--muted";
}

function openExternal(url: string): void {
  if (!url) return;
  void openUrl(url).catch(() => {
    try {
      window.open(url, "_blank", "noopener,noreferrer");
    } catch {
      // ignore popup/open failures — the URL is visible in the popover
    }
  });
}

/** Compact GitHub PR chip for the Review toolbar: state + popover with Submit review. */
export function ReviewPrChip({ pr, onSubmitReview }: ReviewPrChipProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  useDismiss(open, () => setOpen(false), wrapRef);

  const primary = prPrimaryBadge(pr);
  const reviewBadge = prReviewDecisionBadge(pr.reviewDecision);
  const mergeBadge = prMergeStateBadge(pr.mergeStateStatus);
  const updated = formatPrUpdatedAt(pr.updatedAt);

  return (
    <div
      className={`popover-wrap review-pr-chip-wrap${open ? " is-open" : ""}`}
      ref={wrapRef}
    >
      <button
        type="button"
        className="review-pr-chip"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={t("Pull request #{n}: {title}", { n: pr.number, title: pr.title })}
      >
        <span className="review-pr-chip-num">
          <GitPullRequest size={12} aria-hidden="true" />#{pr.number}
        </span>
        <span className={`review-pr-chip-state is-${primary.tone}`}>{primary.label}</span>
      </button>
      <button
        type="button"
        className="icon-btn icon-btn--sm review-pr-chip-ext"
        onClick={() => openExternal(pr.url)}
        title={t("Open pull request #{n} on GitHub", { n: pr.number })}
        aria-label={t("Open pull request #{n} on GitHub", { n: pr.number })}
      >
        <ExternalLink size={12} aria-hidden="true" />
      </button>

      {open ? (
        <div
          className="popover review-pr-pop"
          role="dialog"
          aria-label={t("Pull request #{n}", { n: pr.number })}
        >
          <div className="review-pr-pop-head">
            <span className="pill pill--accent">#{pr.number}</span>
            {pr.isDraft ? <span className="pill">{t("Draft")}</span> : null}
            {reviewBadge ? (
              <span className={pillToneClass(reviewBadge.tone)}>{reviewBadge.label}</span>
            ) : null}
            {mergeBadge ? (
              <span className={pillToneClass(mergeBadge.tone)}>{mergeBadge.label}</span>
            ) : null}
          </div>
          <div className="review-pr-pop-title">{pr.title}</div>
          <div className="review-pr-pop-branches">
            <code>{pr.headBranch}</code>
            <span aria-hidden="true">→</span>
            <code>{pr.baseBranch}</code>
          </div>
          <div className="review-pr-pop-meta">
            <span>{pr.author || t("unknown")}</span>
            {updated ? (
              <>
                <span className="dot-sep" aria-hidden="true">
                  ·
                </span>
                <span title={pr.updatedAt}>{t("Updated {time}", { time: updated })}</span>
              </>
            ) : null}
          </div>
          <div className="review-pr-pop-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm review-submit-open-btn"
              onClick={() => {
                setOpen(false);
                onSubmitReview();
              }}
            >
              <MessageSquare size={12} aria-hidden="true" /> {t("Submit review")}
            </button>
            <button
              type="button"
              className="btn btn-quiet btn-sm"
              onClick={() => openExternal(pr.url)}
            >
              {t("Open on GitHub")} <ExternalLink size={11} aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
