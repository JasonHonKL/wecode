import { AlertTriangle, Check, ExternalLink, GitPullRequest, RefreshCw } from "lucide-react";
import { tCount, useI18n } from "../../i18n";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  formatPrUpdatedAt,
  prDiffTotals,
  prMergeStateBadge,
  prReviewDecisionBadge,
  prToneClass,
} from "../../lib/pullRequests";
import { headOidMatchesLocal, shortHead } from "../../lib/githubPr";
import type { OpenPullRequest } from "../../types/wire";

interface ReviewGitHubPrProps {
  pr: OpenPullRequest;
  /** Local worktree HEAD (short or full SHA). */
  worktreeHead?: string | null;
  /** Number of uncommitted files in the local worktree. */
  dirtyFiles?: number | null;
  onRefresh?: () => void;
  refreshing?: boolean;
}

function openExternal(url: string): void {
  if (!url) return;
  void openUrl(url).catch(() => {
    try {
      window.open(url, "_blank", "noopener,noreferrer");
    } catch {
      // ignore popup failures — the link is still visible in the title tooltip
    }
  });
}

/**
 * Live GitHub PR summary shown in Review when the selected worktree matches an open PR.
 * Mirrors GitHub's own PR identity/status and calls out when local changes are not on GitHub.
 */
export function ReviewGitHubPr({
  pr,
  worktreeHead,
  dirtyFiles,
  onRefresh,
  refreshing = false,
}: ReviewGitHubPrProps) {
  const { t } = useI18n();
  const totals = prDiffTotals(pr.files);
  const updated = formatPrUpdatedAt(pr.updatedAt);
  const reviewBadge = prReviewDecisionBadge(pr.reviewDecision);
  const mergeBadge = prMergeStateBadge(pr.mergeStateStatus);
  const dirty = Number.isFinite(dirtyFiles) ? Math.max(0, Number(dirtyFiles)) : 0;
  const headMatches = headOidMatchesLocal(pr.headRefOid, worktreeHead);

  const notes: string[] = [];
  if (headMatches === false) {
    notes.push(
      t(
        "Local HEAD {local} differs from the GitHub PR head {remote} — the review below reflects your local worktree.",
        {
          local: shortHead(worktreeHead) || t("unknown"),
          remote: shortHead(pr.headRefOid) || t("unknown"),
        },
      ),
    );
  }
  if (dirty > 0) {
    notes.push(
      tCount(
        dirty,
        "{n} uncommitted file is not in the GitHub PR — the review below includes it.",
        "{n} uncommitted files are not in the GitHub PR — the review below includes them.",
      ),
    );
  }

  const syncTone = dirty > 0 || headMatches === false ? "warn" : headMatches === true ? "ok" : null;
  const syncLabel =
    dirty > 0
      ? t("Local changes not on GitHub")
      : headMatches === false
        ? t("Different commit than GitHub")
        : headMatches === true
          ? t("In sync with GitHub")
          : null;

  return (
    <section
      className="review-gh-pr"
      aria-label={t("GitHub pull request #{n}", { n: pr.number })}
    >
      <div className="review-gh-pr-main">
        <div className="review-gh-pr-top">
          <span className="review-gh-pr-num">
            <GitPullRequest size={12} aria-hidden="true" />#{pr.number}
          </span>
          <button
            type="button"
            className="review-gh-pr-title"
            onClick={() => openExternal(pr.url)}
            title={t("Open pull request #{n} on GitHub", { n: pr.number })}
          >
            <span>{pr.title}</span>
            <ExternalLink size={11} aria-hidden="true" />
          </button>
          {pr.isDraft ? <span className="pill pill--muted">{t("Draft")}</span> : null}
          {reviewBadge ? (
            <span className={prToneClass(reviewBadge.tone)}>{reviewBadge.label}</span>
          ) : null}
          {mergeBadge ? (
            <span className={prToneClass(mergeBadge.tone)}>{mergeBadge.label}</span>
          ) : null}
        </div>
        <div className="review-gh-pr-meta">
          <span>{pr.author || t("unknown")}</span>
          <span className="dot-sep" aria-hidden="true">
            ·
          </span>
          <span className="review-gh-pr-branches">
            <code>{pr.headBranch}</code>
            <span aria-hidden="true"> → </span>
            <code>{pr.baseBranch}</code>
          </span>
          {totals.files > 0 ? (
            <>
              <span className="dot-sep" aria-hidden="true">
                ·
              </span>
              <span className="review-gh-pr-stats">
                <span>{tCount(totals.files, "{n} file", "{n} files")}</span>{" "}
                <span className="review-add">+{totals.additions}</span>{" "}
                <span className="review-del">−{totals.deletions}</span>
              </span>
            </>
          ) : null}
          {updated ? (
            <>
              <span className="dot-sep" aria-hidden="true">
                ·
              </span>
              <span title={pr.updatedAt}>{t("Updated {time}", { time: updated })}</span>
            </>
          ) : null}
        </div>
      </div>

      <div className="review-gh-pr-side">
        {syncLabel && syncTone ? (
          <span className={`review-gh-sync is-${syncTone}`} title={notes.join(" ") || syncLabel}>
            {syncTone === "ok" ? (
              <Check size={11} aria-hidden="true" />
            ) : (
              <AlertTriangle size={11} aria-hidden="true" />
            )}
            {syncLabel}
          </span>
        ) : null}
        {onRefresh ? (
          <button
            type="button"
            className="icon-btn icon-btn--sm review-gh-refresh"
            onClick={onRefresh}
            disabled={refreshing}
            title={t("Refresh GitHub pull request data")}
            aria-label={t("Refresh GitHub pull request data")}
          >
            <RefreshCw size={12} className={refreshing ? "spin" : ""} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      {notes.map((note, i) => (
        <p key={i} className="review-gh-pr-note" role="note">
          <AlertTriangle size={11} aria-hidden="true" />
          <span>{note}</span>
        </p>
      ))}
    </section>
  );
}
