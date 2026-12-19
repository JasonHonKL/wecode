import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertCircle, AlertTriangle, ArrowLeft, LoaderCircle, PanelRightOpen } from "lucide-react";
import { AgentEventsProvider } from "./hooks/useAgentEvents";
import { useProject } from "./hooks/useProject";
import { useMap } from "./hooks/useMap";
import { useSelectionHistory } from "./hooks/useSelectionHistory";
import { getCachedFileNodeId } from "./lib/caches";
import { errMsg } from "./lib/format";
import { fetchNodeDetail, resolveFileNodeId } from "./lib/nodes";
import { normalizeFolderPath, normalizeTree } from "./lib/tree";
import { loadLastView, saveLastView } from "./lib/lastLocation";
import { refreshOpenPrs, toggleWatchPanel, useAgentWorkspace } from "./lib/agentWorkspace";
import { useI18n } from "./i18n";
import type { AgentId, Citation, NodeRef } from "./types/wire";
import type { ToastItem, ToastKind, ViewId } from "./types/ui";
import { AgentWatchPanel } from "./components/AgentWatchPanel";
import { BootErrorScreen, BootSplash, Landing } from "./components/Landing";
import { IndexProgressStrip, IndexSummaryBanner } from "./components/IndexStatus";
import { Inspector } from "./components/Inspector";
import { EmptySymbolView, FolderOnGraphPlaceholder } from "./components/Placeholders";
import { SearchPalette } from "./components/SearchPalette";
import { SettingsPage } from "./components/SettingsPage";
import { Sidebar } from "./components/Sidebar";
import { Toasts } from "./components/Toasts";
import { HarnessPanel } from "./components/harness/HarnessPanel";
import { TopBar } from "./components/TopBar";
import { AgentPlanGraphView } from "./components/views/AgentPlanGraphView";
import type { FlowLaunch } from "./components/views/FlowView";
import { resetReviewSession } from "./lib/reviewSession";

// Non-default views are route-level code splits so first paint does not parse every feature.
const EntriesView = lazy(() =>
  import("./components/views/EntriesView").then((m) => ({ default: m.EntriesView })),
);
const FlowView = lazy(() =>
  import("./components/views/FlowView").then((m) => ({ default: m.FlowView })),
);
const GraphView = lazy(() =>
  import("./components/views/GraphView").then((m) => ({ default: m.GraphView })),
);
const MapView = lazy(() =>
  import("./components/views/MapView").then((m) => ({ default: m.MapView })),
);
const OverviewView = lazy(() =>
  import("./components/views/OverviewView").then((m) => ({ default: m.OverviewView })),
);
const AgentsView = lazy(() =>
  import("./components/views/AgentsView").then((m) => ({ default: m.AgentsView })),
);
const PrReviewView = lazy(() =>
  import("./components/views/PrReviewView").then((m) => ({ default: m.PrReviewView })),
);
const RulesView = lazy(() =>
  import("./components/views/RulesView").then((m) => ({ default: m.RulesView })),
);
const LearnView = lazy(() =>
  import("./components/views/LearnView").then((m) => ({ default: m.LearnView })),
);
const SymbolView = lazy(() =>
  import("./components/views/SymbolView").then((m) => ({ default: m.SymbolView })),
);

const KNOWN_VIEWS: ViewId[] = [
  "graph",
  "symbol",
  "map",
  "flow",
  "entries",
  "review",
  "agents",
  "rules",
  "learn",
];
const INSPECTOR_COLLAPSED_KEY = "wecode.inspectorCollapsed";

function readInspectorCollapsed(): boolean {
  try {
    return window.localStorage.getItem(INSPECTOR_COLLAPSED_KEY) === "1";
  } catch {
    // localStorage can be unavailable — default to an open inspector.
    return false;
  }
}

export default function App() {
  return (
    <AgentEventsProvider>
      <AppRoot />
    </AgentEventsProvider>
  );
}

