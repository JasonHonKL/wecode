import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Bot,
  LoaderCircle,
  Plus,
  RefreshCw,
  Users,
} from "lucide-react";
import { tCount, useI18n } from "../../i18n";
import { getModelForAgent, getUiLanguage } from "../../lib/appSettings";
import {
  cancelChecks,
  isActiveRunStatus,
  loadDiffStats,
  loadLog,
  refreshRuns,
  runChecks,
  startRun,
  stopRun,
  useAgentsStore,
} from "../../lib/agentsStore";
import { errMsg } from "../../lib/format";
import type { AgentId, AgentInfo, AgentRun, StartAgentRunRequest } from "../../types/wire";
import { ManagerPanel } from "../agents/ManagerPanel";
import { NewAgentForm } from "../agents/NewAgentForm";
import { AgentRunCard } from "../agents/RunCard";

const AGENTS_UI_KEY = "wecode.agents.ui";

interface AgentsUiState {
  expandedId: string | null;
  newFormOpen: boolean;
  highlightId: string | null;
}

function loadAgentsUi(): AgentsUiState {
  const base: AgentsUiState = { expandedId: null, newFormOpen: false, highlightId: null };
  try {
    const raw = window.localStorage.getItem(AGENTS_UI_KEY);
    if (!raw) return base;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return base;
    const r = parsed as Partial<AgentsUiState>;
    return {
      expandedId: typeof r.expandedId === "string" && r.expandedId ? r.expandedId : null,
      newFormOpen: Boolean(r.newFormOpen),
      highlightId: typeof r.highlightId === "string" && r.highlightId ? r.highlightId : null,
    };
  } catch {
    return base;
  }
}

// Module-level so returning to the Agents tab restores expanded panels immediately
// (also persisted to localStorage so reloads keep the open card/form).
let agentsUiState: AgentsUiState = loadAgentsUi();

function saveAgentsUi(next: AgentsUiState): void {
  agentsUiState = next;
  try {
    window.localStorage.setItem(AGENTS_UI_KEY, JSON.stringify(next));
  } catch {
    // localStorage can be unavailable — module state still survives tab switches.
  }
}

interface AgentsViewProps {
  refreshTick: number;
  projectRoot: string;
  agents: AgentInfo[];
  agentsLoading: boolean;
  agentsError: string | null;
  selectedAgent: AgentId | null;
  onChooseAgent: (id: AgentId) => void;
  onOpenReview: (worktreePath: string) => void;
}

