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
import { useI18n } from "../i18n";

export function BootSplash() {
  const { t } = useI18n();
  return (
    <div className="boot-screen">
      <div className="boot-brand">
        <span className="brand-mark brand-mark--lg">W</span>
        <span className="boot-name">WeCode</span>
      </div>
      <div className="boot-status">
        <LoaderCircle size={13} className="spin" /> {t("Starting workspace…")}
      </div>
    </div>
  );
}

export function BootErrorScreen({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useI18n();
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
            <strong>{t("Backend not available (run via Tauri)")}</strong>
            <p>
              {t("WeCode’s graph and agent features are served by the desktop backend. Start the app with")}{" "}
              <code>npm run tauri dev</code>{" "}
              {t("instead of opening the Vite page in a browser.")}
            </p>
          </div>
        </div>
        <div className="boot-error-detail" title={message}>
          {message}
        </div>
        <button type="button" className="btn btn-primary btn-lg" onClick={onRetry}>
          <RefreshCw size={14} /> {t("Retry connection")}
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
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleOpen = async () => {
    if (busy || indexing) return;
    setBusy(true);
    setError(null);
    const res = await onOpenFolder();
    setBusy(false);
    if (!res.ok && !res.canceled) setError(res.error ?? t("Couldn't open that folder."));
  };

  return (
    <div className="landing">
      <div className="landing-bg" aria-hidden="true" />
      <div className="landing-inner">
        <div className="landing-brand">
          <span className="brand-mark brand-mark--lg">W</span>
          <span className="landing-brand-name">WeCode</span>
        </div>
        <h1 className="landing-title">{t("Read your codebase as a graph.")}</h1>
        <p className="landing-pitch">
          {t("Open a project, trace how symbols connect, and get grounded explanations from a local coding agent.")}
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
                {project.indexed ? t("Indexed") : t("Not indexed")}
              </span>
            </div>

            {project.indexed && stats ? (
              <div className="landing-stats">
                <div>
                  <span className="ls-num">{formatNumber(stats.files)}</span>
                  <span className="ls-label">{t("files")}</span>
                </div>
                <div>
                  <span className="ls-num">{formatNumber(stats.nodes)}</span>
                  <span className="ls-label">{t("symbols")}</span>
                </div>
                <div>
                  <span className="ls-num">{formatNumber(stats.edges)}</span>
                  <span className="ls-label">{t("edges")}</span>
                </div>
                <div>
                  <span className="ls-num ls-num--sm" title={formatTimestamp(stats.lastIndexedAt)}>
                    {formatRelativeTime(stats.lastIndexedAt)}
                  </span>
                  <span
                    className="ls-label"
                    title={t("Graph database: {size}", { size: formatBytes(stats.dbSizeBytes) })}
                  >
                    {t("last indexed")}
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
                    <span className="banner-grow">
                      {t("Indexing failed: {error}", { error: indexError })}
                    </span>
                    <button type="button" className="link-btn" onClick={onClearIndexError}>
                      {t("Dismiss")}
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
                        <Waypoints size={15} /> {t("Open workspace")}
                      </button>
                      <button type="button" className="btn btn-ghost btn-lg" onClick={onStartIndex}>
                        <RefreshCw size={14} /> {t("Reindex")}
                      </button>
                    </>
                  ) : (
                    <button type="button" className="btn btn-primary btn-lg" onClick={onStartIndex}>
                      <Layers size={15} /> {t("Index project")}
                    </button>
                  )}
                  <button type="button" className="btn btn-quiet" onClick={handleOpen} disabled={busy}>
                    <FolderOpen size={14} /> {busy ? t("Opening…") : t("Open a different folder")}
                  </button>
                </div>
              </>
            )}
          </div>
        ) : (
          <div className="landing-cta">
            <button type="button" className="btn btn-primary btn-xl" onClick={handleOpen} disabled={busy}>
              {busy ? <LoaderCircle size={18} className="spin" /> : <FolderOpen size={18} />}
              {busy ? t("Opening…") : t("Open project folder")}
            </button>
            <div className="landing-hint">
              {t("TypeScript, JavaScript, Python, Go, C/C++ & Rust projects · indexed locally into a graph on your machine")}
            </div>
          </div>
        )}

        <div className="landing-features">
          <div className="lf-item">
            <span className="lf-icon" aria-hidden="true">
              <Waypoints size={16} />
            </span>
            <div>
              <strong>{t("See the graph")}</strong>
              <p>{t("Callers, callees and dependencies in readable layers.")}</p>
            </div>
          </div>
          <div className="lf-item">
            <span className="lf-icon" aria-hidden="true">
              <Sparkles size={16} />
            </span>
            <div>
              <strong>{t("Explain any symbol")}</strong>
              <p>{t("Grounded briefs with steps, caveats and clickable citations.")}</p>
            </div>
          </div>
          <div className="lf-item">
            <span className="lf-icon" aria-hidden="true">
              <MessageSquareText size={16} />
            </span>
            <div>
              <strong>{t("Ask follow-ups")}</strong>
              <p>{t("Threaded Q&A per symbol or module with your local agent.")}</p>
            </div>
          </div>
        </div>

        <div className="landing-foot">{t("Local-first · uses your installed coding-agent CLI")}</div>
      </div>
    </div>
  );
}
