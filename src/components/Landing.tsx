import { useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  FolderOpen,
  Layers,
  LoaderCircle,
  MessageSquareText,
  RefreshCw,
  Sparkles,
  Waypoints,
} from "lucide-react";
import { formatNumber, formatRelativeTime, formatTimestamp, formatBytes } from "../lib/format";
import type { OpenFolderResult } from "../hooks/useProject";
import type { GraphStats, IndexProgress, IndexSummary, ProjectInfo } from "../types/wire";
import { IndexProgressPanel, IndexSummaryBanner } from "./IndexStatus";

export function BootSplash() {
  return (
    <div className="boot-screen">
      <div className="boot-brand">
        <span className="brand-mark brand-mark--lg">W</span>
        <span className="boot-name">WeCode</span>
      </div>
      <div className="boot-status">
        <LoaderCircle size={13} className="spin" /> Starting workspace…
      </div>
    </div>
  );
}

export function BootErrorScreen({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="boot-screen">
      <div className="boot-error-card">
        <div className="boot-brand">
          <span className="brand-mark brand-mark--lg">W</span>
          <span className="boot-name">WeCode</span>
        </div>
        <div className="banner banner--error" role="alert">
          <AlertTriangle size={16} />
          <div>
            <strong>Backend not available (run via Tauri)</strong>
            <p>
              WeCode&apos;s graph and agent features are served by the desktop backend. Start the app
              with <code>npm run tauri dev</code> instead of opening the Vite page in a browser.
            </p>
          </div>
        </div>
        <div className="boot-error-detail" title={message}>
          {message}
        </div>
        <button type="button" className="btn btn-primary btn-lg" onClick={onRetry}>
          <RefreshCw size={14} /> Retry connection
        </button>
      </div>
    </div>
  );
}

interface LandingProps {
  project: ProjectInfo | null;
  stats: GraphStats | null;
  indexing: boolean;
  progress: IndexProgress | null;
  indexError: string | null;
  indexSummary: IndexSummary | null;
  onOpenFolder: () => Promise<OpenFolderResult>;
  onStartIndex: () => void;
  onEnterWorkspace: () => void;
  onDismissSummary: () => void;
  onClearIndexError: () => void;
}

export function Landing({
  project,
  stats,
  indexing,
  progress,
  indexError,
  indexSummary,
  onOpenFolder,
  onStartIndex,
  onEnterWorkspace,
  onDismissSummary,
  onClearIndexError,
}: LandingProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleOpen = async () => {
    if (busy || indexing) return;
    setBusy(true);
    setError(null);
    const res = await onOpenFolder();
    setBusy(false);
    if (!res.ok && !res.canceled) setError(res.error ?? "Couldn't open that folder.");
  };

  return (
    <div className="landing">
      <div className="landing-bg" aria-hidden="true" />
      <div className="landing-inner">
        <div className="landing-brand">
          <span className="brand-mark brand-mark--lg">W</span>
          <span className="landing-brand-name">WeCode</span>
        </div>
        <h1 className="landing-title">
          Read your codebase <em>as a graph.</em>
        </h1>
        <p className="landing-pitch">
          Open a project, trace how symbols connect, and let a local coding agent explain any
          function, class, or module — grounded in your own call graph.
        </p>

        {error ? (
          <div className="banner banner--error landing-banner" role="alert">
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
        ) : null}

        {project ? (
          <div className="landing-card">
            <div className="landing-project">
              <div className="landing-project-icon">
                <FolderOpen size={18} />
              </div>
              <div className="landing-project-info">
                <div className="landing-project-name">{project.name}</div>
                <div className="landing-project-path" title={project.root}>
                  {project.root}
                </div>
              </div>
              <span className={`pill ${project.indexed ? "pill--ok" : "pill--warn"}`}>
                {project.indexed ? "Indexed" : "Not indexed"}
              </span>
            </div>

            {project.indexed && stats ? (
              <div className="landing-stats">
                <div>
                  <span className="ls-num">{formatNumber(stats.files)}</span>
                  <span className="ls-label">files</span>
                </div>
                <div>
                  <span className="ls-num">{formatNumber(stats.nodes)}</span>
                  <span className="ls-label">symbols</span>
                </div>
                <div>
                  <span className="ls-num">{formatNumber(stats.edges)}</span>
                  <span className="ls-label">edges</span>
                </div>
                <div>
                  <span className="ls-num ls-num--sm" title={formatTimestamp(stats.lastIndexedAt)}>
                    {formatRelativeTime(stats.lastIndexedAt)}
                  </span>
                  <span className="ls-label" title={`Graph database: ${formatBytes(stats.dbSizeBytes)}`}>
                    last indexed
                  </span>
                </div>
              </div>
            ) : null}

            {indexing ? (
              <div className="landing-progress">
                <IndexProgressPanel progress={progress} />
              </div>
            ) : (
              <>
                {indexError ? (
                  <div className="banner banner--error" role="alert">
                    <AlertCircle size={15} />
                    <span className="banner-grow">Indexing failed: {indexError}</span>
                    <button type="button" className="link-btn" onClick={onClearIndexError}>
                      Dismiss
                    </button>
                  </div>
                ) : null}
                {indexSummary ? (
                  <IndexSummaryBanner summary={indexSummary} onDismiss={onDismissSummary} autoHide={false} />
                ) : null}
                <div className="landing-actions">
                  {project.indexed ? (
                    <>
                      <button type="button" className="btn btn-primary btn-lg" onClick={onEnterWorkspace}>
                        <Waypoints size={15} /> Open workspace
                      </button>
                      <button type="button" className="btn btn-ghost btn-lg" onClick={onStartIndex}>
                        <RefreshCw size={14} /> Reindex
                      </button>
                    </>
                  ) : (
                    <button type="button" className="btn btn-primary btn-lg" onClick={onStartIndex}>
                      <Layers size={15} /> Index project
                    </button>
                  )}
                  <button type="button" className="btn btn-quiet" onClick={handleOpen} disabled={busy}>
                    <FolderOpen size={14} /> {busy ? "Opening…" : "Open a different folder"}
                  </button>
                </div>
              </>
            )}
          </div>
        ) : (
          <div className="landing-cta">
            <button type="button" className="btn btn-primary btn-xl" onClick={handleOpen} disabled={busy}>
              {busy ? <LoaderCircle size={18} className="spin" /> : <FolderOpen size={18} />}
              {busy ? "Opening…" : "Open project folder"}
            </button>
            <div className="landing-hint">
              TypeScript &amp; JavaScript projects · indexed locally into a graph on your machine
            </div>
          </div>
        )}

        <div className="landing-features">
          <div className="lf-item">
            <span className="lf-icon">
              <Waypoints size={15} />
            </span>
            <div>
              <strong>See the graph</strong>
              <p>Callers, callees and dependencies laid out in readable layers — not a hairball.</p>
            </div>
          </div>
          <div className="lf-item">
            <span className="lf-icon">
              <Sparkles size={15} />
            </span>
            <div>
              <strong>Explain any symbol</strong>
              <p>Grounded briefs with inputs, steps, caveats and clickable citations — cached and freshness-checked.</p>
            </div>
          </div>
          <div className="lf-item">
            <span className="lf-icon">
              <MessageSquareText size={15} />
            </span>
            <div>
              <strong>Ask follow-ups</strong>
              <p>Threaded Q&amp;A anchored to a symbol or module, answered by Claude Code, Codex, or opencode.</p>
            </div>
          </div>
        </div>

        <div className="landing-foot">
          Local-first · no API keys · uses your installed coding-agent CLI in read-only mode
        </div>
      </div>
    </div>
  );
}
