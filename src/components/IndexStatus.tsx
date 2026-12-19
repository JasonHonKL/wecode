import { useEffect } from "react";
import { AlertCircle, CircleCheck, LoaderCircle, X } from "lucide-react";
import { clamp, formatDuration, formatNumber, phaseLabel } from "../lib/format";
import type { IndexProgress, IndexSummary } from "../types/wire";
import { t, tCount, useI18n } from "../i18n";

const STEPS = ["Scan", "Extract", "Resolve", "Done"] as const;
const PHASE_STEP: Record<string, number> = { scanning: 0, extracting: 1, resolving: 2, done: 3, error: -1 };

function progressPct(p: IndexProgress | null): number | null {
  if (!p) return null;
  if (p.phase === "done") return 100;
  if (p.total > 0) return clamp((p.current / p.total) * 100, 0, 100);
  return null;
}

/** Large progress panel used on the landing screen. */
export function IndexProgressPanel({ progress }: { progress: IndexProgress | null }) {
  useI18n();
  const phase = progress?.phase ?? "scanning";
  const step = PHASE_STEP[phase] ?? 0;
  const pct = progressPct(progress);
  const total = progress?.total ?? 0;
  const current = progress?.current ?? 0;
  return (
    <div className="idx-panel" role="status" aria-live="polite">
      <div className="idx-steps">
        {STEPS.map((label, i) => {
          const state = step < 0 ? "idle" : i < step ? "done" : i === step ? "active" : "todo";
          return (
            <div key={label} className={`idx-step is-${state}`}>
              <span className="idx-step-dot">{state === "done" ? <CircleCheck size={12} /> : i + 1}</span>
              <span className="idx-step-label">{t(label)}</span>
              {i < STEPS.length - 1 ? <span className="idx-step-line" aria-hidden="true" /> : null}
            </div>
          );
        })}
      </div>
      <div className="idx-phase-row">
        {phase === "done" ? (
          <CircleCheck size={14} className="idx-phase-icon is-ok" />
        ) : phase === "error" ? (
          <AlertCircle size={14} className="idx-phase-icon is-err" />
        ) : (
          <LoaderCircle size={14} className="idx-phase-icon spin" />
        )}
        <span className="idx-phase">{phaseLabel(phase)}</span>
        {total > 0 && phase !== "done" && phase !== "error" ? (
          <span className="idx-count">
            {formatNumber(current)} / {formatNumber(total)}
          </span>
        ) : null}
      </div>
      <div
        className={`idx-bar${pct == null && phase !== "error" ? " is-indeterminate" : ""}${phase === "error" ? " is-error" : ""}`}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct == null ? undefined : Math.round(pct)}
        aria-label={t("Indexing progress")}
      >
        <div className="idx-bar-fill" style={pct == null ? undefined : { width: `${pct}%` }} />
      </div>
      {progress?.currentFile ? (
        <div className="idx-file" title={progress.currentFile}>
          {progress.currentFile}
        </div>
      ) : null}
      {progress?.message ? <div className="idx-msg">{progress.message}</div> : null}
    </div>
  );
}

/** Compact progress strip shown under the top bar while reindexing inside the workspace. */
export function IndexProgressStrip({ progress }: { progress: IndexProgress | null }) {
  useI18n();
  const phase = progress?.phase ?? "scanning";
  const pct = progressPct(progress);
  const total = progress?.total ?? 0;
  return (
    <div className="idx-strip" role="status" aria-live="polite">
      <LoaderCircle size={13} className="spin idx-strip-icon" />
      <span className="idx-strip-phase">{phaseLabel(phase)}</span>
      <div
        className={`idx-bar idx-bar--mini${pct == null ? " is-indeterminate" : ""}`}
        role="progressbar"
        aria-label={t("Indexing progress")}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct == null ? undefined : Math.round(pct)}
      >
        <div className="idx-bar-fill" style={pct == null ? undefined : { width: `${pct}%` }} />
      </div>
      {total > 0 ? (
        <span className="idx-strip-count">
          {formatNumber(progress?.current ?? 0)} / {formatNumber(total)}
        </span>
      ) : null}
      {progress?.currentFile || progress?.message ? (
        <span className="idx-strip-file" title={progress?.currentFile ?? progress?.message ?? ""}>
          {progress?.currentFile ?? progress?.message}
        </span>
      ) : null}
    </div>
  );
}

interface SummaryBannerProps {
  summary: IndexSummary;
  onDismiss: () => void;
  autoHide?: boolean;
}

/** Brief post-index summary (files, nodes, edges, duration, warnings). Auto-dismisses. */
export function IndexSummaryBanner({ summary, onDismiss, autoHide = true }: SummaryBannerProps) {
  const { t } = useI18n();
  const errors = Array.isArray(summary.errors) ? summary.errors : [];
  useEffect(() => {
    if (!autoHide) return;
    const ms = errors.length > 0 ? 15000 : 9000;
    const timer = window.setTimeout(onDismiss, ms);
    return () => window.clearTimeout(timer);
  }, [summary, autoHide, errors.length, onDismiss]);

  const statsParts = [
    tCount(summary.filesIndexed, "{n} file", "{n} files"),
    tCount(summary.nodes, "{n} symbol", "{n} symbols"),
    tCount(summary.edges, "{n} edge", "{n} edges"),
    formatDuration(summary.durationMs),
  ];
  if (summary.filesSkipped > 0) {
    statsParts.push(t("{n} skipped", { n: formatNumber(summary.filesSkipped) }));
  }
  if (summary.unresolved > 0) {
    statsParts.push(t("{n} unresolved", { n: formatNumber(summary.unresolved) }));
  }

  return (
    <div className={`summary-banner${errors.length > 0 ? " has-errors" : ""}`} role="status">
      <CircleCheck size={15} className="summary-icon" aria-hidden="true" />
      <div className="summary-main">
        <div className="summary-line">
          <span className="summary-title">{t("Index complete")}</span>
          <span className="summary-stats">{statsParts.join(" · ")}</span>
        </div>
        {errors.length > 0 ? (
          <details className="summary-errors">
            <summary>{tCount(errors.length, "{n} warning", "{n} warnings")}</summary>
            <ul>
              {errors.slice(0, 20).map((e, i) => (
                <li key={i}>{e}</li>
              ))}
            </ul>
          </details>
        ) : null}
      </div>
      <button
        type="button"
        className="icon-btn icon-btn--sm"
        onClick={onDismiss}
        aria-label={t("Dismiss summary")}
        title={t("Dismiss summary")}
      >
        <X size={13} />
      </button>
    </div>
  );
}
