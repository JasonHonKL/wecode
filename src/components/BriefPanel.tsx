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
import { cancelExplain, explainTarget, getAnnotation } from "../lib/ipc";
import { agentDisplayName, errMsg, formatRelativeTime, formatTimestamp, genRequestId } from "../lib/format";
import { normalizeBrief } from "../lib/brief";
import { setBriefPresence } from "../lib/caches";
import { getModelForAgent, useAppSettings } from "../lib/appSettings";
import { useAgentEvents } from "../hooks/useAgentEvents";
import type { AgentId, AgentInfo, AnnotationRecord, Citation, TargetKind } from "../types/wire";
import { AgentSelect, agentNameMap } from "./AgentSelect";
import { CitationList } from "./Citations";

interface BriefPanelProps {
  targetKind: TargetKind;
  targetId: string;
  targetName: string;
  agents: AgentInfo[];
  agentsLoading: boolean;
  agentsError: string | null;
  selectedAgent: AgentId | null;
  onChooseAgent: (id: AgentId) => void;
  onRefreshAgents: () => void;
  onNavigateCitation: (citation: Citation) => void;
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

function BriefSkeleton() {
  return (
    <div className="brief-skeleton" aria-label="Loading brief">
      <span className="skel skel-line" style={{ width: 64 }} />
      <span className="skel skel-line" style={{ width: "92%" }} />
      <span className="skel skel-line" style={{ width: "84%" }} />
      <span className="skel skel-line" style={{ width: "60%" }} />
      <span className="skel skel-line skel-gap" style={{ width: 82 }} />
      <span className="skel skel-line" style={{ width: "88%" }} />
      <span className="skel skel-line" style={{ width: "72%" }} />
    </div>
  );
}

function ConfidenceMeta({ level }: { level: string }) {
  const conf = level === "high" || level === "medium" || level === "low" ? level : "low";
  const label = conf.charAt(0).toUpperCase() + conf.slice(1);
  return (
    <span className={`brief-confidence brief-confidence--${conf}`} title={`Model confidence: ${conf}`}>
      <span className="brief-confidence-dot" aria-hidden="true" />
      {label} confidence
    </span>
  );
}

function Disclosure({
  title,
  count,
  defaultOpen = false,
  children,
}: {
  title: string;
  count?: number;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <details
      className="brief-disclosure"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="brief-disclosure-summary">
        <ChevronRight size={13} className="brief-disclosure-chevron" aria-hidden="true" />
        <span className="brief-disclosure-title">{title}</span>
        {typeof count === "number" ? <span className="brief-disclosure-count">{count}</span> : null}
      </summary>
      <div className="brief-disclosure-body">{children}</div>
    </details>
  );
}

/** The star of the inspector: generate, stream and render a grounded Brief with citations. */
export function BriefPanel({
  targetKind,
  targetId,
  targetName,
  agents,
  agentsLoading,
  agentsError,
  selectedAgent,
  onChooseAgent,
  onRefreshAgents,
  onNavigateCitation,
}: BriefPanelProps) {
  const { subscribeExplain } = useAgentEvents();
  useAppSettings();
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

  const agentNames = useMemo(() => agentNameMap(agents), [agents]);
  const agentLabel = selectedAgent ? agentNames[selectedAgent] ?? agentDisplayName(selectedAgent) : null;
  const configuredModel = selectedAgent ? getModelForAgent(selectedAgent) : null;

  // Load cached annotation on mount (panel is keyed per target by the inspector).
  useEffect(() => {
    let alive = true;
    setPhase("loading");
    setLoadError(null);
    getAnnotation(targetKind, targetId)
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
  }, [targetKind, targetId, loadNonce]);

  // Cancel an in-flight run when the panel unmounts (target changed / inspector closed).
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
    let status = agentLabel ? `Asking ${agentLabel}…` : "Starting agent…";

    setRaw("");
    setNow(Date.now());
    setRun({ requestId, status, startedAt: Date.now(), running: true, error: null });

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
      if (targetKind === "node") setBriefPresence(targetId, true);
    };

