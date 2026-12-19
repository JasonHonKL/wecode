import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  AlertTriangle,
  ChevronRight,
  History,
  LoaderCircle,
  RefreshCw,
  Sparkles,
  Square,
} from "lucide-react";
import { getAnnotation } from "../lib/ipc";
import { agentDisplayName, errMsg, formatRelativeTime, formatTimestamp } from "../lib/format";
import { normalizeBrief } from "../lib/brief";
import { getModelForAgent, useAppSettings } from "../lib/appSettings";
import {
  briefRunKey,
  cancelBriefRun,
  dismissBriefRunError,
  getBriefRunState,
  startBriefRun,
  subscribeBriefRun,
} from "../lib/briefRuns";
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
  useAppSettings();
  const [record, setRecord] = useState<AnnotationRecord | null>(null);
  const [phase, setPhase] = useState<Phase>("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadNonce, setLoadNonce] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const rawBoxRef = useRef<HTMLPreElement | null>(null);

  // Runs live in the module-level store; this panel only reflects the run for its key.
  const runKey = briefRunKey(targetKind, targetId);
  const subscribeRun = useCallback(
    (listener: () => void) => subscribeBriefRun(runKey, listener),
    [runKey],
  );
  const getRunSnapshot = useCallback(() => getBriefRunState(runKey), [runKey]);
  const runState = useSyncExternalStore(subscribeRun, getRunSnapshot, getRunSnapshot);

  const agentNames = useMemo(() => agentNameMap(agents), [agents]);
  const agentLabel = selectedAgent
    ? (agentNames[selectedAgent] ?? agentDisplayName(selectedAgent))
    : null;
  const configuredModel = selectedAgent ? getModelForAgent(selectedAgent) : null;

  // Load cached annotation on mount / retry. A store record (from a run that kept
  // going in the background) takes precedence over the fetched one.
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

  const effectiveRecord = runState?.record ?? record;
  const runRunning = Boolean(runState?.running);
  const runError = runState?.error ?? null;
  const runStream = runState?.stream ?? "";
  const runStartedAt = runState?.startedAt ?? 0;

  const elapsed = runRunning ? Math.max(0, Math.floor((now - runStartedAt) / 1000)) : 0;

  useEffect(() => {
    if (!runRunning) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(id);
  }, [runState?.requestId, runRunning]);

  useEffect(() => {
    const el = rawBoxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [runStream]);

  const cancelRun = () => {
    cancelBriefRun(runKey);
  };

  const dismissError = () => {
    dismissBriefRunError(runKey);
  };

  const startExplain = (force: boolean) => {
    if (!selectedAgent) return;
    startBriefRun({
      targetKind,
      targetId,
      agent: selectedAgent,
      model: getModelForAgent(selectedAgent),
      force,
    });
  };

  const brief = useMemo(
    () => (effectiveRecord ? normalizeBrief(effectiveRecord.payload) : null),
    [effectiveRecord],
  );
  const canExplain = Boolean(selectedAgent) && !runRunning;
  const stale = effectiveRecord ? !effectiveRecord.fresh : false;
  const targetWord = targetKind === "folder" ? "folder" : "symbol";
  const showSkeleton = phase === "loading" && !effectiveRecord && !runRunning && !runError;
  const showLoadError = phase === "error" && !effectiveRecord && !runRunning && !runError;
  const showEmpty = phase === "empty" && !effectiveRecord && !runRunning && !runError;

  return (
    <section className="brief-panel" aria-label="Explain">
      <div className="brief-controls">
        <div className="brief-controls-left">
          <AgentSelect
            agents={agents}
            agentsLoading={agentsLoading}
            selectedAgent={selectedAgent}
            onChooseAgent={onChooseAgent}
            disabled={runRunning}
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
        {effectiveRecord ? (
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            onClick={() => startExplain(true)}
            disabled={!canExplain}
            title={stale ? "Source changed — regenerate this brief" : "Refresh this brief"}
            aria-label={stale ? "Regenerate brief" : "Refresh brief"}
          >
            {runRunning ? (
              <LoaderCircle size={13} className="spin" />
            ) : (
              <RefreshCw size={13} />
            )}
          </button>
        ) : null}
      </div>

      {showSkeleton ? <BriefSkeleton /> : null}

      {showLoadError ? (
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

      {showEmpty ? (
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

      {runRunning ? (
        <div className="run-panel" role="status" aria-live="polite">
          <div className="run-head">
            <LoaderCircle size={14} className="spin run-spin" aria-hidden="true" />
            <span className="run-status">{runState?.status || "Working…"}</span>
            <span className="run-elapsed" title="Elapsed time">
              {elapsed}s
            </span>
            <button type="button" className="btn btn-quiet btn-sm run-cancel" onClick={cancelRun}>
              <Square size={10} /> Cancel
            </button>
          </div>
          {runStream ? (
            <details className="run-raw-details">
              <summary>Show raw output</summary>
              <pre className="run-raw" ref={rawBoxRef}>
                {runStream}
              </pre>
            </details>
          ) : null}
        </div>
      ) : runError ? (
        <div className="run-error" role="alert">
          <div className="run-error-head">
            <AlertTriangle size={15} />
            <div>
              <strong>Explain failed</strong>
              <div className="run-error-msg">{runError}</div>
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
      ) : null}

      {effectiveRecord && brief ? (
        <div className="brief" key={`brief-${effectiveRecord.id}`}>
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
              <strong>{agentNames[effectiveRecord.agent] ?? agentDisplayName(effectiveRecord.agent)}</strong>
              {effectiveRecord.model ? (
                <>
                  {" "}
                  · <span className="brief-footer-model">{effectiveRecord.model}</span>
                </>
              ) : null}
            </span>
            <span title={formatTimestamp(effectiveRecord.createdAt)}>
              {formatRelativeTime(effectiveRecord.createdAt)}
            </span>
          </div>
        </div>
      ) : null}
    </section>
  );
}
