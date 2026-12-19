import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  GitPullRequest,
  LoaderCircle,
  Play,
  RefreshCw,
  Square,
  XCircle,
} from "lucide-react";
import { tCount, useI18n } from "../../i18n";
import { isActiveRunStatus, runStatusKey, type AgentDiffState, type AgentValidationState } from "../../lib/agentsStore";
import { formatDuration } from "../../lib/format";
import { validationSummaryLine } from "../../lib/rules";
import type { AgentInfo, AgentRun, RuleResult } from "../../types/wire";

interface AgentRunCardProps {
  run: AgentRun;
  agents: AgentInfo[];
  selectedAgent: string | null;
  log: string | undefined;
  diff: AgentDiffState | undefined;
  validation: AgentValidationState | undefined;
  expanded: boolean;
  highlighted: boolean;
  onToggleExpand: () => void;
  onStop: () => void;
  onReview: () => void;
  onRunChecks: () => void;
  onCancelChecks: () => void;
  onLoadLog: () => void;
  onRetryDiff: () => void;
}

function StatusPill({ status }: { status: AgentRun["status"] }) {
  const { t } = useI18n();
  const label = t(runStatusKey(status));
  switch (status) {
    case "running":
      return (
        <span className="agents-status agents-status--running">
          <span className="agents-pulse" aria-hidden="true" />
          {label}
        </span>
      );
    case "queued":
      return (
        <span className="agents-status agents-status--queued">
          <Clock size={11} aria-hidden="true" />
          {label}
        </span>
      );
    case "succeeded":
      return (
        <span className="agents-status agents-status--done">
          <Check size={11} aria-hidden="true" />
          {label}
        </span>
      );
    case "failed":
      return (
        <span className="agents-status agents-status--failed">
          <AlertTriangle size={11} aria-hidden="true" />
          {label}
        </span>
      );
    default:
      return (
        <span className="agents-status agents-status--stopped">
          <Square size={9} aria-hidden="true" />
          {label}
        </span>
      );
  }
}

function ruleResultStatusKey(status: RuleResult["status"]): string {
  if (status === "pass") return "Passed";
  if (status === "fail") return "Failed";
  if (status === "warn") return "Needs attention";
  return "Skipped";
}

function RuleStatusIcon({ result }: { result: RuleResult }) {
  if (result.status === "pass") return <Check size={12} className="agents-check-pass" aria-hidden="true" />;
  if (result.status === "fail") return <XCircle size={12} className="agents-check-fail" aria-hidden="true" />;
  if (result.status === "warn") {
    return <AlertTriangle size={12} className="agents-check-warn" aria-hidden="true" />;
  }
  return <Circle size={8} className="agents-check-skip" aria-hidden="true" />;
}