function AppRoot() {
  const { t } = useI18n();
  const ctrl = useProject();
  const {
    boot,
    bootError,
    retryBoot,
    project,
    stats,
    tree,
    dataLoading,
    dataError,
    reloadData,
    refreshTick,
    showLanding,
    projectEpoch,
    goHome,
    enterWorkspace,
    openFolder,
    indexing,
    progress,
    indexSummary,
    indexError,
    dismissSummary,
    clearIndexError,
    startIndex,
    agents,
    agentsLoading,
    agentsError,
    refreshAgents,
    settings,
    settingsLoaded,
    selectedAgent,
    installedAgents,
    chooseAgent,
    updateSettings,
  } = ctrl;

  const mapKey = project?.indexed ? `${project.root}::${refreshTick}` : null;
  const mapState = useMap(mapKey);

  const { selection, select, close, back, forward, reset, canBack, canForward } = useSelectionHistory();
  const agentWs = useAgentWorkspace();
  const [activeView, setActiveView] = useState<ViewId>("graph");
  const [showStatsOverview, setShowStatsOverview] = useState(false);
  // One-shot handoff from Agents → Review (preselected worktree, keyed by nonce).
  const [reviewWorktree, setReviewWorktree] = useState<{ path: string; nonce: number } | null>(
    null,
  );
  const reviewWorktreeSeqRef = useRef(0);
  // Marker set when leaving Review via a symbol/graph link; shows "Back to Review" while away.
  const [reviewReturn, setReviewReturn] = useState<{ nonce: number } | null>(null);
  const reviewReturnSeqRef = useRef(0);
  // One-shot intent from Entries → "Entry paths"; cleared on normal tab navigation.
  const [flowLaunch, setFlowLaunch] = useState<FlowLaunch | null>(null);
  const flowLaunchSeqRef = useRef(0);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(
    () => typeof window !== "undefined" && window.innerWidth < 1060,
  );
  const [inspectorCollapsed, setInspectorCollapsed] = useState<boolean>(readInspectorCollapsed);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  useEffect(() => {
    try {
      window.localStorage.setItem(INSPECTOR_COLLAPSED_KEY, inspectorCollapsed ? "1" : "0");
    } catch {
      // ignore quota/privacy errors
    }
  }, [inspectorCollapsed]);

  const toastIdRef = useRef(0);
  const toastTimersRef = useRef<Map<number, number>>(new Map());
  const pushToast = useCallback((kind: ToastKind, message: string) => {
    const id = ++toastIdRef.current;
    setToasts((prev) => [...prev.slice(-3), { id, kind, message }]);
    const timer = window.setTimeout(
      () => {
        toastTimersRef.current.delete(id);
        setToasts((prev) => prev.filter((t) => t.id !== id));
      },
      kind === "error" ? 7000 : 4500,
    );
    toastTimersRef.current.set(id, timer);
  }, []);
  const dismissToast = useCallback((id: number) => {
    const timer = toastTimersRef.current.get(id);
    if (timer) {
      window.clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);
  useEffect(
    () => () => {
      toastTimersRef.current.forEach((timer) => window.clearTimeout(timer));
      toastTimersRef.current.clear();
    },
    [],
  );

  const isMac = useMemo(
    () =>
      typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent),
    [],
  );

  const treeRoot = useMemo(
    () => normalizeTree(tree, project?.name ?? "project"),
    [tree, project?.name],
  );

  // Load open GitHub pull requests whenever a project is opened or switched.
  useEffect(() => {
    if (!project?.root) return;
    void refreshOpenPrs();
  }, [project?.root, projectEpoch]);

  // Calm mode starts each project with fewer panels; the user can still reopen Agents & PR manually.
  const calmMode = Boolean(settings.ui?.calmMode);
  useEffect(() => {
    if (!calmMode || !project?.root) return;
    toggleWatchPanel(false);
  }, [calmMode, project?.root, projectEpoch]);

  // Reset navigation state when the open project changes.
  const prevRootRef = useRef<string | null>(null);
  const prevEpochRef = useRef(projectEpoch);
  useEffect(() => {
    const root = project?.root ?? null;
    const rootChanged = root !== prevRootRef.current;
    const epochChanged = projectEpoch !== prevEpochRef.current;
    if (!rootChanged && !epochChanged) return;
    prevRootRef.current = root;
    prevEpochRef.current = projectEpoch;
    reset();
    setActiveView("graph");
    setReviewWorktree(null);
    setReviewReturn(null);
    resetReviewSession();
    setPaletteOpen(false);
  }, [project?.root, projectEpoch, reset]);

  // Apply the configured default view once per project open, after settings and indexing are ready.
  // Without an explicit defaultView, resume the last view visited in this project.
  const projectRoot = project?.root ?? null;
  const projectIndexed = Boolean(project?.indexed);
  const appliedDefaultViewKeyRef = useRef<string | null>(null);
  const restoredViewOnOpenRef = useRef<ViewId | null>(null);
  const skipViewSaveKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!settingsLoaded || !projectRoot || !projectIndexed) return;
    const key = `${projectRoot}::${projectEpoch}`;
    if (appliedDefaultViewKeyRef.current === key) return;
    appliedDefaultViewKeyRef.current = key;
    const candidate = settings.ui?.defaultView;
    const explicitView: ViewId | null =
      candidate && KNOWN_VIEWS.includes(candidate as ViewId) ? (candidate as ViewId) : null;
    const view: ViewId = explicitView ?? loadLastView(projectRoot, KNOWN_VIEWS) ?? "graph";
    restoredViewOnOpenRef.current = view;
    skipViewSaveKeyRef.current = key;
    setActiveView(view);
  }, [settingsLoaded, projectRoot, projectIndexed, projectEpoch, settings.ui?.defaultView]);

  const workspaceVisible = boot === "ready" && !!project && project.indexed && !showLanding;
  const landingVisible = boot === "ready" && !workspaceVisible;

  // Remember which view the user was last on, per project, so an interruption doesn't lose their place.
  useEffect(() => {
    if (!workspaceVisible || !projectRoot) return;
    const key = `${projectRoot}::${projectEpoch}`;
    if (appliedDefaultViewKeyRef.current !== key) return;
    if (skipViewSaveKeyRef.current === key) {
      skipViewSaveKeyRef.current = null;
      if (activeView === restoredViewOnOpenRef.current) return;
    }
    saveLastView(projectRoot, activeView);
  }, [activeView, projectRoot, projectEpoch, workspaceVisible]);

  // Global ⌘K / Ctrl+K for the search palette.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === "k") {
        if (!workspaceVisible || settingsOpen) return;
        ev.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [workspaceVisible, settingsOpen]);

  // Esc exits focus mode (ignored while typing or when a modal / palette is open).
  useEffect(() => {
    if (!focusMode) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || ev.defaultPrevented) return;
      if (settingsOpen || paletteOpen) return;
      const target = ev.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) {
          return;
        }
      }
      setFocusMode(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [focusMode, settingsOpen, paletteOpen]);

  const handleViewChange = useCallback((view: ViewId) => {
    setFlowLaunch(null);
    // A normal top-bar click on Review clears any stale Agents handoff and return marker.
    if (view === "review") {
      setReviewWorktree(null);
      setReviewReturn(null);
    }
    setActiveView(view);
  }, []);

  const openReviewForWorktree = useCallback((worktreePath: string) => {
    reviewWorktreeSeqRef.current += 1;
    setReviewWorktree({ path: worktreePath, nonce: reviewWorktreeSeqRef.current });
    setReviewReturn(null);
    setActiveView("review");
  }, []);

  // Reindexing invalidates any Review return marker.
  useEffect(() => {
    if (indexing) setReviewReturn(null);
  }, [indexing]);

  // Leaving Flow consumes any pending launch intent.
  useEffect(() => {
    if (activeView !== "flow") setFlowLaunch(null);
  }, [activeView]);

  const openSettings = useCallback(() => setSettingsOpen(true), []);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  const toggleFocus = useCallback(() => setFocusMode((f) => !f), []);
  const toggleCalmMode = useCallback(() => {
    void updateSettings({ ui: { calmMode: !settings.ui?.calmMode } });
  }, [updateSettings, settings.ui?.calmMode]);
  const toggleInspector = useCallback(() => setInspectorCollapsed((c) => !c), []);
  const toggleSidebar = useCallback(() => {
    if (focusMode) {
      setFocusMode(false);
      setSidebarCollapsed(false);
      return;
    }
    setSidebarCollapsed((c) => !c);
  }, [focusMode]);

  const selectNode = useCallback(
    (id: string, opts?: { view?: ViewId }) => {
      if (opts?.view) setActiveView(opts.view);
      select({ kind: "node", id });
    },
    [select],
  );
  const selectFolder = useCallback(
    (path: string, opts?: { view?: ViewId }) => {
      if (opts?.view) setActiveView(opts.view);
      select({ kind: "folder", path: normalizeFolderPath(path) });
    },
    [select],
  );
  const selectNodeStay = useCallback(
    (id: string) => {
      select({ kind: "node", id });
    },
    [select],
  );
  const focusInGraph = useCallback(
    (id: string) => {
      selectNode(id, { view: "graph" });
    },
    [selectNode],
  );
  const openSymbol = useCallback(
    (id: string) => {
      selectNode(id, { view: "symbol" });
    },
    [selectNode],
  );
  const openFolderInMap = useCallback(
    (path: string) => {
      selectFolder(path, { view: "map" });
    },
    [selectFolder],
  );
  const traceEntryPaths = useCallback(
    (id: string) => {
      flowLaunchSeqRef.current += 1;
      setFlowLaunch({ mode: "entries", nonce: flowLaunchSeqRef.current });
      selectNode(id, { view: "flow" });
    },
    [selectNode],
  );

  // Leaving Review through a symbol/graph link remembers a one-click way back.
  const openSymbolFromReview = useCallback(
    (id: string) => {
      setReviewWorktree(null);
      reviewReturnSeqRef.current += 1;
      setReviewReturn({ nonce: reviewReturnSeqRef.current });
      openSymbol(id);
    },
    [openSymbol],
  );

  const openInGraphFromReview = useCallback(
    (id: string) => {
      setReviewWorktree(null);
      reviewReturnSeqRef.current += 1;
      setReviewReturn({ nonce: reviewReturnSeqRef.current });
      focusInGraph(id);
    },
    [focusInGraph],
  );

  const backToReview = useCallback(() => {
    setFlowLaunch(null);
    setReviewReturn(null);
    setActiveView("review");
  }, []);

  const openFileNode = useCallback(
    async (filePath: string, fileNodeId: string | null) => {
      let id = fileNodeId ?? getCachedFileNodeId(filePath) ?? null;
      if (!id) {
        try {
          id = await resolveFileNodeId(filePath);
        } catch (e) {
          pushToast("error", t("Couldn’t locate the file node: {error}", { error: errMsg(e) }));
          return;
        }
      }
      if (!id) {
        pushToast(
          "info",
          t("No file node found for {path}. Reindex the project and try again.", {
            path: filePath,
          }),
        );
        return;
      }
      selectNode(id, { view: "symbol" });
    },
    [selectNode, pushToast],
  );

  const focusFileInGraph = useCallback(
    async (filePath: string) => {
      let id = getCachedFileNodeId(filePath) ?? null;
      if (!id) {
        try {
          id = await resolveFileNodeId(filePath);
        } catch (e) {
          pushToast("error", `Couldn’t locate file node for graph: ${errMsg(e)}`);
          return;
        }
      }
      if (!id) {
        pushToast("info", `No file node found for ${filePath}.`);
        return;
      }
      selectNode(id, { view: "graph" });
    },
    [selectNode, pushToast],
  );

  const citationSeqRef = useRef(0);
  const navigateCitation = useCallback(
    async (c: Citation) => {
      const seq = ++citationSeqRef.current;
      const keepView = activeView === "graph" || activeView === "symbol";
      const viewOpt = keepView ? undefined : { view: "symbol" as ViewId };
      try {
        if (c.nodeId) {
          try {
            const detail = await fetchNodeDetail(c.nodeId);
            if (seq !== citationSeqRef.current) return;
            selectNode(detail.node.id, viewOpt);
            return;
          } catch {
            // node id was stale — fall through to the file citation
          }
        }
        if (c.file) {
          const id = await resolveFileNodeId(c.file);
          if (seq !== citationSeqRef.current) return;
          if (id) {
            selectNode(id, viewOpt);
            return;
          }
        }
        if (seq === citationSeqRef.current) {
          pushToast("info", t("That citation couldn’t be located in the current graph."));
        }
      } catch (e) {
        if (seq === citationSeqRef.current) {
          pushToast("error", t("Couldn’t open citation: {error}", { error: errMsg(e) }));
        }
      }
    },
    [activeView, selectNode, pushToast],
  );

  const handleOpenAnother = useCallback(async () => {
    const res = await openFolder();
    if (!res.ok && !res.canceled) {
      pushToast(
        "error",
        t("Couldn’t open folder: {error}", { error: res.error ?? t("unknown error") }),
      );
    }
  }, [openFolder, pushToast]);

  const handleChooseAgent = useCallback(
    async (id: AgentId) => {
      const err = await chooseAgent(id);
      if (err) pushToast("error", t("Couldn’t save agent preference: {error}", { error: err }));
    },
    [chooseAgent, pushToast],
  );

  const handleSidebarFolder = useCallback(
    (path: string) => {
      const folderPath = normalizeFolderPath(path);
      setActiveView((prev) =>
        prev === "symbol" || (prev === "graph" && selection?.kind !== "node") ? "map" : prev,
      );
      select({ kind: "folder", path: folderPath });
    },
    [selection, select],
  );
  const handleSidebarFile = useCallback(
    (filePath: string) => {
      void openFileNode(filePath, null);
    },
    [openFileNode],
  );
  const handleSidebarNode = useCallback(
    (node: NodeRef) => {
      selectNode(node.id, { view: "symbol" });
    },
    [selectNode],
  );
  const handlePalettePick = useCallback(
    (node: NodeRef) => {
      setPaletteOpen(false);
      selectNode(node.id, { view: "symbol" });
    },
    [selectNode],
  );
  const handlePaletteModule = useCallback(
    (path: string) => {
      setPaletteOpen(false);
      selectFolder(path, { view: "map" });
    },
    [selectFolder],
  );
  const handleMapSelectFolder = useCallback(
    (path: string) => {
      selectFolder(path);
    },
    [selectFolder],
  );
  const showAgentPlanGraph = useCallback(() => {
    setShowStatsOverview(false);
    setActiveView("graph");
    close();
  }, [close]);

  const openPalette = useCallback(() => setPaletteOpen(true), []);

  let mainContent: ReactNode = null;
  let workspace: ReactNode = null;

  if (project) {
    if (activeView === "graph") {
      if (selection?.kind === "node") {
        mainContent = (
          <GraphView
            key={`graph:${refreshTick}`}
            focusId={selection.id}
            onRefocus={selectNodeStay}
            onOpenSymbol={openSymbol}
            onBackToPlanGraph={showAgentPlanGraph}
          />
        );
      } else if (selection?.kind === "folder") {
        mainContent = (
          <FolderOnGraphPlaceholder
            path={selection.path}
            projectName={project.name}
            onOpenMap={() => setActiveView("map")}
            onShowOverview={close}
          />
        );
      } else if (!showStatsOverview) {
        mainContent = (
          <AgentPlanGraphView
            key={`plan-graph:${refreshTick}`}
            map={mapState.map}
            mapLoading={mapState.loading}
            onFocusNodeNeighborhood={(nodeId) => selectNode(nodeId, { view: "graph" })}
            onOpenSymbolCode={openSymbol}
            onShowProjectOverview={() => setShowStatsOverview(true)}
          />
        );
      } else {
        mainContent = (
          <OverviewView
            project={project}
            stats={stats}
            map={mapState.map}
            mapLoading={mapState.loading}
            mapError={mapState.error}
            onReloadMap={mapState.reload}
            onOpenPalette={openPalette}
            onOpenView={setActiveView}
            onOpenNode={openSymbol}
            onSelectFolder={(path) => selectFolder(path, { view: "map" })}
            onReindex={() => void startIndex()}
            indexing={indexing}
            isMac={isMac}
            anyAgent={installedAgents.length > 0}
            refreshTick={refreshTick}
            onShowAgentPlanGraph={() => setShowStatsOverview(false)}
          />
        );
      }
    } else if (activeView === "symbol") {
      mainContent =
        selection?.kind === "node" ? (
          <SymbolView
            key={`${selection.id}:${refreshTick}`}
            nodeId={selection.id}
            onSelectNode={selectNodeStay}
          />
        ) : (
          <EmptySymbolView
            hasFolder={selection?.kind === "folder"}
            onOpenPalette={openPalette}
            onOpenMap={() => setActiveView("map")}
            isMac={isMac}
          />
        );
    } else if (activeView === "map") {
      mainContent = (
        <MapView
          map={mapState.map}
          loading={mapState.loading}
          error={mapState.error}
          depth={mapState.depth}
          onDepthChange={mapState.setDepth}
          onRetry={mapState.reload}
          selection={selection}
          onSelectFolder={handleMapSelectFolder}
          projectName={project.name}
        />
      );
    } else if (activeView === "flow") {
      mainContent = (
        <FlowView
          selection={selection}
          onSelectNode={selectNodeStay}
          refreshTick={refreshTick}
          launch={flowLaunch}
          sessionKey={project.root}
        />
      );
    } else if (activeView === "entries") {
      mainContent = (
        <EntriesView
          refreshTick={refreshTick}
          selection={selection}
          onOpenNode={openSymbol}
          onTraceNode={traceEntryPaths}
          onReindex={() => void startIndex()}
          indexing={indexing}
        />
      );
    } else if (activeView === "review") {
      mainContent = (
        <PrReviewView
          refreshTick={refreshTick}
          agents={agents}
          agentsLoading={agentsLoading}
          agentsError={agentsError}
          selectedAgent={selectedAgent}
          onOpenSymbol={openSymbolFromReview}
          onOpenInGraph={openInGraphFromReview}
          onOpenRules={() => setActiveView("rules")}
          initialWorktreePath={reviewWorktree?.path ?? null}
          initialWorktreeNonce={reviewWorktree?.nonce ?? 0}
        />
      );
    } else if (activeView === "agents") {
      mainContent = (
        <AgentsView
          refreshTick={refreshTick}
          projectRoot={project.root}
          agents={agents}
          agentsLoading={agentsLoading}
          agentsError={agentsError}
          selectedAgent={selectedAgent}
          onChooseAgent={(id) => void handleChooseAgent(id)}
          onOpenReview={openReviewForWorktree}
          onUpdateSettings={updateSettings}
        />
      );
    } else if (activeView === "rules") {
      mainContent = <RulesView />;
    } else {
      mainContent = (
        <LearnView
          projectName={project.name}
          projectRoot={project.root}
          refreshTick={refreshTick}
          anyAgent={installedAgents.length > 0}
          onOpenView={handleViewChange}
          onOpenNode={openSymbol}
        />
      );
    }

    workspace = (
      <div
        className={`workspace${sidebarCollapsed ? " is-sidebar-collapsed" : ""}${
          focusMode ? " is-focus-mode" : ""
        }`}
      >
        <TopBar
          projectName={project.name}
          projectRoot={project.root}
          view={activeView}
          onViewChange={handleViewChange}
          onOpenPalette={openPalette}
          agents={agents}
          agentsLoading={agentsLoading}
          selectedAgent={selectedAgent}
          onOpenSettings={openSettings}
          focusMode={focusMode}
          onToggleFocus={toggleFocus}
          calmMode={calmMode}
          onToggleCalm={toggleCalmMode}
          indexing={indexing}
          onReindex={() => void startIndex()}
          onOpenAnother={() => void handleOpenAnother()}
          onGoHome={goHome}
          sidebarCollapsed={sidebarCollapsed || focusMode}
          onToggleSidebar={toggleSidebar}
          inspectorCollapsed={inspectorCollapsed}
          onToggleInspector={toggleInspector}
          hasSelection={Boolean(selection)}
        />

        <div className="workspace-banners">
          {indexing ? <IndexProgressStrip progress={progress} /> : null}
          {!indexing && indexError ? (
            <div className="banner banner--error banner--strip" role="alert">
              <AlertCircle size={14} />
              <span className="banner-grow">
                {t("Indexing failed: {error}", { error: indexError })}
              </span>
              <button type="button" className="link-btn" onClick={clearIndexError}>
                {t("Dismiss")}
              </button>
            </div>
          ) : null}
          {!indexing && indexSummary ? (
            <IndexSummaryBanner summary={indexSummary} onDismiss={dismissSummary} />
          ) : null}
          {dataError ? (
            <div className="banner banner--warn banner--strip" role="status">
              <AlertTriangle size={14} />
              <span className="banner-grow">
                {t("Couldn’t refresh graph data: {error}", { error: dataError })}
              </span>
              <button type="button" className="link-btn" onClick={reloadData}>
                {t("Retry")}
              </button>
            </div>
          ) : null}
        </div>

        <div className={`workspace-body${focusMode ? " is-focus-mode" : ""}`}>
          {!focusMode && !sidebarCollapsed ? (
            <Sidebar
              key={project.root}
              root={treeRoot}
              stats={stats}
              selection={selection}
              loading={dataLoading}
              onSelectFolder={handleSidebarFolder}
              onOpenFile={handleSidebarFile}
              onSelectNode={handleSidebarNode}
              onCollapse={() => setSidebarCollapsed(true)}
            />
          ) : null}

          <main className="main-area">
            {activeView !== "review" && reviewReturn ? (
              <div className="review-return-bar">
                <button
                  type="button"
                  className="review-return-pill"
                  onClick={backToReview}
                  aria-label={t("Back to Review")}
                  title={t("Return to Review with your worktree and focused change")}
                >
                  <ArrowLeft size={14} aria-hidden="true" />
                  <span>{t("Back to Review")}</span>
                </button>
              </div>
            ) : null}
            <div className="main-area-content">
              <Suspense
                fallback={
                  <div className="view-state">
                    <LoaderCircle size={18} className="spin view-state-icon" aria-hidden="true" />
                  </div>
                }
              >
                {mainContent}
              </Suspense>
            </div>
          </main>

          {!focusMode && agentWs.panelOpen ? (
            <AgentWatchPanel
              hasSelection={Boolean(selection)}
              onSwitchToInspector={() => toggleWatchPanel(false)}
              onShowPlanGraph={showAgentPlanGraph}
              onOpenFile={(filePath) => {
                void openFileNode(filePath, null);
              }}
              onFocusFileInGraph={(filePath) => {
                void focusFileInGraph(filePath);
              }}
              onSelectFolder={(folderPath) => {
                selectFolder(folderPath, { view: "map" });
              }}
            />
          ) : null}

          {!focusMode && selection && !inspectorCollapsed && !agentWs.panelOpen ? (
            <Inspector
              key={`inspector:${refreshTick}`}
              selection={selection}
              onCollapse={() => setInspectorCollapsed(true)}
              agents={agents}
              agentsLoading={agentsLoading}
              agentsError={agentsError}
              selectedAgent={selectedAgent}
              onChooseAgent={(id) => void handleChooseAgent(id)}
              onRefreshAgents={() => void refreshAgents()}
              canBack={canBack}
              canForward={canForward}
              onBack={back}
              onForward={forward}
              onClose={close}
              onFocusInGraph={focusInGraph}
              onOpenSymbol={openSymbol}
              onOpenFileNode={(filePath, fileNodeId) => void openFileNode(filePath, fileNodeId)}
              onOpenFolderInMap={openFolderInMap}
              onNavigateCitation={(c) => void navigateCitation(c)}
              root={treeRoot}
              map={mapState.map}
              projectName={project.name}
            />
          ) : null}

          {!focusMode && selection && inspectorCollapsed && !agentWs.panelOpen ? (
            <button
              type="button"
              className="inspector-rail"
              onClick={() => setInspectorCollapsed(false)}
              title={t("Show inspector")}
              aria-label={t("Show inspector")}
            >
              <PanelRightOpen size={15} aria-hidden="true" />
              <span className="inspector-rail-label" aria-hidden="true">
                {t("Inspector")}
              </span>
            </button>
          ) : null}
        </div>
        {focusMode ? (
          <button
            type="button"
            className="focus-exit-hint"
            onClick={() => setFocusMode(false)}
            title={t("Exit focus mode")}
          >
            {t("Focus mode · Esc to exit")}
          </button>
        ) : null}
        <HarnessPanel />
      </div>
    );
  }

  return (
    <div className="app">
      {boot === "loading" ? <BootSplash /> : null}
      {boot === "error" ? (
        <BootErrorScreen message={bootError ?? t("Unknown error")} onRetry={retryBoot} />
      ) : null}
      {landingVisible ? (
        <Landing
          project={project}
          stats={stats}
          indexing={indexing}
          progress={progress}
          indexError={indexError}
          indexSummary={indexSummary}
          onOpenFolder={openFolder}
          onStartIndex={() => void startIndex()}
          onEnterWorkspace={enterWorkspace}
          onDismissSummary={dismissSummary}
          onClearIndexError={clearIndexError}
        />
      ) : null}
      {workspaceVisible ? workspace : null}
      {paletteOpen && workspaceVisible ? (
        <SearchPalette
          onClose={() => setPaletteOpen(false)}
          onPick={handlePalettePick}
          onPickModule={handlePaletteModule}
          map={mapState.map}
        />
      ) : null}
      {settingsOpen ? (
        <SettingsPage
          open={settingsOpen}
          onClose={closeSettings}
          agents={agents}
          agentsLoading={agentsLoading}
          agentsError={agentsError}
          onRefreshAgents={() => void refreshAgents()}
          selectedAgent={selectedAgent}
          onChooseAgent={(id) => void handleChooseAgent(id)}
          settings={settings}
          onUpdateSettings={updateSettings}
        />
      ) : null}
      <Toasts toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