/** Agents tab: Manager chat on the left, worker-agent runs on the right. */
export function AgentsView({
  refreshTick,
  projectRoot,
  agents,
  agentsLoading,
  agentsError,
  selectedAgent,
  onChooseAgent,
  onOpenReview,
}: AgentsViewProps) {
  const { t } = useI18n();
  const snapshot = useAgentsStore();
  const [ui, setUi] = useState<AgentsUiState>(() => agentsUiState);
  const [actionError, setActionError] = useState<string | null>(null);
  const newFormOpen = ui.newFormOpen;
  const expandedId = ui.expandedId;
  const highlightId = ui.highlightId;
  const setNewFormOpen = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    setUi((prev) => {
      const value = typeof next === "function" ? next(prev.newFormOpen) : next;
      if (value === prev.newFormOpen) return prev;
      const updated = { ...prev, newFormOpen: value };
      saveAgentsUi(updated);
      return updated;
    });
  }, []);
  const setExpandedId = useCallback((next: string | null | ((prev: string | null) => string | null)) => {
    setUi((prev) => {
      const value = typeof next === "function" ? next(prev.expandedId) : next;
      if (value === prev.expandedId) return prev;
      const updated = { ...prev, expandedId: value };
      saveAgentsUi(updated);
      return updated;
    });
  }, []);
  const setHighlightId = useCallback((next: string | null | ((prev: string | null) => string | null)) => {
    setUi((prev) => {
      const value = typeof next === "function" ? next(prev.highlightId) : next;
      if (value === prev.highlightId) return prev;
      const updated = { ...prev, highlightId: value };
      saveAgentsUi(updated);
      return updated;
    });
  }, []);

  const model = selectedAgent ? getModelForAgent(selectedAgent) : null;

  useEffect(() => {
    void refreshRuns();
  }, [refreshTick]);

  // Load diff stats once per finished run.
  useEffect(() => {
    for (const run of snapshot.runs) {
      if (isActiveRunStatus(run.status)) continue;
      if (!run.worktreePath) continue;
      void loadDiffStats(run);
    }
  }, [snapshot.runs]);

  // Clear the transient highlight after a moment.
  useEffect(() => {
    if (!highlightId) return;
    const timer = window.setTimeout(() => {
      setHighlightId((cur) => (cur === highlightId ? null : cur));
    }, 2400);
    return () => window.clearTimeout(timer);
  }, [highlightId, setHighlightId]);

  const focusRun = useCallback((runId: string) => {
    setHighlightId(runId);
    window.requestAnimationFrame(() => {
      const el = document.getElementById(`agent-run-${runId}`);
      if (el) el.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  }, [setHighlightId]);

  const handleStart = useCallback(async (request: StartAgentRunRequest): Promise<AgentRun> => {
    setActionError(null);
    const run = await startRun(request);
    setHighlightId(run.id);
    window.requestAnimationFrame(() => {
      const el = document.getElementById(`agent-run-${run.id}`);
      if (el) el.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
    return run;
  }, [setHighlightId]);

  const handleStop = (run: AgentRun) => {
    setActionError(null);
    void stopRun(run.id).catch((e) => setActionError(errMsg(e)));
  };

  const handleRunChecks = (run: AgentRun) => {
    if (!selectedAgent) return;
    setActionError(null);
    void runChecks(run.id, {
      agent: selectedAgent,
      model: getModelForAgent(selectedAgent),
      language: getUiLanguage(),
    });
  };

  const runs = snapshot.runs;
  const activeCount = runs.filter((r) => isActiveRunStatus(r.status)).length;
  const hasRuns = runs.length > 0;

  return (
    <div className="agents-view">
      <div className="agents-inner">
        <header className="agents-header">
          <div className="eyebrow">{t("Agents")}</div>
          <h1 className="agents-title">{t("Your agent team, in one calm place")}</h1>
          <p className="agents-sub">
            {t(
              "Plan work with the Manager, then spawn worker agents in their own worktrees. Watch them stream, review their changes, and run your instructions before opening a PR.",
            )}
          </p>
        </header>

        <div className="agents-grid">
          <ManagerPanel
            projectRoot={projectRoot}
            agents={agents}
            agentsLoading={agentsLoading}
            agentsError={agentsError}
            selectedAgent={selectedAgent}
            model={model}
            onChooseAgent={onChooseAgent}
            runs={runs}
            onFocusRun={focusRun}
          />

          <section className="agents-panel agents-runs" aria-label={t("Agents")}>
            <header className="agents-panel-head agents-runs-head">
              <div className="agents-panel-title">
                <Users size={15} className="agents-panel-icon" aria-hidden="true" />
                <span className="section-label">{t("Agents")}</span>
                {hasRuns ? (
                  <span className="agents-runs-counts" aria-live="polite">
                    {activeCount > 0
                      ? tCount(activeCount, "{n} working", "{n} working")
                      : tCount(runs.length, "{n} run", "{n} runs")}
                  </span>
                ) : null}
              </div>
              <div className="agents-runs-toolbar">
                <button
                  type="button"
                  className="btn btn-quiet btn-sm"
                  onClick={() => void refreshRuns()}
                  disabled={snapshot.loading}
                  title={t("Refresh agent runs")}
                >
                  <RefreshCw
                    size={12}
                    className={snapshot.loading ? "spin" : ""}
                    aria-hidden="true"
                  />
                  {t("Refresh")}
                </button>
                <button
                  type="button"
                  className={`btn btn-sm${newFormOpen ? " btn-ghost" : " btn-primary"}`}
                  onClick={() => setNewFormOpen((v) => !v)}
                  aria-expanded={newFormOpen}
                  title={t("Start a worker agent manually")}
                >
                  <Plus size={13} aria-hidden="true" />
                  {t("New agent")}
                </button>
              </div>
            </header>

            {newFormOpen ? (
              <NewAgentForm
                agents={agents}
                selectedAgent={selectedAgent}
                onStart={handleStart}
                onCancel={() => setNewFormOpen(false)}
              />
            ) : null}

            {actionError ? (
              <div className="agents-inline-error" role="alert">
                <AlertTriangle size={13} aria-hidden="true" />
                <span>{actionError}</span>
              </div>
            ) : null}

            {snapshot.error && hasRuns ? (
              <div className="agents-inline-error" role="alert">
                <AlertTriangle size={13} aria-hidden="true" />
                <span>{t("Couldn’t refresh runs: {error}", { error: snapshot.error })}</span>
                <button type="button" className="link-btn" onClick={() => void refreshRuns()}>
                  {t("Retry")}
                </button>
              </div>
            ) : null}

            {!hasRuns ? (
              snapshot.loading ? (
                <div className="agents-runs-loading" role="status" aria-label={t("Loading agent runs")}>
                  <LoaderCircle size={14} className="spin" aria-hidden="true" />
                  <span>{t("Loading agent runs…")}</span>
                </div>
              ) : snapshot.error ? (
                <div className="agents-inline-error" role="alert">
                  <AlertTriangle size={13} aria-hidden="true" />
                  <span>{t("Couldn’t load runs: {error}", { error: snapshot.error })}</span>
                  <button type="button" className="link-btn" onClick={() => void refreshRuns()}>
                    {t("Retry")}
                  </button>
                </div>
              ) : (
                <div className="agents-runs-empty">
                  <span className="agents-runs-empty-icon" aria-hidden="true">
                    <Bot size={20} />
                  </span>
                  <div className="agents-runs-empty-title">{t("No agent runs yet")}</div>
                  <p className="agents-runs-empty-text">
                    {t(
                      "Ask the Manager for a plan and spawn a suggested task, or start a worker agent manually. Runs appear here with live logs, diff stats and checks.",
                    )}
                  </p>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setNewFormOpen(true)}
                  >
                    <Plus size={13} aria-hidden="true" /> {t("New agent")}
                  </button>
                </div>
              )
            ) : (
              <div className="agents-runs-list">
                {runs.map((run) => (
                  <AgentRunCard
                    key={run.id}
                    run={run}
                    agents={agents}
                    selectedAgent={selectedAgent}
                    log={snapshot.logs[run.id]}
                    diff={snapshot.diffs[run.id]}
                    validation={snapshot.validations[run.id]}
                    expanded={expandedId === run.id}
                    highlighted={highlightId === run.id}
                    onToggleExpand={() =>
                      setExpandedId((cur) => (cur === run.id ? null : run.id))
                    }
                    onStop={() => handleStop(run)}
                    onReview={() => onOpenReview(run.worktreePath)}
                    onRunChecks={() => handleRunChecks(run)}
                    onCancelChecks={() => cancelChecks(run.id)}
                    onLoadLog={() => void loadLog(run.id)}
                    onRetryDiff={() => void loadDiffStats(run, true)}
                  />
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
