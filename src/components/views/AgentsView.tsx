import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Bot, LoaderCircle, Map as MapIcon, Plus, RefreshCw, Users } from "lucide-react";
import { tCount, useI18n } from "../../i18n";
import { getModelForAgent, getUiLanguage, useAppSettings } from "../../lib/appSettings";
import {
  cancelChecks,
  isActiveRunStatus,
  loadDiffStats,
  loadLog,
  refreshRuns,
  runChecks,
  startRun,
  stopRun,
  useAgentsList,
} from "../../lib/agentsStore";
import { errMsg } from "../../lib/format";
import { prefersReducedMotion } from "../../lib/prReview";
import type { AgentId, AgentInfo, AgentRun, Settings, StartAgentRunRequest } from "../../types/wire";
import { ManagerPanel } from "../agents/ManagerPanel";
import { NewAgentForm } from "../agents/NewAgentForm";
import { AgentRunCard } from "../agents/RunCard";
import { useActiveSwarmMission, refreshSwarm } from "../../lib/swarmStore";
import { activeUnits } from "../../lib/swarm";
import { TacticalMapView } from "./TacticalMapView";

const AGENTS_UI_KEY = "wecode.agents.ui";

interface AgentsUiState {
  expandedId: string | null;
  newFormOpen: boolean;
  highlightId: string | null;
  tab: "operations" | "tactical";
}