/** One worker agent run card: status, diff stats, stop/review/checks, and an expandable live log. */
export function AgentRunCard({
  run,
  agents,
  selectedAgent,
  log,
  diff,
  validation,
  expanded,
  highlighted,
  onToggleExpand,
  onStop,
  onReview,
  onRunChecks,
  onCancelChecks,
  onLoadLog,
  onRetryDiff,
}: AgentRunCardProps) {
  const { t } = useI18n();
  const active = isActiveRunStatus(run.status);
  const agentInfo = agents.find((a) => a.id === run.agent);
  const agentName = agentInfo?.name || run.agent;
  const model = run.model ?? null;
  const [now, setNow] = useState(() => Date.now());
  const [lastOutputAt, setLastOutputAt] = useState<number | null>(null);
  const logRef = useRef<HTMLPreElement | null>(null);
  const logRequestedRef = useRef<string | null>(null);
  const prevLogLenRef = useRef(0);

  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active, run.id]);

  // Track when the last live log chunk arrived for this run.
  useEffect(() => {
    const len = log?.length ?? 0;
    if (active && len > 0 && len !== prevLogLenRef.current) {
      setLastOutputAt(Date.now());
      setNow(Date.now());
    }
    prevLogLenRef.current = len;
  }, [log, active]);

  useEffect(() => {
    prevLogLenRef.current = 0;
    setLastOutputAt(null);
  }, [run.id]);

  // Load the persisted log tail the first time the card expands.
  useEffect(() => {
    if (!expanded || log !== undefined) return;
    if (logRequestedRef.current === run.id) return;
    logRequestedRef.current = run.id;
    onLoadLog();
  }, [expanded, log, run.id, onLoadLog]);

  // Keep the live log scrolled to the newest output.
  useEffect(() => {
    if (!expanded) return;
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [expanded, log]);

  const startedAt = run.startedAt ?? run.createdAt ?? now;
  const finishedAt = run.finishedAt ?? null;
  const activeElapsed = Math.max(0, now - startedAt);
  const durationMs =
    run.startedAt || run.createdAt
      ? Math.max(0, (finishedAt ?? run.createdAt) - startedAt)
      : null;
  const lastOutputAgo = lastOutputAt ? Math.max(0, Math.round((now - lastOutputAt) / 1000)) : null;

  const checks = validation;
  const checksRunning = Boolean(checks?.loading);
  const results = checks?.result?.results ?? null;
  const summary = results ? validationSummaryLine(results) : "";
  const detailsId = `agent-run-details-${run.id}`;

  return (
    <article
      id={`agent-run-${run.id}`}
      className={`agents-run-card agents-run-card--${run.status}${highlighted ? " is-highlighted" : ""}${
        expanded ? " is-expanded" : ""
      }`}
      aria-label={run.title}
    >
      <header className="agents-run-head">
        <StatusPill status={run.status} />
        <h3 className="agents-run-title">{run.title}</h3>
      </header>

      <div className="agents-run-tags">
        <span className="agents-run-agent-chip" title={t("Agent")}>
          {agentName}
          {model ? <span className="agents-run-model"> · {model}</span> : null}
        </span>
        <code className="agents-run-branch" title={run.branch}>
          {run.branch}
        </code>
      </div>

      <div className="agents-run-meta">
        {active ? (
          <>
            <span className="agents-run-elapsed">
              {t("Running for {duration}", { duration: formatDuration(activeElapsed) })}
            </span>
            <span className="dot-sep" aria-hidden="true">
              ·
            </span>
            <span className="agents-run-activity">
              {lastOutputAgo === null
                ? run.status === "queued"
                  ? t("Waiting to start")
                  : t("Waiting for output")
                : t("Last output {seconds}s ago", { seconds: lastOutputAgo })}
            </span>
          </>
        ) : (
          <>
            {diff?.error ? (
              <span className="agents-run-diff-error">
                <span>{t("Couldn’t read diff stats")}</span>
                <button type="button" className="link-btn" onClick={onRetryDiff}>
                  {t("Retry")}
                </button>
              </span>
            ) : diff?.stats ? (
              <span className="agents-run-diff" title={t("Changed files in this worktree")}>
                <span>{tCount(diff.stats.files, "{n} file changed", "{n} files changed")}</span>
                <span className="agents-diff-add">+{diff.stats.additions}</span>
                <span className="agents-diff-del">−{diff.stats.deletions}</span>
              </span>
            ) : diff?.loading ? (
              <span className="agents-run-diff-loading">
                <LoaderCircle size={11} className="spin" aria-hidden="true" />
                {t("Reading changes…")}
              </span>
            ) : (
              <span className="agents-run-diff-loading">{t("No changed files")}</span>
            )}
            {durationMs !== null ? (
              <>
                <span className="dot-sep" aria-hidden="true">
                  ·
                </span>
                <span className="agents-run-duration">
                  {t("Took {duration}", { duration: formatDuration(durationMs) })}
                </span>
              </>
            ) : null}
          </>
        )}
      </div>

      <div className="agents-run-actions">
        {active ? (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onStop}
            title={t("Stop this run")}
          >
            <Square size={11} aria-hidden="true" /> {t("Stop")}
          </button>
        ) : (
          <>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onReview}
              title={t("Review this run’s changes in the Review tab")}
            >
              <GitPullRequest size={12} aria-hidden="true" /> {t("Review changes")}
            </button>
            <button
              type="button"
              className={`btn btn-ghost btn-sm${results ? "" : " btn-primary"}`}
              onClick={onRunChecks}
              disabled={checksRunning || !selectedAgent}
              title={
                !selectedAgent
                  ? t("Install a coding agent first")
                  : results
                    ? t("Run checks again with the selected agent")
                    : t("Ask the selected agent to check this run against your instructions")
              }
            >
              {checksRunning ? (
                <LoaderCircle size={12} className="spin" aria-hidden="true" />
              ) : results ? (
                <RefreshCw size={12} aria-hidden="true" />
              ) : (
                <Play size={12} aria-hidden="true" />
              )}
              {checksRunning
                ? t("Running checks…")
                : results
                  ? t("Re-run checks")
                  : t("Run checks")}
            </button>
          </>
        )}
        <button
          type="button"
          className="btn btn-quiet btn-sm agents-expand-btn"
          onClick={onToggleExpand}
          aria-expanded={expanded}
          aria-controls={detailsId}
          title={expanded ? t("Hide details") : t("Show live log, prompt and worktree")}
        >
          {expanded ? (
            <ChevronDown size={13} aria-hidden="true" />
          ) : (
            <ChevronRight size={13} aria-hidden="true" />
          )}
          {expanded ? t("Hide details") : t("Details")}
        </button>
      </div>

      {checksRunning ? (
        <div className="agents-checks-running" role="status" aria-live="polite">
          <LoaderCircle size={12} className="spin" aria-hidden="true" />
          <span>{t("Checking your instructions with the selected agent…")}</span>
          <button type="button" className="link-btn" onClick={onCancelChecks}>
            {t("Cancel")}
          </button>
        </div>
      ) : checks?.error ? (
        <div className="agents-checks-error" role="alert">
          <AlertTriangle size={12} aria-hidden="true" />
          <span>{t("Checks failed: {error}", { error: checks.error })}</span>
        </div>
      ) : results ? (
        <div className="agents-checks-result">
          <div
            className={`agents-checks-summary${checks?.result?.passed === false ? " is-failed" : ""}`}
          >
            <span>{summary}</span>
            <details className="agents-checks-details">
              <summary>{t("Rule results")}</summary>
              <ul className="agents-checks-list">
                {results.map((result) => (
                  <li key={result.id} className={`agents-check-row agents-check-row--${result.status}`}>
                    <RuleStatusIcon result={result} />
                    <div className="agents-check-main">
                      <div className="agents-check-title">
                        {result.title || result.id}
                        <span className="agents-check-status">{t(ruleResultStatusKey(result.status))}</span>
                      </div>
                      {result.message ? (
                        <div className="agents-check-message">{result.message}</div>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            </details>
          </div>
        </div>
      ) : null}

      {expanded ? (
        <div className="agents-run-details" id={detailsId}>
          {run.error ? (
            <div className="agents-run-error" role="alert">
              <AlertTriangle size={13} aria-hidden="true" />
              <span>{run.error}</span>
            </div>
          ) : null}
          <div className="agents-detail-block">
            <div className="agents-detail-label">{t("Task prompt")}</div>
            <pre className="agents-run-prompt">{run.prompt}</pre>
          </div>
          <div className="agents-detail-block">
            <div className="agents-detail-label">{t("Worktree")}</div>
            <code className="agents-run-worktree" title={run.worktreePath}>
              {run.worktreePath}
            </code>
          </div>
          <div className="agents-detail-block">
            <div className="agents-detail-label">{t("Live log")}</div>
            <pre className="agents-run-log" ref={logRef} tabIndex={0}>
              {log === undefined ? t("Loading log…") : log || t("No output yet.")}
            </pre>
          </div>
        </div>
      ) : null}
    </article>
  );
}
