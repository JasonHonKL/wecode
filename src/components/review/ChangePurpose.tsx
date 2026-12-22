import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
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
import { cancelExplain, explainChange, getChangeAnnotation } from "../../lib/ipc";
import { getUiLanguage } from "../../lib/appSettings";
import { useI18n } from "../../i18n";
import type {
  AgentId,
  AgentInfo,
  AnnotationRecord,
  BriefInput,
  Citation,
  NodeRef,
  Settings,
} from "../../types/wire";
import { AgentModelPicker } from "../AgentModelPicker";
import { CitationList } from "../Citations";

interface ChangePurposeProps {
  worktreePath: string;
  /** Effective base branch for cache keys and explain_change requests. */
  baseBranch?: string | null;
  symbol: NodeRef;
  agents: AgentInfo[];
  agentsLoading: boolean;
  agentsError: string | null;
  selectedAgent: AgentId | null;
  onChooseAgent: (id: AgentId) => void | Promise<unknown>;
  onUpdateSettings: (patch: Partial<Settings>) => Promise<string | null>;
  model: string | null;
  onOpenPreview: (filePath: string, line?: number | null, endLine?: number | null) => void;
  /** Fresh annotation pushed from the batch "Explain all changes" run for this symbol. */
  liveRecord?: { symbolId: string; record: AnnotationRecord; tick: number } | null;
  /** Reports fresh annotations so the review graph can show "explained" markers. */
  onRecord?: (symbolId: string, record: AnnotationRecord) => void;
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

function confidenceLabel(level: string): string {
  const conf = level === "high" || level === "medium" || level === "low" ? level : "low";
  return conf.charAt(0).toUpperCase() + conf.slice(1);
}

function InputItem({ input }: { input: BriefInput }) {
  const { t } = useI18n();
  return (
    <li className="review-input">
      <div className="review-input-head">
        <code className="review-input-name">{input.name || t("input")}</code>
        {input.source ? (
          <span className="review-input-source" title={input.source}>
            {input.source}
          </span>
        ) : null}
      </div>
      {input.meaning ? <div className="review-input-meaning">{input.meaning}</div> : null}
    </li>
  );
}

function ReviewDisclosure({
  title,
  count,
  children,
}: {
  title: string;
  count: number;
  children: ReactNode;
}) {
  return (
    <details className="review-disclosure">
      <summary className="review-disclosure-summary">
        <ChevronRight size={12} className="review-disclosure-chev" aria-hidden="true" />
        <span>{title}</span>
        <span className="review-disclosure-count">{count}</span>
      </summary>
      <div className="review-disclosure-body">{children}</div>
    </details>
  );
}

/**
 * "Purpose" block for the focused Review change: loads the cached explanation, streams
 * a fresh one from the local agent (same explain:event plumbing as BriefPanel), and
 * renders the brief as purpose + key changes + risks + citations.
 */
export function ChangePurpose({
  worktreePath,
  baseBranch = null,
  symbol,
  agents,
  agentsLoading,
  agentsError,
  selectedAgent,
  onChooseAgent,
  onUpdateSettings,
  model,
  onOpenPreview,
  liveRecord = null,
  onRecord,
}: ChangePurposeProps) {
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
  const activeRef = useRef<ActiveRun | null>(null);
  const rawBoxRef = useRef<HTMLPreElement | null>(null);

  const agentLabel = selectedAgent
    ? agents.find((a) => a.id === selectedAgent)?.name || agentDisplayName(selectedAgent)
    : null;
  const nameForAgent = (id: string) =>
    agents.find((a) => a.id === id)?.name || agentDisplayName(id);

  // Load the latest cached explanation for this worktree symbol.
  useEffect(() => {
    let alive = true;
    setPhase("loading");
    setLoadError(null);
    setRecord(null);
    getChangeAnnotation(worktreePath, symbol.id, getUiLanguage(), baseBranch ?? null)
      .then((rec) => {
        if (!alive) return;
        setRecord(rec ?? null);
        setPhase(rec ? "ready" : "empty");
        if (rec && rec.fresh) onRecord?.(symbol.id, rec);
      })
      .catch((e) => {
        if (!alive) return;
        setLoadError(errMsg(e));
        setPhase("error");
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [worktreePath, symbol.id, lang, loadNonce, baseBranch]);

  // A batch "Explain all changes" run finished this symbol: show it immediately,
  // cancelling any local stream so the authoritative record wins.
  useEffect(() => {
    if (!liveRecord || liveRecord.symbolId !== symbol.id) return;
    const a = activeRef.current;
    if (a) {
      a.cancelled = true;
      a.unsub?.();
      activeRef.current = null;
      void cancelExplain(a.requestId).catch(() => {});
    }
    setRecord(liveRecord.record);
    setPhase("ready");
    setLoadError(null);
    setRun(null);
    setRaw("");
    setBriefRev((n) => n + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveRecord?.tick, liveRecord?.symbolId]);

  // Cancel an in-flight run when the focused change unmounts (focus/worktree changed).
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
    let status = t("Reading the diff…");
    const startedAt = Date.now();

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
      onRecord?.(symbol.id, rec);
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

    explainChange({
      requestId,
      worktreePath,
      symbolId: symbol.id,
      agent: selectedAgent,
      model: model ?? null,
      language: getUiLanguage(),
      baseBranch: baseBranch ?? null,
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
  const stale = record ? !record.fresh : false;
  const running = Boolean(run?.running);
  const canExplain = Boolean(selectedAgent) && !running;
  const showEmptyCta = !record && !run && (phase === "empty" || phase === "error");

  const handleCitation = (citation: Citation) => {
    const loc = citationLocation(citation);
    if (!loc || !loc.file.trim()) return;
    onOpenPreview(loc.file, loc.startLine, loc.endLine);
  };

  return (
    <section className="review-block review-purpose-block" aria-label={t("Purpose")}>
      <div className="review-block-head">
        <div className="section-label">{t("Purpose")}</div>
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
          {record && brief ? (
            <span
              className={`review-confidence is-${brief.confidence}`}
              title={t("Model confidence: {level}", { level: t(brief.confidence) })}
            >
              <span className="review-confidence-dot" aria-hidden="true" />
              {t(`${confidenceLabel(brief.confidence)} confidence`)}
            </span>
          ) : null}
          {record ? (
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              onClick={() => startExplain(true)}
              disabled={!canExplain}
              title={stale ? t("Regenerate this explanation") : t("Regenerate explanation")}
              aria-label={t("Regenerate explanation")}
            >
              <RefreshCw size={13} className={running ? "spin" : ""} />
            </button>
          ) : null}
        </div>
      </div>

      {phase === "loading" && !record && !run ? (
        <div className="review-explain-loading" role="status">
          <LoaderCircle size={12} className="spin" /> {t("Checking for a saved explanation…")}
        </div>
      ) : null}

      {phase === "error" && !record ? (
        <div className="review-explain-note" role="alert">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>
            {t("Couldn’t check for a saved explanation: {error}.", { error: loadError ?? "" })}{" "}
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
                {friendlyExplainStatus(run.status, t("Reading the diff…"))}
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

      {stale && record ? (
        <div className="review-stale" role="status">
          <History size={13} aria-hidden="true" />
          <span>{t("The diff changed since this explanation was generated.")}</span>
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

      {record && brief ? (
        <div className="review-brief" key={`brief-${briefRev}`}>
          <p className="review-purpose-text">
            {brief.purpose || t("No purpose was provided.")}
          </p>

          {brief.inputs.length > 0 ? (
            <div className="review-brief-group review-io-block">
              <div className="review-subhead">{t("Inputs")}</div>
              <ul className="review-inputs">
                {brief.inputs.slice(0, 4).map((inp, i) => (
                  <InputItem key={`${inp.name}-${i}`} input={inp} />
                ))}
              </ul>
              {brief.inputs.length > 4 ? (
                <details className="review-disclosure review-inputs-more">
                  <summary className="review-disclosure-summary">
                    <ChevronRight
                      size={12}
                      className="review-disclosure-chev"
                      aria-hidden="true"
                    />
                    <span>{t("Show all {n} inputs", { n: brief.inputs.length })}</span>
                  </summary>
                  <div className="review-disclosure-body">
                    <ul className="review-inputs">
                      {brief.inputs.slice(4).map((inp, i) => (
                        <InputItem key={`${inp.name}-more-${i}`} input={inp} />
                      ))}
                    </ul>
                  </div>
                </details>
              ) : null}
            </div>
          ) : null}

          {brief.outputs.trim().length > 0 ? (
            <div className="review-brief-group review-io-block">
              <div className="review-subhead">{t("Outputs")}</div>
              <p className="review-outputs-text">{brief.outputs}</p>
            </div>
          ) : null}

          {brief.steps.length > 0 ? (
            <div className="review-brief-group">
              <div className="review-subhead">{t("Key changes")}</div>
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

          {brief.caveats.length > 0 ? (
            brief.caveats.length <= 3 ? (
              <div className="review-brief-group">
                <div className="review-subhead">{t("Risks to watch")}</div>
                <ul className="review-risks">
                  {brief.caveats.map((caveat, i) => (
                    <li key={i} className="review-risk">
                      <span className="review-risk-dot" aria-hidden="true" />
                      <span>{caveat}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <ReviewDisclosure title={t("Risks to watch")} count={brief.caveats.length}>
                <ul className="review-risks">
                  {brief.caveats.map((caveat, i) => (
                    <li key={i} className="review-risk">
                      <span className="review-risk-dot" aria-hidden="true" />
                      <span>{caveat}</span>
                    </li>
                  ))}
                </ul>
              </ReviewDisclosure>
            )
          ) : null}

          {brief.citations.length > 0 ? (
            brief.citations.length <= 4 ? (
              <div className="review-brief-group">
                <div className="review-subhead">{t("Citations")}</div>
                <div className="review-citations">
                  <CitationList citations={brief.citations} onNavigate={handleCitation} compact />
                </div>
              </div>
            ) : (
              <ReviewDisclosure title={t("Citations")} count={brief.citations.length}>
                <div className="review-citations">
                  <CitationList citations={brief.citations} onNavigate={handleCitation} compact />
                </div>
              </ReviewDisclosure>
            )
          ) : null}

          <div className="review-brief-footer">
            <span>
              {t("Generated by")} <strong>{nameForAgent(record.agent)}</strong>
              {record.model ? (
                <>
                  {" "}
                  · <span className="review-brief-footer-model">{record.model}</span>
                </>
              ) : null}
            </span>
            <span title={formatTimestamp(record.createdAt)}>
              {formatRelativeTime(record.createdAt)}
            </span>
          </div>
        </div>
      ) : null}

      {showEmptyCta ? (
        <div className="review-explain-empty">
          <p className="review-explain-helper">
            {t("Not sure why this changed? Ask your agent to explain the diff.")}
          </p>
          <div className="review-explain-cta">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => startExplain(false)}
              disabled={!selectedAgent || agentsLoading}
              title={
                selectedAgent
                  ? t("Explain this change using {agent}", { agent: agentLabel ?? "" })
                  : t("Install a coding-agent CLI to explain changes")
              }
            >
              {agentsLoading && !selectedAgent ? (
                <LoaderCircle size={14} className="spin" />
              ) : (
                <Sparkles size={14} />
              )}
              {t("Explain this change")}
            </button>
            {!selectedAgent ? (
              agentsLoading ? (
                <span className="review-agent-note">
                  <LoaderCircle size={11} className="spin" /> {t("Looking for coding agents…")}
                </span>
              ) : (
                <span className="review-agent-note is-warn">
                  <AlertTriangle size={12} aria-hidden="true" />{" "}
                  {t("No coding-agent CLI found — install Claude Code, Codex, or opencode to explain changes.")}
                </span>
              )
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
