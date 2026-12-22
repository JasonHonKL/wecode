import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronRight,
  History,
  LoaderCircle,
  RefreshCw,
  Sparkles,
  Square,
} from "lucide-react";
import { useAgentEvents } from "../../hooks/useAgentEvents";
import { normalizeBrief } from "../../lib/brief";
import { citationLocation } from "../../lib/citations";
import { explainRetryHint, explainWaitHint, friendlyExplainStatus } from "../../lib/explainStatus";
import { streamingPurposeText } from "../../lib/streamPreview";
import {
  agentDisplayName,
  errMsg,
  formatRelativeTime,
  formatTimestamp,
  genRequestId,
} from "../../lib/format";
import {
  cancelExplain,
  explainPrOverview,
  getPrOverviewAnnotation,
} from "../../lib/ipc";
import { normReviewPath } from "../../lib/prReview";
import { getUiLanguage } from "../../lib/appSettings";
import { useI18n } from "../../i18n";
import type {
  AgentId,
  AgentInfo,
  AnnotationRecord,
  Citation,
  Settings,
  WorktreeChangedFile,
} from "../../types/wire";
import { AgentModelPicker } from "../AgentModelPicker";
import { CitationList } from "../Citations";

interface ReviewPrPurposeProps {
  worktreePath: string;
  /** Effective base ref sent to the backend (e.g. "origin/main"). */
  base: string;
  /** Display label for the base branch (defaults to base). */
  baseLabel?: string;
  /** Display label for the branch being reviewed. */
  branchLabel?: string;
  files: WorktreeChangedFile[];
  /** Increments whenever the overview reloads so cached annotations re-check freshness. */
  refreshToken: number;
  agents: AgentInfo[];
  agentsLoading?: boolean;
  agentsError: string | null;
  selectedAgent: AgentId | null;
  onChooseAgent: (id: AgentId) => void | Promise<unknown>;
  onUpdateSettings: (patch: Partial<Settings>) => Promise<string | null>;
  model: string | null;
  onOpenPreview: (filePath: string, line?: number | null, endLine?: number | null) => void;
  /** Reports the fresh AI purpose summary (or null) so Create PR can prefill the description. */
  onPurposeText?: (text: string | null) => void;
}

interface ActiveRun {
  requestId: string;
  cancelled: boolean;
  unsub: (() => void) | null;
}

interface RunView {
  requestId: string;
  status: string;
  startedAt: number;
  running: boolean;
  error: string | null;
}

type Phase = "loading" | "empty" | "ready" | "error";
type DetailPanel = "changes" | "risks" | "citations" | null;

function confidenceLabel(level: string): string {
  const conf = level === "high" || level === "medium" || level === "low" ? level : "low";
  return conf.charAt(0).toUpperCase() + conf.slice(1);
}

/**
 * Compact PR-level purpose card: cached/streamed Brief for the whole change set with
 * Purpose visible and Main changes / Risks & testing / Citations collapsed by default.
 */