    const finishErr = (message: string) => {
      if (activeRef.current !== local || local.cancelled || finished) return;
      finished = true;
      local.unsub?.();
      activeRef.current = null;
      setRun((prevRun) =>
        prevRun && prevRun.requestId === requestId
          ? { ...prevRun, running: false, status: "Failed", error: message || "The agent returned an error." }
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
        finishErr(ev.message?.trim() || "The agent run failed.");
      }
    });

    explainTarget({
      requestId,
      targetKind,
      targetId,
      agent: selectedAgent,
      model: getModelForAgent(selectedAgent),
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
  const canExplain = Boolean(selectedAgent) && !run?.running;
  const stale = record ? !record.fresh : false;
  const targetWord = targetKind === "folder" ? "folder" : "symbol";

  return (
    <section className="brief-panel" aria-label="Explain">
      <div className="brief-controls">
        <div className="brief-controls-left">
          <AgentSelect
            agents={agents}
            agentsLoading={agentsLoading}
            selectedAgent={selectedAgent}
            onChooseAgent={onChooseAgent}
            disabled={Boolean(run?.running)}
          />
          {selectedAgent ? (
            <span
              className="brief-model"
              title={
                configuredModel
                  ? `Model for ${agentLabel}: ${configuredModel}`
                  : "Using the agent's default model"
              }
            >
              {configuredModel ?? "Default model"}
            </span>
          ) : null}
        </div>
        {record ? (
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            onClick={() => startExplain(true)}
            disabled={!canExplain}
            title={stale ? "Source changed — regenerate this brief" : "Refresh this brief"}
            aria-label={stale ? "Regenerate brief" : "Refresh brief"}
          >
            {run?.running ? (
              <LoaderCircle size={13} className="spin" />
            ) : (
              <RefreshCw size={13} />
            )}
          </button>
        ) : null}
      </div>

      {phase === "loading" && !record ? <BriefSkeleton /> : null}

      {phase === "error" && !record ? (
        <div className="brief-error" role="alert">
          <AlertTriangle size={15} />
          <div className="brief-error-main">
            <strong>Couldn’t load the brief for {targetName}</strong>
            <span>{loadError}</span>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setLoadNonce((n) => n + 1)}
          >
            <RefreshCw size={12} /> Retry
          </button>
        </div>
      ) : null}

      {phase === "empty" && !record && !run ? (
        <div className="brief-empty">
          <p className="brief-empty-text">
            Get a grounded explanation of this {targetWord} — what it does, how it works, and where
            to look.
          </p>
          {agentsError ? (
            <div className="inline-error">
              Agent detection failed: {agentsError}.{" "}
              <button type="button" className="link-btn" onClick={onRefreshAgents}>
                Re-scan
              </button>
            </div>
          ) : null}
          {!selectedAgent && !agentsLoading ? (
            <div className="agent-missing" role="status">
              <AlertTriangle size={14} aria-hidden="true" />
              <div>
                <strong>No coding-agent CLI found.</strong> Install Claude Code, Codex, or opencode,
                then re-scan — or choose an agent in Settings.{" "}
                <button type="button" className="link-btn" onClick={onRefreshAgents}>
                  Re-scan
                </button>
              </div>
            </div>
          ) : null}
          <button
            type="button"
            className="btn btn-primary brief-explain-btn"
            onClick={() => startExplain(false)}
            disabled={!selectedAgent || agentsLoading}
            title={
              selectedAgent
                ? `Generate a brief using ${agentLabel}`
                : "Install a coding-agent CLI to enable Explain"
            }
          >
            {agentsLoading && !selectedAgent ? (
              <LoaderCircle size={15} className="spin" />
            ) : (
              <Sparkles size={15} />
            )}
            {agentsLoading && !selectedAgent
              ? "Looking for coding agents…"
              : selectedAgent
                ? `Explain with ${agentLabel}`
                : "Explain unavailable"}
          </button>
          {agentsLoading && !selectedAgent ? (
            <div className="brief-empty-note">
              <LoaderCircle size={12} className="spin" /> Checking PATH for installed agents…
            </div>
          ) : null}
        </div>
      ) : null}

      {run ? (
        run.error ? (
          <div className="run-error" role="alert">
            <div className="run-error-head">
              <AlertTriangle size={15} />
              <div>
                <strong>Explain failed</strong>
                <div className="run-error-msg">{run.error}</div>
              </div>
            </div>
            <div className="run-error-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => startExplain(true)}
                disabled={!selectedAgent}
              >
                <RefreshCw size={12} /> Retry
              </button>
              <button type="button" className="btn btn-quiet btn-sm" onClick={dismissError}>
                Dismiss
              </button>
            </div>
          </div>
        ) : (
          <div className="run-panel" role="status" aria-live="polite">
            <div className="run-head">
              <LoaderCircle size={14} className="spin run-spin" aria-hidden="true" />
              <span className="run-status">{run.status || "Working…"}</span>
              <span className="run-elapsed" title="Elapsed time">
                {elapsed}s
              </span>
              <button type="button" className="btn btn-quiet btn-sm run-cancel" onClick={cancelRun}>
                <Square size={10} /> Cancel
              </button>
            </div>
            {raw ? (
              <details className="run-raw-details">
                <summary>Show raw output</summary>
                <pre className="run-raw" ref={rawBoxRef}>
                  {raw}
                </pre>
              </details>
            ) : null}
          </div>
        )
      ) : null}

      {record && brief ? (
        <div className="brief" key={`brief-${briefRev}`}>
          {stale ? (
            <div className="stale-banner" role="status">
              <History size={14} className="stale-icon" aria-hidden="true" />
              <span className="stale-text">Source changed since this brief was generated.</span>
              <button
                type="button"
                className="btn btn-ghost btn-sm stale-action"
                onClick={() => startExplain(true)}
                disabled={!canExplain}
              >
                <RefreshCw size={12} /> Regenerate
              </button>
            </div>
          ) : null}

          <div className="brief-topline">
            <ConfidenceMeta level={brief.confidence} />
          </div>

          <section className="brief-section brief-purpose">
            <div className="section-label">Purpose</div>
            <p className="purpose-text">{brief.purpose || "No purpose was provided."}</p>
          </section>

          {brief.steps.length > 0 ? (
            <section className="brief-section">
              <div className="section-label">Steps</div>
              <ol className="brief-steps">
                {brief.steps.map((s, i) => (
                  <li key={i}>
                    <span className="brief-step-num" aria-hidden="true">
                      {i + 1}.
                    </span>
                    <span className="brief-step-text">{s}</span>
                  </li>
                ))}
              </ol>
            </section>
          ) : null}

          {brief.inputs.length > 0 ? (
            <Disclosure title="Inputs" count={brief.inputs.length} defaultOpen={brief.inputs.length <= 3}>
              <ul className="brief-inputs">
                {brief.inputs.map((inp, i) => (
                  <li key={`${inp.name}-${i}`} className="brief-input">
                    <div className="brief-input-head">
                      <code className="brief-input-name">{inp.name || "input"}</code>
                      {inp.source ? (
                        <span className="brief-input-source" title="Where this input comes from">
                          {inp.source}
                        </span>
                      ) : null}
                    </div>
                    {inp.meaning ? <div className="brief-input-meaning">{inp.meaning}</div> : null}
                  </li>
                ))}
              </ul>
            </Disclosure>
          ) : null}

          {brief.outputs ? (
            <Disclosure title="Outputs" defaultOpen={brief.outputs.length <= 220}>
              <p className="brief-text">{brief.outputs}</p>
            </Disclosure>
          ) : null}

          {brief.sideEffects.length > 0 ? (
            <Disclosure title="Side effects" count={brief.sideEffects.length}>
              <ul className="brief-list brief-list--warn">
                {brief.sideEffects.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ul>
            </Disclosure>
          ) : null}

          {brief.caveats.length > 0 ? (
            <Disclosure title="Caveats" count={brief.caveats.length}>
              <ul className="brief-list brief-list--caveat">
                {brief.caveats.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ul>
            </Disclosure>
          ) : null}

          {brief.citations.length > 0 ? (
            <Disclosure
              title="Citations"
              count={brief.citations.length}
              defaultOpen={brief.citations.length <= 4}
            >
              <CitationList citations={brief.citations} onNavigate={onNavigateCitation} />
            </Disclosure>
          ) : null}

          <div className="brief-footer">
            <span>
              Generated by{" "}
              <strong>{agentNames[record.agent] ?? agentDisplayName(record.agent)}</strong>
              {record.model ? (
                <>
                  {" "}
                  · <span className="brief-footer-model">{record.model}</span>
                </>
              ) : null}
            </span>
            <span title={formatTimestamp(record.createdAt)}>
              {formatRelativeTime(record.createdAt)}
            </span>
          </div>
        </div>
      ) : null}
    </section>
  );
}
