import { useEffect } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  AlertTriangle,
  ChevronRight,
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  LoaderCircle,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import {
  formatPrUpdatedAt,
  prDiffTotals,
  prMergeStateBadge,
  prReviewDecisionBadge,
  prToneClass,
  refreshOpenPrs,
  refreshOpenPrsIfStale,
  useOpenPrs,
} from "../lib/pullRequests";
import { useResizablePanel } from "../hooks/useResizablePanel";
import { useI18n, tCount } from "../i18n";
import { PanelResizeHandle } from "./PanelResizeHandle";
import { PathText } from "./PathText";

interface PullRequestsPanelProps {
  hasSelection: boolean;
  onSwitchToInspector: () => void;
  onClose: () => void;
  /** Jump to Review with the PR's matching local worktree selected (optional). */
  onOpenReviewWorktree?: (path: string) => void;
}

function openExternal(url: string): void {
  void openUrl(url).catch(() => {
    try {
      window.open(url, "_blank", "noopener,noreferrer");
    } catch {
      // ignore popup failures — the link is still visible in the card tooltip
    }
  });
}

/** Live list of the project's open GitHub pull requests (via the local `gh` CLI). */
export function PullRequestsPanel({
  hasSelection,
  onSwitchToInspector,
  onClose,
  onOpenReviewWorktree,
}: PullRequestsPanelProps) {
  const { t } = useI18n();
  const { prs, loading, error } = useOpenPrs();
  // Opening the panel should follow GitHub even if the cached list is old.
  useEffect(() => {
    void refreshOpenPrsIfStale(10_000).catch(() => {});
  }, []);
  const { width, dragging, handleProps } = useResizablePanel({
    storageKey: "wecode.pullRequestsWidth.v1",
    defaultWidth: 344,
    min: 300,
    max: 560,
    edge: "left",
    label: t("Resize pull requests panel"),
  });

  return (
    <aside
      className="inspector pull-requests-panel"
      aria-label={t("Pull requests panel")}
      style={{ width, flex: "0 0 auto" }}
    >
      <PanelResizeHandle edge="left" dragging={dragging} {...handleProps} />

      <div className="inspector-topbar">
        <div className="prs-topbar-title">
          <GitPullRequest size={14} className="prs-topbar-icon" />
          <span className="inspector-crumb">{t("Pull requests")}</span>
        </div>
        <div className="inspector-topbar-actions">
          {hasSelection ? (
            <button
              type="button"
              className="btn btn-quiet btn-sm"
              onClick={onSwitchToInspector}
              title={t("Open AI Explain / Ask for selected symbol")}
            >
              <Sparkles size={12} />
              <span>{t("Explain")}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            onClick={onClose}
            title={t("Close panel")}
            aria-label={t("Close panel")}
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div className="inspector-scroll prs-scroll">
        <div className="prs-hero">
          <div className="prs-hero-top">
            <h3 className="prs-hero-title">
              {loading && prs.length === 0
                ? t("Loading pull requests…")
                : tCount(prs.length, "{n} open pull request", "{n} open pull requests")}
            </h3>
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              onClick={() => void refreshOpenPrs()}
              disabled={loading}
              title={t("Reload open pull requests from GitHub")}
              aria-label={t("Refresh pull requests")}
            >
              <RefreshCw size={13} className={loading ? "spin" : ""} />
            </button>
          </div>
          <div className="prs-hero-summary">
            {t("Live from your GitHub remote via the local gh CLI.")}
          </div>
        </div>

        {error ? (
          <div className="prs-error" role="alert">
            <AlertTriangle size={14} className="prs-alert-icon" />
            <div>
              <strong>{t("Couldn’t load GitHub pull requests")}</strong>
              <div className="prs-error-detail">{error}</div>
              <button type="button" className="link-btn" onClick={() => void refreshOpenPrs()}>
                {t("Try again")}
              </button>
            </div>
          </div>
        ) : loading && prs.length === 0 ? (
          <div className="prs-empty">
            <LoaderCircle size={14} className="spin" /> {t("Loading pull requests…")}
          </div>
        ) : prs.length === 0 ? (
          <div className="prs-empty">
            <span>{t("No open pull requests on this repository.")}</span>
            <span className="prs-empty-hint">{t("Open Review to create one.")}</span>
            <button type="button" className="link-btn" onClick={() => void refreshOpenPrs()}>
              {t("Refresh")}
            </button>
          </div>
        ) : (
          <div className="prs-list">
            {prs.map((pr) => {
              const totals = prDiffTotals(pr.files);
              const reviewBadge = prReviewDecisionBadge(pr.reviewDecision);
              const mergeBadge = prMergeStateBadge(pr.mergeStateStatus);
              const updated = formatPrUpdatedAt(pr.updatedAt);
              const canReviewLocally = Boolean(pr.worktreePath && onOpenReviewWorktree);
              return (
                <article key={pr.number} className="prs-card">
                  <div className="prs-card-top">
                    <span className="pill pill--accent">#{pr.number}</span>
                    {pr.isDraft ? <span className="pill pill--muted">{t("Draft")}</span> : null}
                    {reviewBadge ? (
                      <span className={prToneClass(reviewBadge.tone)}>{reviewBadge.label}</span>
                    ) : null}
                    {mergeBadge ? (
                      <span className="prs-state">{mergeBadge.label}</span>
                    ) : null}
                  </div>
                  <h4 className="prs-title">{pr.title}</h4>
                  <div className="prs-branches">
                    <GitBranch size={11} aria-hidden="true" />
                    <code>{pr.headBranch}</code>
                    <span aria-hidden="true">→</span>
                    <code>{pr.baseBranch}</code>
                  </div>
                  <div className="prs-stats">
                    <span className="prs-meta-author">{pr.author || t("unknown")}</span>
                    {updated ? (
                      <>
                        <span className="dot-sep" aria-hidden="true">
                          ·
                        </span>
                        <span title={pr.updatedAt}>{updated}</span>
                      </>
                    ) : null}
                    {totals.files > 0 ? (
                      <details className="prs-files-disclosure">
                        <summary className="prs-files-summary">
                          <ChevronRight size={11} className="prs-files-chev" aria-hidden="true" />
                          <span>
                            {tCount(totals.files, "{n} file", "{n} files")}
                          </span>
                          <span className="is-add">+{totals.additions}</span>
                          <span className="is-del">−{totals.deletions}</span>
                        </summary>
                        <div className="prs-files">
                          {pr.files.map((f) => (
                            <div key={f.path} className="prs-file">
                              <PathText path={f.path} maxDirChars={22} />
                              <span className="is-add">+{f.additions}</span>
                              <span className="is-del">−{f.deletions}</span>
                            </div>
                          ))}
                        </div>
                      </details>
                    ) : null}
                  </div>
                  <div className="prs-foot">
                    {canReviewLocally && pr.worktreePath ? (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm prs-review-btn"
                        onClick={() => onOpenReviewWorktree?.(pr.worktreePath as string)}
                        title={t("Open this pull request in Review with its local worktree")}
                      >
                        <FolderGit2 size={12} aria-hidden="true" /> {t("Review locally")}
                      </button>
                    ) : pr.worktreePath ? (
                      <span className="prs-wt" title={pr.worktreePath}>
                        <FolderGit2 size={10} aria-hidden="true" /> {t("local worktree")}
                      </span>
                    ) : (
                      <span className="prs-nowt">{t("No local worktree")}</span>
                    )}
                    <button
                      type="button"
                      className="btn btn-quiet btn-sm prs-open"
                      onClick={() => openExternal(pr.url)}
                      title={t("Open this pull request on GitHub")}
                    >
                      {t("Open on GitHub")} <ExternalLink size={10} aria-hidden="true" />
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </aside>
  );
}