export function ReviewPrPurpose({
  worktreePath,
  base,
  baseLabel,
  branchLabel,
  files,
  refreshToken,
  agents,
  agentsLoading = false,
  agentsError,
  selectedAgent,
  onChooseAgent,
  onUpdateSettings,
  model,
  onOpenPreview,
  onPurposeText,
}: ReviewPrPurposeProps) {
  const { t, lang } = useI18n();
  const { subscribeExplain } = useAgentEvents();
  const [record, setRecord] = useState<AnnotationRecord | null>(null);
  const [phase, setPhase] = useState<Phase>("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadNonce, setLoadNonce] = useState(0);
  const [run, setRun] = useState<RunView | null>(null);
  const [raw, setRaw] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [briefRev, setBriefRev] = useState(0);
  const [openPanel, setOpenPanel] = useState<DetailPanel>(null);
  const [purposeExpanded, setPurposeExpanded] = useState(false);
  const [purposeLong, setPurposeLong] = useState(false);
  const activeRef = useRef<ActiveRun | null>(null);
  const rawBoxRef = useRef<HTMLPreElement | null>(null);
  const purposeRef = useRef<HTMLParagraphElement | null>(null);

  const baseLabelText = baseLabel?.trim() || base || t("the base branch");
  const compareLabelText = branchLabel?.trim() || t("this branch");
  const agentLabel = selectedAgent
    ? agents.find((a) => a.id === selectedAgent)?.name || agentDisplayName(selectedAgent)
    : null;
  const nameForAgent = (id: string) =>
    agents.find((a) => a.id === id)?.name || agentDisplayName(id);

  // Load the cached PR-level explanation whenever the worktree / overview refreshes.
  useEffect(() => {
    let alive = true;
    setPhase("loading");
    setLoadError(null);
    setRecord(null);
    getPrOverviewAnnotation(worktreePath, base || null, getUiLanguage())
      .then((rec) => {
        if (!alive) return;
        setRecord(rec ?? null);
        setPhase(rec ? "ready" : "empty");
      })
      .catch((e) => {
        if (!alive) return;
        setLoadError(errMsg(e));
        setPhase("error");
      });
    return () => {
      alive = false;
    };
  }, [worktreePath, base, lang, refreshToken, loadNonce]);

  // Cancel an active stream if the card unmounts (worktree/language change, leaving Review).
  useEffect(
    () => () => {
      const a = activeRef.current;
      if (a) {
        a.cancelled = true;
        a.unsub?.();
        activeRef.current = null;
        void cancelExplain(a.requestId).catch(() => {});
      }
    },
    [],
  );

  const elapsed = run ? Math.max(0, Math.floor((now - run.startedAt) / 1000)) : 0;
  const streamPurpose = streamingPurposeText(raw);

  useEffect(() => {
    if (!run || !run.running) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(id);
  }, [run?.requestId, run?.running]);

  useEffect(() => {
    const el = rawBoxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [raw]);

  const cancelRun = () => {
    const a = activeRef.current;
    if (!a) return;
    a.cancelled = true;
    a.unsub?.();
    activeRef.current = null;
    void cancelExplain(a.requestId).catch(() => {});
    setRun(null);
    setRaw("");
  };

  const dismissError = () => {
    setRun((prev) => (prev && prev.error ? null : prev));
    setRaw("");
  };

  const startExplain = (force: boolean) => {
    if (!selectedAgent) return;
    const prev = activeRef.current;
    if (prev) {
      prev.cancelled = true;
      prev.unsub?.();
      activeRef.current = null;
      void cancelExplain(prev.requestId).catch(() => {});
    }

    const requestId = genRequestId();
    const local: ActiveRun = { requestId, cancelled: false, unsub: null };
    activeRef.current = local;
    let finished = false;
    let rawAcc = "";
    let status = t("Reading the change set…");
    const startedAt = Date.now();

    setOpenPanel(null);
    setRaw("");
    setNow(startedAt);
    setRun({ requestId, status, startedAt, running: true, error: null });

    const finishOk = (rec: AnnotationRecord) => {
      if (activeRef.current !== local || local.cancelled || finished) return;
      finished = true;
      local.unsub?.();
      activeRef.current = null;
      setRecord(rec);
      setBriefRev((n) => n + 1);
      setPhase("ready");
      setLoadError(null);
      setRun(null);
      setRaw("");
    };

    const finishErr = (message: string) => {
      if (activeRef.current !== local || local.cancelled || finished) return;
      finished = true;
      local.unsub?.();
      if (activeRef.current === local) activeRef.current = null;
      setRun((prevRun) =>
        prevRun && prevRun.requestId === requestId
          ? {
              ...prevRun,
              running: false,
              status: "Failed",
              error: message || t("The agent returned an error."),
            }
          : prevRun,
      );
    };

    local.unsub = subscribeExplain(requestId, (ev) => {
      if (activeRef.current !== local || local.cancelled) return;
      if (ev.type === "status") {
        status = ev.message?.trim() || status;
        setRun((prevRun) =>
          prevRun && prevRun.requestId === requestId
            ? { ...prevRun, status, running: true }
            : prevRun,
        );
      } else if (ev.type === "chunk") {
        rawAcc += ev.delta ?? "";
        setRaw(rawAcc);
      } else if (ev.type === "done") {
        if (ev.record) finishOk(ev.record);
      } else if (ev.type === "error") {
        finishErr(ev.message?.trim() || t("The agent run failed."));
      }
    });

    explainPrOverview({
      requestId,
      worktreePath,
      baseBranch: base || null,
      agent: selectedAgent,
      model: model ?? null,
      language: getUiLanguage(),
      force,
    })
      .then((rec) => {
        if (activeRef.current === local && !local.cancelled) finishOk(rec);
      })
      .catch((e) => {
        finishErr(errMsg(e));
      });
  };

  const brief = useMemo(() => (record ? normalizeBrief(record.payload) : null), [record]);
  const freshRecord = record && record.fresh ? record : null;
  const stale = Boolean(record && !record.fresh);
  const running = Boolean(run?.running);
  const canExplain = Boolean(selectedAgent) && !running;
  const showEmptyCta =
    !running &&
    !freshRecord &&
    !stale &&
    (phase === "empty" || phase === "error");

  const handleCitation = (citation: Citation) => {
    const loc = citationLocation(citation);
    if (!loc || !loc.file.trim()) return;
    const norm = normReviewPath(loc.file);
    const inWorktree = files.some((f) => normReviewPath(f.path) === norm);
    if (!inWorktree) return;
    onOpenPreview(loc.file, loc.startLine, loc.endLine);
  };

  const riskCount = brief ? brief.caveats.length + brief.sideEffects.length : 0;
  const freshPurpose = freshRecord && brief ? brief.purpose.trim() : "";

  // Share the fresh purpose with the parent (used to prefill the Create PR description).
  useEffect(() => {
    onPurposeText?.(freshPurpose || null);
  }, [freshPurpose, onPurposeText]);
  useEffect(
    () => () => {
      onPurposeText?.(null);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // Collapse long PR purpose text to 3 clamped lines with a More/Less toggle.
  useEffect(() => {
    setPurposeExpanded(false);
  }, [briefRev, freshPurpose]);

  useEffect(() => {
    if (purposeExpanded) return;
    const el = purposeRef.current;
    const heuristic = freshPurpose.length > 160 || freshPurpose.split("\n").length > 3;
    const measured = Boolean(el && el.scrollHeight > el.clientHeight + 2);
    setPurposeLong(heuristic || measured);
  }, [freshPurpose, lang, briefRev, purposeExpanded]);

  return (
    <section className="review-pr-purpose" aria-label={t("PR purpose")}>
      <div className="review-pr-head">
        <div className="review-pr-label-row">
          <Sparkles size={12} className="review-pr-label-icon" aria-hidden="true" />
          <span className="section-label">{t("PR purpose")}</span>
        </div>
        <div className="review-block-tools">
          <AgentModelPicker
            agents={agents}
            agentsLoading={agentsLoading}
            selectedAgent={selectedAgent}
            onChooseAgent={onChooseAgent}
            model={model ?? ""}
            onSaveModel={(agent, value) => onUpdateSettings({ models: { [agent]: value } })}
            variant="compact"
            disabled={running}
          />
          {freshRecord && brief ? (
            <span
              className={`review-confidence is-${brief.confidence}`}
              title={t("Model confidence: {level}", { level: t(brief.confidence) })}
            >
              <span className="review-confidence-dot" aria-hidden="true" />
              {t(`${confidenceLabel(brief.confidence)} confidence`)}
            </span>
          ) : null}
          {freshRecord ? (
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              onClick={() => startExplain(true)}
              disabled={!canExplain}
              title={t("Regenerate PR explanation")}
              aria-label={t("Regenerate PR explanation")}
            >
              <RefreshCw size={13} className={running ? "spin" : ""} />
            </button>
          ) : null}
        </div>
      </div>

      {phase === "loading" && !record && !run ? (
        <div className="review-explain-loading" role="status">
          <LoaderCircle size={12} className="spin" /> {t("Checking PR purpose…")}
        </div>
      ) : null}

      {phase === "error" && !record ? (
        <div className="review-explain-note" role="alert">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>
            {t("Couldn’t check for a saved PR explanation: {error}.", {
              error: loadError ?? "",
            })}{" "}
            <button type="button" className="link-btn" onClick={() => setLoadNonce((n) => n + 1)}>
              {t("Retry")}
            </button>
          </span>
        </div>
      ) : null}

      {run ? (
        run.error ? (
          <div className="review-explain-error" role="alert">
            <div className="review-explain-error-head">
              <AlertTriangle size={14} aria-hidden="true" />
              <div>
                <strong>{t("Explain failed")}</strong>
                <div className="review-explain-error-msg">{run.error}</div>
              </div>
            </div>
            <div className="review-explain-error-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => startExplain(true)}
                disabled={!selectedAgent}
              >
                <RefreshCw size={12} /> {t("Retry")}
              </button>
              <button type="button" className="btn btn-quiet btn-sm" onClick={dismissError}>
                {t("Dismiss")}
              </button>
            </div>
            <p className="run-wait-hint">{explainRetryHint()}</p>
          </div>
        ) : (
          <div className="review-explain-run" role="status" aria-live="polite">
            <div className="review-run-row">
              <LoaderCircle size={14} className="spin" aria-hidden="true" />
              <span className="review-run-status">
                {friendlyExplainStatus(run.status, t("Reading the change set…"))}
              </span>
              <span className="review-run-elapsed" title={t("Elapsed time")}>
                {elapsed}s
              </span>
              <button
                type="button"
                className="btn btn-quiet btn-sm review-run-cancel"
                onClick={cancelRun}
              >
                <Square size={10} aria-hidden="true" /> {t("Cancel")}
              </button>
            </div>
            <p className="run-wait-hint">{explainWaitHint(elapsed)}</p>
            <div className="run-live">
              {streamPurpose ? (
                <p className="run-live-purpose">{streamPurpose}</p>
              ) : (
                <div className="run-draft-skel" aria-hidden="true">
                  <span className="skel skel-line" style={{ width: "84%", height: 8 }} />
                  <span className="skel skel-line" style={{ width: "66%", height: 8 }} />
                </div>
              )}
            </div>
            {raw ? (
              <details className="review-raw-details">
                <summary>{t("Show raw output")}</summary>
                <pre className="review-raw" ref={rawBoxRef}>
                  {raw}
                </pre>
              </details>
            ) : null}
          </div>
        )
      ) : null}

      {stale && !running ? (
        <div className="review-stale" role="status">
          <History size={13} aria-hidden="true" />
          <span>{t("This explanation was generated from an older change set.")}</span>
          <button
            type="button"
            className="btn btn-ghost btn-sm review-stale-btn"
            onClick={() => startExplain(true)}
            disabled={!canExplain}
          >
            <RefreshCw size={12} /> {t("Regenerate")}
          </button>
        </div>
      ) : null}

      {freshRecord && brief ? (
        <div className="review-pr-brief" key={`pr-brief-${briefRev}`}>
          <p
            ref={purposeRef}
            className={`review-pr-purpose-text${!purposeExpanded && purposeLong ? " is-clamped" : ""}`}
          >
            {brief.purpose || t("No purpose was provided.")}
          </p>
          {purposeLong ? (
            <button
              type="button"
              className="link-btn review-pr-purpose-more"
              aria-expanded={purposeExpanded}
              onClick={() => setPurposeExpanded((v) => !v)}
            >
              {purposeExpanded ? t("Less") : t("More")}
            </button>
          ) : null}

          {brief.steps.length > 0 || riskCount > 0 || brief.citations.length > 0 ? (
            <div
              className="review-pr-toggles"
              role="group"
              aria-label={t("PR purpose details")}
            >
              {brief.steps.length > 0 ? (
                <button
                  type="button"
                  className={`review-pr-toggle${openPanel === "changes" ? " is-open" : ""}`}
                  aria-expanded={openPanel === "changes"}
                  onClick={() => setOpenPanel((p) => (p === "changes" ? null : "changes"))}
                >
                  <ChevronRight
                    size={12}
                    className="review-pr-toggle-chev"
                    aria-hidden="true"
                  />
                  {t("Main changes")}{" "}
                  <span className="review-pr-toggle-count">{brief.steps.length}</span>
                </button>
              ) : null}
              {riskCount > 0 ? (
                <button
                  type="button"
                  className={`review-pr-toggle${openPanel === "risks" ? " is-open" : ""}`}
                  aria-expanded={openPanel === "risks"}
                  onClick={() => setOpenPanel((p) => (p === "risks" ? null : "risks"))}
                >
                  <ChevronRight
                    size={12}
                    className="review-pr-toggle-chev"
                    aria-hidden="true"
                  />
                  {t("Risks & testing")}{" "}
                  <span className="review-pr-toggle-count">{riskCount}</span>
                </button>
              ) : null}
              {brief.citations.length > 0 ? (
                <button
                  type="button"
                  className={`review-pr-toggle${openPanel === "citations" ? " is-open" : ""}`}
                  aria-expanded={openPanel === "citations"}
                  onClick={() => setOpenPanel((p) => (p === "citations" ? null : "citations"))}
                >
                  <ChevronRight
                    size={12}
                    className="review-pr-toggle-chev"
                    aria-hidden="true"
                  />
                  {t("Citations")}{" "}
                  <span className="review-pr-toggle-count">{brief.citations.length}</span>
                </button>
              ) : null}
            </div>
          ) : null}

          {openPanel === "changes" && brief.steps.length > 0 ? (
            <div className="review-pr-panel">
              <ol className="review-steps">
                {brief.steps.map((step, i) => (
                  <li key={i} className="review-step">
                    <span className="review-step-num" aria-hidden="true">
                      {i + 1}.
                    </span>
                    <span className="review-step-text">{step}</span>
                  </li>
                ))}
              </ol>
            </div>
          ) : null}

          {openPanel === "risks" && riskCount > 0 ? (
            <div className="review-pr-panel">
              {brief.caveats.length > 0 ? (
                <ul className="review-risks">
                  {brief.caveats.map((caveat, i) => (
                    <li key={i} className="review-risk">
                      <span className="review-risk-dot" aria-hidden="true" />
                      <span>{caveat}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {brief.sideEffects.length > 0 ? (
                <div className="review-pr-sideeffects">
                  <div className="review-subhead">{t("Side effects")}</div>
                  <ul className="review-risks review-risks--side">
                    {brief.sideEffects.map((effect, i) => (
                      <li key={i} className="review-risk">
                        <span className="review-risk-dot is-side" aria-hidden="true" />
                        <span>{effect}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}

          {openPanel === "citations" && brief.citations.length > 0 ? (
            <div className="review-pr-panel">
              <div className="review-citations">
                <CitationList citations={brief.citations} onNavigate={handleCitation} compact />
              </div>
            </div>
          ) : null}

          <div className="review-brief-footer">
            <span>
              {t("Generated by")} <strong>{nameForAgent(freshRecord.agent)}</strong>
              {freshRecord.model ? (
                <>
                  {" "}
                  · <span className="review-brief-footer-model">{freshRecord.model}</span>
                </>
              ) : null}
            </span>
            <span title={formatTimestamp(freshRecord.createdAt)}>
              {formatRelativeTime(freshRecord.createdAt)}
            </span>
          </div>
        </div>
      ) : null}

      {showEmptyCta ? (
        <div className="review-pr-empty">
          <p className="review-explain-helper">
            {t("What does {compare} add on top of {base}?", {
              compare: compareLabelText,
              base: baseLabelText,
            })}
          </p>
          <div className="review-explain-cta">
            <button
              type="button"
              className="btn btn-ghost btn-sm review-explain-all-btn"
              onClick={() => startExplain(false)}
              disabled={!selectedAgent}
              title={
                selectedAgent
                  ? t("Explain what {compare} adds on top of {base} using {agent}", {
                      compare: compareLabelText,
                      base: baseLabelText,
                      agent: agentLabel ?? "",
                    })
                  : t("Install a coding-agent CLI to explain this PR")
              }
            >
              <Sparkles size={14} aria-hidden="true" />
              {t("Explain this PR")}
            </button>
            {!selectedAgent ? (
              <span className="review-agent-note is-warn">
                <AlertTriangle size={12} aria-hidden="true" />{" "}
                {t("No coding-agent CLI found — install Claude Code, Codex, or opencode to explain this PR.")}
              </span>
            ) : null}
          </div>
          {agentsError ? (
            <div className="review-explain-note">
              <span>{t("Agent detection failed: {error}", { error: agentsError })}</span>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
