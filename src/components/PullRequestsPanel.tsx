import { openUrl } from "@tauri-apps/plugin-opener";
import {
  AlertTriangle,
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  LoaderCircle,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import { refreshOpenPrs, useOpenPrs } from "../lib/pullRequests";
import { useResizablePanel } from "../hooks/useResizablePanel";
import { PanelResizeHandle } from "./PanelResizeHandle";
import { PathText } from "./PathText";

interface PullRequestsPanelProps {
  hasSelection: boolean;
  onSwitchToInspector: () => void;
  onClose: () => void;
}

/** Live list of the project's open GitHub pull requests (via the local `gh` CLI). */
export function PullRequestsPanel({ hasSelection, onSwitchToInspector, onClose }: PullRequestsPanelProps) {
  const { prs, loading, error } = useOpenPrs();
  const { width, dragging, handleProps } = useResizablePanel({
    storageKey: "wecode.pullRequestsWidth.v1",
    defaultWidth: 344,
    min: 300,
    max: 560,
    edge: "left",
    label: "Resize pull requests panel",
  });

  return (
    <aside
      className="inspector pull-requests-panel"
      aria-label="Pull requests panel"
      style={{ width, flex: "0 0 auto" }}
    >
      <PanelResizeHandle edge="left" dragging={dragging} {...handleProps} />

      <div className="inspector-topbar">
        <div className="prs-topbar-title">
          <GitPullRequest size={14} className="prs-topbar-icon" />
          <span className="inspector-crumb">Pull requests</span>
        </div>
        <div className="inspector-topbar-actions">
          {hasSelection ? (
            <button
              type="button"
              className="btn btn-quiet btn-sm"
              onClick={onSwitchToInspector}
              title="Open AI Explain / Ask for selected symbol"
            >
              <Sparkles size={12} />
              <span>Explain</span>
            </button>
          ) : null}
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            onClick={onClose}
            title="Close panel"
            aria-label="Close panel"
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div className="inspector-scroll prs-scroll">
        <div className="prs-hero">
          <div className="prs-hero-top">
            <span className="pill pill--accent">GitHub PRs</span>
            <button
              type="button"
              className="btn btn-quiet btn-sm"
              onClick={() => void refreshOpenPrs()}
              disabled={loading}
              title="Reload open pull requests from GitHub"
            >
              <RefreshCw size={12} className={loading ? "spin" : ""} /> Refresh
            </button>
          </div>
          <h3 className="prs-hero-title">
            {loading && prs.length === 0
              ? "Loading pull requests…"
              : `${prs.length} open pull request${prs.length === 1 ? "" : "s"}`}
          </h3>
          <div className="prs-hero-summary">
            Live from the project’s GitHub remote via the local <code>gh</code> CLI.
          </div>
        </div>

        {error ? (
          <div className="prs-error" role="alert">
            <AlertTriangle size={14} className="prs-alert-icon" />
            <div>
              <strong>Couldn’t load GitHub pull requests</strong>
              <div className="prs-error-detail">{error}</div>
              <button type="button" className="link-btn" onClick={() => void refreshOpenPrs()}>
                Try again
              </button>
            </div>
          </div>
        ) : loading && prs.length === 0 ? (
          <div className="prs-empty">
            <LoaderCircle size={14} className="spin" /> Loading pull requests…
          </div>
        ) : prs.length === 0 ? (
          <div className="prs-empty">
            No open pull requests on this repository.
            <button type="button" className="link-btn" onClick={() => void refreshOpenPrs()}>
              Refresh
            </button>
          </div>
        ) : (
          <div className="prs-list">
            {prs.map((pr) => {
              const adds = pr.files.reduce((sum, f) => sum + f.additions, 0);
              const dels = pr.files.reduce((sum, f) => sum + f.deletions, 0);
              return (
                <article key={pr.number} className="prs-card">
                  <div className="prs-card-top">
                    <span className="pill pill--accent">#{pr.number}</span>
                    {pr.isDraft ? <span className="pill">Draft</span> : null}
                    {pr.reviewDecision ? (
                      <span className="pill pill--ok">{pr.reviewDecision.toLowerCase()}</span>
                    ) : null}
                    {pr.mergeStateStatus ? (
                      <span className="prs-state">
                        {pr.mergeStateStatus.toLowerCase().replace(/_/g, " ")}
                      </span>
                    ) : null}
                  </div>
                  <h4 className="prs-title">{pr.title}</h4>
                  <div className="prs-branches">
                    <GitBranch size={11} />
                    <code>{pr.headBranch}</code>
                    <span>→</span>
                    <code>{pr.baseBranch}</code>
                  </div>
                  <div className="prs-stats">
                    <span>{pr.author || "unknown"}</span>
                    <span>
                      {pr.files.length} file{pr.files.length === 1 ? "" : "s"}
                    </span>
                    {pr.files.length > 0 ? (
                      <>
                        <span className="is-add">+{adds}</span>
                        <span className="is-del">−{dels}</span>
                      </>
                    ) : null}
                  </div>
                  {pr.files.length > 0 ? (
                    <div className="prs-files">
                      {pr.files.slice(0, 3).map((f) => (
                        <div key={f.path} className="prs-file">
                          <PathText path={f.path} maxDirChars={22} />
                          <span className="is-add">+{f.additions}</span>
                          <span className="is-del">−{f.deletions}</span>
                        </div>
                      ))}
                      {pr.files.length > 3 ? (
                        <div className="prs-more">
                          +{pr.files.length - 3} more file
                          {pr.files.length - 3 === 1 ? "" : "s"}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  <div className="prs-foot">
                    {pr.worktreePath ? (
                      <span className="prs-wt" title={pr.worktreePath}>
                        <FolderGit2 size={10} /> local worktree
                      </span>
                    ) : (
                      <span className="prs-nowt">no local worktree</span>
                    )}
                    <button
                      type="button"
                      className="btn btn-quiet btn-sm prs-open"
                      onClick={() => {
                        void openUrl(pr.url).catch(() => {
                          window.open(pr.url, "_blank", "noopener,noreferrer");
                        });
                      }}
                    >
                      Open on GitHub <ExternalLink size={10} />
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
