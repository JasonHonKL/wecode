import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Copy,
  GitPullRequest,
  LoaderCircle,
  Play,
  RefreshCw,
  Square,
  XCircle,
} from "lucide-react";
import { tCount, useI18n } from "../../i18n";
import {
  isActiveRunStatus,
  runStatusKey,
  useAgentRunDiff,
  useAgentRunLog,
  useAgentRunValidation,
} from "../../lib/agentsStore";
import { copyToClipboard } from "../../lib/format";
import { prefersReducedMotion } from "../../lib/prReview";
import { summarizeValidation, validationSummaryLine } from "../../lib/rules";
import type { AgentInfo, AgentRun, RuleResult } from "../../types/wire";

interface AgentRunCardProps {
  run: AgentRun;
  agents: AgentInfo[];
  selectedAgent: string | null;
  expanded: boolean;
  highlighted: boolean;
  onToggleExpand: (runId: string) => void;
  onStop: (runId: string) => void;
  onReview: (worktreePath: string) => void;
  onRunChecks: (runId: string) => void;
  onCancelChecks: (runId: string) => void;
  onLoadLog: (runId: string) => void;
  onRetryDiff: (run: AgentRun) => void;
}

function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  return `${m}:${String(total % 60).padStart(2, "0")}`;
}

function reducedMotion(): boolean {
  if (typeof document !== "undefined" && document.documentElement.dataset.reduceMotion === "true") {
    return true;
  }
  return prefersReducedMotion();
}