function loadAgentsUi(): AgentsUiState {
  const base: AgentsUiState = {
    expandedId: null,
    newFormOpen: false,
    highlightId: null,
    tab: "operations",
  };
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
      tab: r.tab === "tactical" ? "tactical" : "operations",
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

function reducedMotion(): boolean {
  if (typeof document !== "undefined" && document.documentElement.dataset.reduceMotion === "true") {
    return true;
  }
  return prefersReducedMotion();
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
  onUpdateSettings: (patch: Partial<Settings>) => Promise<string | null>;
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
  onUpdateSettings,
}: AgentsViewProps) {
  const { t } = useI18n();
  // Subscribe so the Manager / New agent model pickers update as settings change.
  const settings = useAppSettings();
  const list = useAgentsList();
  const [ui, setUi] = useState<AgentsUiState>(() => agentsUiState);
  const [actionError, setActionError] = useState<string | null>(null);
  const newFormOpen = ui.newFormOpen;
  const expandedId = ui.expandedId;
  const highlightId = ui.highlightId;
  const tab = ui.tab;
  const activeMission = useActiveSwarmMission();
  const missionActiveCount = activeUnits(activeMission).length;

  const setTab = useCallback((next: "operations" | "tactical") => {
    setUi((prev) => {
      if (prev.tab === next) return prev;
      const updated = { ...prev, tab: next };
      saveAgentsUi(updated);
      return updated;
    });
  }, []);

  useEffect(() => {
    void refreshSwarm().catch(() => {});
  }, [projectRoot, refreshTick]);

  const setNewFormOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      setUi((prev) => {
        const value = typeof next === "function" ? next(prev.newFormOpen) : next;
        if (value === prev.newFormOpen) return prev;
        const updated = { ...prev, newFormOpen: value };
        saveAgentsUi(updated);
        return updated;
      });
    },
    [],
  );
  const setExpandedId = useCallback(
    (next: string | null | ((prev: string | null) => string | null)) => {
      setUi((prev) => {
        const value = typeof next === "function" ? next(prev.expandedId) : next;
        if (value === prev.expandedId) return prev;
        const updated = { ...prev, expandedId: value };
        saveAgentsUi(updated);
        return updated;
      });
    },
    [],
  );
  const setHighlightId = useCallback(
    (next: string | null | ((prev: string | null) => string | null)) => {
      setUi((prev) => {
        const value = typeof next === "function" ? next(prev.highlightId) : next;
        if (value === prev.highlightId) return prev;
        const updated = { ...prev, highlightId: value };
        saveAgentsUi(updated);
        return updated;
      });
    },
    [],
  );

  const storedModel = selectedAgent ? settings.models?.[selectedAgent] ?? "" : "";
  const runs = list.runs;

  useEffect(() => {
    void refreshRuns();
  }, [refreshTick]);

  // Load diff stats once per finished run.
  useEffect(() => {
    for (const run of runs) {
      if (isActiveRunStatus(run.status)) continue;
      if (!run.worktreePath) continue;
      void loadDiffStats(run);
    }
  }, [runs]);

  // Clear the transient highlight after a moment.
  useEffect(() => {
    if (!highlightId) return;
    const timer = window.setTimeout(() => {
      setHighlightId((cur) => (cur === highlightId ? null : cur));
    }, 2400);
    return () => window.clearTimeout(timer);
  }, [highlightId, setHighlightId]);

  const focusRun = useCallback(
    (runId: string) => {
      setHighlightId(runId);
      window.requestAnimationFrame(() => {
        const el = document.getElementById(`agent-run-${runId}`);
        if (el) {
          el.scrollIntoView({
            block: "nearest",
            behavior: reducedMotion() ? "auto" : "smooth",
          });
        }
      });
    },
    [setHighlightId],
  );

  const handleFocusRunFromTactical = useCallback(
    (runId: string) => {
      setTab("operations");
      focusRun(runId);
    },
    [setTab, focusRun],
  );

  const handleStart = useCallback(
    async (request: StartAgentRunRequest): Promise<AgentRun> => {
      setActionError(null);
      const run = await startRun(request);
      setHighlightId(run.id);
      window.requestAnimationFrame(() => {
        const el = document.getElementById(`agent-run-${run.id}`);
        if (el) {
          el.scrollIntoView({
            block: "nearest",
            behavior: reducedMotion() ? "auto" : "smooth",
          });
        }
      });
      return run;
    },
    [setHighlightId],
  );

  const handleStop = useCallback((runId: string) => {
    setActionError(null);
    void stopRun(runId).catch((e) => setActionError(errMsg(e)));
  }, []);

  const handleRunChecks = useCallback(
    (runId: string) => {
      if (!selectedAgent) return;
      setActionError(null);
      void runChecks(runId, {
        agent: selectedAgent,
        model: getModelForAgent(selectedAgent),
        language: getUiLanguage(),
      });
    },
    [selectedAgent],
  );

  const handleCancelChecks = useCallback((runId: string) => {
    cancelChecks(runId);
  }, []);

  const handleLoadLog = useCallback((runId: string) => {
    void loadLog(runId);
  }, []);

  const handleRetryDiff = useCallback((run: AgentRun) => {
    void loadDiffStats(run, true);
  }, []);

  const handleToggleExpand = useCallback(
    (runId: string) => {
      setExpandedId((cur) => (cur === runId ? null : runId));
    },
    [setExpandedId],
  );

  const handleCloseNewForm = useCallback(() => {
    setNewFormOpen(false);
  }, [setNewFormOpen]);

  const activeCount = runs.reduce(
    (count, run) => count + (isActiveRunStatus(run.status) ? 1 : 0),
    0,
  );
  const hasRuns = runs.length > 0;

  return (
    <div className="agents-view">
      <div className="agents-inner">
        <header className="agents-topbar">
          <div className="agents-topbar-title">
            <h1 className="agents-title">
              <Users size={17} className="agents-title-icon" aria-hidden="true" />
              <span>{t("Agents")}</span>
            </h1>
            <p className="agents-sub">
              {t("Plan with the Manager, spawn workers, and watch them stream in their own worktrees.")}
            </p>
          </div>
          <div className="agents-topbar-actions">
            <div className="agents-topbar-summary" aria-live="polite">
              {activeCount > 0 ? (
                <>
                  <span className="agents-live-dot" aria-hidden="true" />
                  <span className="agents-live-working">
                    {tCount(activeCount, "{n} working", "{n} working")}
                  </span>
                </>
              ) : (
                <span className="agents-live-idle">{hasRuns ? t("Idle") : t("No runs yet")}</span>
              )}
              {hasRuns ? (
                <span className="agents-live-total">
                  · {tCount(runs.length, "{n} run", "{n} runs")}
                </span>
              ) : null}
            </div>
            <button
              type="button"
              className="btn btn-quiet btn-sm agents-topbar-refresh"
              onClick={() => void refreshRuns()}
              disabled={list.loading}
              title={t("Refresh agent runs")}
            >
              <RefreshCw size={12} className={list.loading ? "spin" : ""} aria-hidden="true" />
              <span className="agents-topbar-btn-label">{t("Refresh")}</span>
            </button>
            <button
              type="button"
              className={`btn btn-sm agents-topbar-new${newFormOpen ? " btn-ghost" : " btn-primary"}`}
              onClick={() => setNewFormOpen((v) => !v)}
              aria-expanded={newFormOpen}
              title={t("Start a worker agent manually")}
            >
              <Plus size={13} aria-hidden="true" />
              <span>{t("New agent")}</span>
            </button>
          </div>
        </header>

        <div className="agents-mode-tabs" role="tablist" aria-label={t("Agent operations modes")}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "operations"}
            className={`agents-mode-tab${tab === "operations" ? " is-active" : ""}`}
            onClick={() => setTab("operations")}
          >
            <Bot size={13} aria-hidden="true" />
            {t("Operations")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "tactical"}
            className={`agents-mode-tab${tab === "tactical" ? " is-active" : ""}`}
            onClick={() => setTab("tactical")}
          >
            <MapIcon size={13} aria-hidden="true" />
            {t("Tactical Ops")}
            {activeMission ? (
              <span className="agents-mode-count" title={activeMission.title}>
                {missionActiveCount}/{activeMission.units.length}
              </span>
            ) : null}
          </button>
        </div>

        {tab === "tactical" ? (
          <div className="agents-tactical-wrap">
            <TacticalMapView
              projectRoot={projectRoot}
              agents={agents}
              agentsError={agentsError}
              selectedAgent={selectedAgent}
              refreshTick={refreshTick}
              onOpenReview={onOpenReview}
              onFocusRun={handleFocusRunFromTactical}
            />
          </div>
        ) : (
        <div className="agents-grid">
          <ManagerPanel
            projectRoot={projectRoot}
            agents={agents}
            agentsLoading={agentsLoading}
            agentsError={agentsError}
            selectedAgent={selectedAgent}
            storedModel={storedModel}
            onChooseAgent={onChooseAgent}
            onUpdateSettings={onUpdateSettings}
            runs={runs}
            onFocusRun={focusRun}
            activeMissionId={activeMission?.status === "active" ? activeMission.id : null}
          />

          <section className="agents-panel agents-runs" aria-label={t("Runs")}>
            <header className="agents-panel-head agents-runs-head">
              <div className="agents-panel-title">
                <span className="section-label">{t("Runs")}</span>
                {hasRuns ? (
                  <span className="agents-runs-counts" aria-live="polite">
                    {activeCount > 0
                      ? tCount(activeCount, "{n} working", "{n} working")
                      : tCount(runs.length, "{n} run", "{n} runs")}
                  </span>
                ) : null}
              </div>
            </header>

            {newFormOpen ? (
              <NewAgentForm
                agents={agents}
                selectedAgent={selectedAgent}
                missionId={activeMission?.status === "active" ? activeMission.id : null}
                onStart={handleStart}
                onCancel={handleCloseNewForm}
                onUpdateSettings={onUpdateSettings}
              />
            ) : null}

            {actionError ? (
              <div className="agents-inline-error" role="alert">
                <AlertTriangle size={13} aria-hidden="true" />
                <span>{actionError}</span>
              </div>
            ) : null}

            {list.error && hasRuns ? (
              <div className="agents-inline-error" role="alert">
                <AlertTriangle size={13} aria-hidden="true" />
                <span>{t("Couldn’t refresh runs: {error}", { error: list.error })}</span>
                <button type="button" className="link-btn" onClick={() => void refreshRuns()}>
                  {t("Retry")}
                </button>
              </div>
            ) : null}

            {!hasRuns ? (
              list.loading ? (
                <div className="agents-runs-loading" role="status" aria-label={t("Loading agent runs")}>
                  <LoaderCircle size={14} className="spin" aria-hidden="true" />
                  <span>{t("Loading agent runs…")}</span>
                </div>
              ) : list.error ? (
                <div className="agents-inline-error" role="alert">
                  <AlertTriangle size={13} aria-hidden="true" />
                  <span>{t("Couldn’t load runs: {error}", { error: list.error })}</span>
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
                    expanded={expandedId === run.id}
                    highlighted={highlightId === run.id}
                    onToggleExpand={handleToggleExpand}
                    onStop={handleStop}
                    onReview={onOpenReview}
                    onRunChecks={handleRunChecks}
                    onCancelChecks={handleCancelChecks}
                    onLoadLog={handleLoadLog}
                    onRetryDiff={handleRetryDiff}
                  />
                ))}
              </div>
            )}
          </section>
        </div>
        )}
      </div>
    </div>
  );
}