function StatusPill({ status, clock }: { status: AgentRun["status"]; clock: string | null }) {
  const { t } = useI18n();
  const label = t(runStatusKey(status));
  const clockNode =
    clock && status !== "queued" ? (
      <span className="agents-status-clock">· {clock}</span>
    ) : null;
  switch (status) {
    case "running":
      return (
        <span className="agents-status agents-status--running">
          <span className="agents-pulse" aria-hidden="true" />
          <span className="agents-status-label">{label}</span>
          {clockNode}
        </span>
      );
    case "queued":
      return (
        <span className="agents-status agents-status--queued">
          <Clock size={11} aria-hidden="true" />
          <span className="agents-status-label">{label}</span>
          {clockNode}
        </span>
      );
    case "succeeded":
      return (
        <span className="agents-status agents-status--done">
          <Check size={11} aria-hidden="true" />
          <span className="agents-status-label">{label}</span>
          {clockNode}
        </span>
      );
    case "failed":
      return (
        <span className="agents-status agents-status--failed">
          <AlertTriangle size={11} aria-hidden="true" />
          <span className="agents-status-label">{label}</span>
          {clockNode}
        </span>
      );
    default:
      return (
        <span className="agents-status agents-status--stopped">
          <Square size={9} aria-hidden="true" />
          <span className="agents-status-label">{label}</span>
          {clockNode}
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
export const AgentRunCard = memo(function AgentRunCard({
  run,
  agents,
  selectedAgent,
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
  const log = useAgentRunLog(run.id);
  const diff = useAgentRunDiff(run.id);
  const validation = useAgentRunValidation(run.id);

  const active = isActiveRunStatus(run.status);
  const agentInfo = agents.find((a) => a.id === run.agent);
  const agentName = agentInfo?.name || run.agent;
  const model = run.model ?? null;

  const [now, setNow] = useState(() => Date.now());
  const [lastOutputAt, setLastOutputAt] = useState<number | null>(null);
  const [showLogJump, setShowLogJump] = useState(false);
  const [copied, setCopied] = useState(false);
  const logRef = useRef<HTMLPreElement | null>(null);
  const logRequestedRef = useRef<string | null>(null);
  const prevLogLenRef = useRef(0);
  const nearBottomRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);
  const checksDetailsRef = useRef<HTMLDetailsElement | null>(null);

  // Lightweight 1s clock only while the run is active.
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active, run.id]);

  useEffect(() => {
    prevLogLenRef.current = 0;
    setLastOutputAt(null);
    setShowLogJump(false);
    nearBottomRef.current = true;
  }, [run.id]);

  // Track when the last live log chunk arrived for this run.
  useEffect(() => {
    const len = log?.length ?? 0;
    if (active && len > 0 && len > prevLogLenRef.current) {
      setLastOutputAt(Date.now());
    }
  }, [log, active]);

  // Load the persisted log tail the first time the card expands.
  useEffect(() => {
    if (!expanded || log !== undefined) return;
    if (logRequestedRef.current === run.id) return;
    logRequestedRef.current = run.id;
    onLoadLog(run.id);
  }, [expanded, log, run.id, onLoadLog]);

  // Reset follow state when collapsed; follow newest output when expanded.
  useEffect(() => {
    if (!expanded) {
      nearBottomRef.current = true;
      prevLogLenRef.current = 0;
      setShowLogJump(false);
      return;
    }
    const el = logRef.current;
    if (!el) return;
    const len = log?.length ?? 0;
    const prev = prevLogLenRef.current;
    prevLogLenRef.current = len;
    if (len > prev) {
      if (nearBottomRef.current || prev === 0) {
        el.scrollTop = el.scrollHeight;
        nearBottomRef.current = true;
        setShowLogJump(false);
      } else if (el.scrollHeight > el.clientHeight + 8) {
        setShowLogJump(true);
      }
    } else if (len < prev) {
      nearBottomRef.current = true;
      setShowLogJump(false);
    }
  }, [expanded, log]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const handleLogScroll = useCallback(() => {
    const el = logRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
    nearBottomRef.current = near;
    if (near) setShowLogJump(false);
    else if (el.scrollHeight > el.clientHeight + 8) setShowLogJump(true);
  }, []);

  const jumpToLatest = useCallback(() => {
    const el = logRef.current;
    if (!el) return;
    el.scrollTo({
      top: el.scrollHeight,
      behavior: reducedMotion() ? "auto" : "smooth",
    });
    nearBottomRef.current = true;
    setShowLogJump(false);
  }, []);

  const copyLog = useCallback(async () => {
    const ok = await copyToClipboard(log ?? "");
    if (!ok) return;
    setCopied(true);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600);
  }, [log]);

  const startedAt = run.startedAt ?? run.createdAt ?? now;
  const finishedAt = run.finishedAt ?? null;
  const activeElapsed = Math.max(0, now - startedAt);
  const durationMs =
    run.startedAt || run.createdAt
      ? Math.max(0, (finishedAt ?? run.createdAt) - startedAt)
      : null;
  const clock = active
    ? run.status === "queued"
      ? null
      : formatClock(activeElapsed)
    : durationMs !== null
      ? formatClock(durationMs)
      : null;
  const lastOutputAgo = lastOutputAt ? Math.max(0, Math.round((now - lastOutputAt) / 1000)) : null;

  const checks = validation;
  const checksRunning = Boolean(checks?.loading);
  const results = checks?.result?.results ?? null;
  const summary = results ? validationSummaryLine(results) : "";
  const counts = useMemo(() => summarizeValidation(results), [results]);
  const hasFailures = Boolean(results && results.some((r) => r.status === "fail"));

  // Auto-open rule results when checks finish with failures.
  useEffect(() => {
    const el = checksDetailsRef.current;
    if (!el || !results) return;
    el.open = hasFailures;
  }, [validation?.result, hasFailures, results]);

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
        <StatusPill status={run.status} clock={clock} />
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
          <span className="agents-run-activity">
            {run.status === "queued"
              ? t("Waiting to start")
              : lastOutputAgo === null
                ? t("Waiting for output")
                : t("Last output {seconds}s ago", { seconds: lastOutputAgo })}
          </span>
        ) : (
          <>
            {diff?.error ? (
              <span className="agents-run-diff-error">
                <span>{t("Couldn’t read diff stats")}</span>
                <button type="button" className="link-btn" onClick={() => onRetryDiff(run)}>
                  {t("Retry")}
                </button>
              </span>
            ) : diff?.stats ? (
              <span className="agents-run-diff" title={t("Changed files in this worktree")}>
                <span>{tCount(diff.stats.files, "{n} file changed", "{n} files changed")}</span>
                <span className="agents-diff-add">+{diff.stats.additions}</span>
                <span className="agents-diff-del">−{diff.stats.deletions}</span>
              </span>
            ) : (
              <span className="agents-run-diff-loading">
                <LoaderCircle size={11} className="spin" aria-hidden="true" />
                {t("Reading changes…")}
              </span>
            )}
          </>
        )}
      </div>

      <div className="agents-run-actions">
        {active ? (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => onStop(run.id)}
            title={t("Stop this run")}
          >
            <Square size={11} aria-hidden="true" /> {t("Stop")}
          </button>
        ) : (
          <>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => onReview(run.worktreePath)}
              disabled={checksRunning}
              title={t("Review this run’s changes in the Review tab")}
            >
              <GitPullRequest size={12} aria-hidden="true" /> {t("Review changes")}
            </button>
            <button
              type="button"
              className={`btn btn-ghost btn-sm${results ? "" : " btn-primary"}`}
              onClick={() => onRunChecks(run.id)}
              disabled={checksRunning || !selectedAgent}
              aria-busy={checksRunning}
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
          onClick={() => onToggleExpand(run.id)}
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
          <button type="button" className="link-btn" onClick={() => onCancelChecks(run.id)}>
            {t("Cancel")}
          </button>
        </div>
      ) : checks?.error ? (
        <div className="agents-checks-error" role="alert">
          <AlertTriangle size={12} aria-hidden="true" />
          <span>{t("Checks failed: {error}", { error: checks.error })}</span>
        </div>
      ) : results ? (
        <div className="agents-checks-result" aria-live="polite">
          <div className="agents-checks-top">
            <div className="agents-check-chips" aria-label={summary}>
              {counts.passed > 0 ? (
                <span className="agents-check-chip agents-check-chip--pass">
                  {t("{n} passed", { n: counts.passed })}
                </span>
              ) : null}
              {counts.failed > 0 ? (
                <span className="agents-check-chip agents-check-chip--fail">
                  {t("{n} failed", { n: counts.failed })}
                </span>
              ) : null}
              {counts.warnings > 0 ? (
                <span className="agents-check-chip agents-check-chip--warn">
                  {tCount(counts.warnings, "{n} warning", "{n} warnings")}
                </span>
              ) : null}
              {counts.skipped > 0 ? (
                <span className="agents-check-chip agents-check-chip--skip">
                  {t("{n} skipped", { n: counts.skipped })}
                </span>
              ) : null}
              {counts.passed + counts.failed + counts.warnings + counts.skipped === 0 ? (
                <span className="agents-check-chip agents-check-chip--skip">
                  {t("No checks ran")}
                </span>
              ) : null}
            </div>
            {hasFailures ? (
              <span className="agents-checks-attention">{t("Needs attention")}</span>
            ) : null}
          </div>
          <details className="agents-checks-details" ref={checksDetailsRef}>
            <summary>{t("Rule results")}</summary>
            <ul className="agents-checks-list">
              {results.map((result) => (
                <li key={result.id} className={`agents-check-row agents-check-row--${result.status}`}>
                  <RuleStatusIcon result={result} />
                  <div className="agents-check-main">
                    <div className="agents-check-title">
                      {result.title || result.id}
                      <span className="agents-check-status">
                        {t(ruleResultStatusKey(result.status))}
                      </span>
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
      ) : null}

      <div
        className={`agents-run-details-wrap${expanded ? " is-open" : ""}`}
        aria-hidden={!expanded}
      >
        <div className="agents-run-details-clip">
          <div className="agents-run-details" id={detailsId} inert={!expanded}>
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
              <div className="agents-detail-head">
                <div className="agents-detail-label">{t("Live log")}</div>
                <button
                  type="button"
                  className={`agents-log-copy${copied ? " is-copied" : ""}`}
                  onClick={() => void copyLog()}
                  disabled={!log || log.length === 0}
                  title={copied ? t("Copied") : t("Copy log")}
                  aria-label={copied ? t("Copied") : t("Copy log")}
                >
                  {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  <span>{copied ? t("Copied") : t("Copy log")}</span>
                </button>
              </div>
              <div className="agents-log-wrap">
                <pre
                  className="agents-run-log"
                  ref={logRef}
                  tabIndex={expanded ? 0 : -1}
                  onScroll={handleLogScroll}
                >
                  {log === undefined ? t("Loading log…") : log || t("No output yet.")}
                </pre>
                {expanded && showLogJump ? (
                  <button type="button" className="agents-log-jump" onClick={jumpToLatest}>
                    {t("Jump to latest")} <ArrowDown size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </div>
    </article>
  );
});
