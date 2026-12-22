import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertCircle, AlertTriangle } from "lucide-react";
import { AgentEventsProvider } from "./hooks/useAgentEvents";
import { useProject } from "./hooks/useProject";
import { useMap } from "./hooks/useMap";
import { useSelectionHistory } from "./hooks/useSelectionHistory";
import { getCachedFileNodeId } from "./lib/caches";
import { errMsg } from "./lib/format";
import { fetchNodeDetail, resolveFileNodeId } from "./lib/nodes";
import { normalizeFolderPath, normalizeTree } from "./lib/tree";
import { loadLivePrReview, toggleWatchPanel, useAgentWorkspace } from "./lib/agentWorkspace";
import type { AgentId, Citation, NodeRef } from "./types/wire";
import type { ToastItem, ToastKind, ViewId } from "./types/ui";
import { AgentWatchPanel } from "./components/AgentWatchPanel";
import { BootErrorScreen, BootSplash, Landing } from "./components/Landing";
import { IndexProgressStrip, IndexSummaryBanner } from "./components/IndexStatus";
import { Inspector } from "./components/Inspector";
import { EmptySymbolView, FolderOnGraphPlaceholder } from "./components/Placeholders";
import { SearchPalette } from "./components/SearchPalette";
import { Sidebar } from "./components/Sidebar";
import { Toasts } from "./components/Toasts";
import { TopBar } from "./components/TopBar";
import { AgentPlanGraphView } from "./components/views/AgentPlanGraphView";
import { EntriesView } from "./components/views/EntriesView";
import { FlowView } from "./components/views/FlowView";
import { GraphView } from "./components/views/GraphView";
import { MapView } from "./components/views/MapView";
import { OverviewView } from "./components/views/OverviewView";
import { SymbolView } from "./components/views/SymbolView";

export default function App() {
  return (
    <AgentEventsProvider>
      <AppRoot />
    </AgentEventsProvider>
  );
}

function AppRoot() {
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
    selectedAgent,
    installedAgents,
    chooseAgent,
  } = ctrl;

  const mapKey = project?.indexed ? `${project.root}::${refreshTick}` : null;
  const mapState = useMap(mapKey);

  const { selection, select, close, back, forward, reset, canBack, canForward } = useSelectionHistory();
  const agentWs = useAgentWorkspace();
  const [activeView, setActiveView] = useState<ViewId>("graph");
  const [showStatsOverview, setShowStatsOverview] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(
    () => typeof window !== "undefined" && window.innerWidth < 1060,
  );
  const [toasts, setToasts] = useState<ToastItem[]>([]);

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
    setPaletteOpen(false);
  }, [project?.root, projectEpoch, reset]);

  const workspaceVisible = boot === "ready" && !!project && project.indexed && !showLanding;
  const landingVisible = boot === "ready" && !workspaceVisible;

  // On real desktop repos (not ?mock=1), automatically load the current branch's PR / git diff into PR Review.
  const autoPrLoadedRootRef = useRef<string | null>(null);
  useEffect(() => {
    if (!workspaceVisible || !project) return;
    if (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("mock")) {
      return;
    }
    if (autoPrLoadedRootRef.current === project.root) return;
    autoPrLoadedRootRef.current = project.root;
    void loadLivePrReview(null).catch(() => {
      // Quietly keep default state if the folder has no git diff or PR.
    });
  }, [workspaceVisible, project]);

  // Global ⌘K / Ctrl+K for the search palette.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === "k") {
        if (!workspaceVisible) return;
        ev.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [workspaceVisible]);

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
      selectNode(id, { view: "flow" });
    },
    [selectNode],
  );

  const openFileNode = useCallback(
    async (filePath: string, fileNodeId: string | null) => {
      let id = fileNodeId ?? getCachedFileNodeId(filePath) ?? null;
      if (!id) {
        try {
          id = await resolveFileNodeId(filePath);
        } catch (e) {
          pushToast("error", `Couldn’t locate the file node: ${errMsg(e)}`);
          return;
        }
      }
      if (!id) {
        pushToast("info", `No file node found for ${filePath}. Reindex the project and try again.`);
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
          pushToast("info", "That citation couldn’t be located in the current graph.");
        }
      } catch (e) {
        if (seq === citationSeqRef.current) {
          pushToast("error", `Couldn’t open citation: ${errMsg(e)}`);
        }
      }
    },
    [activeView, selectNode, pushToast],
  );

  const handleOpenAnother = useCallback(async () => {
    const res = await openFolder();
    if (!res.ok && !res.canceled) {
      pushToast("error", `Couldn’t open folder: ${res.error ?? "unknown error"}`);
    }
  }, [openFolder, pushToast]);

  const handleChooseAgent = useCallback(
    async (id: AgentId) => {
      const err = await chooseAgent(id);
      if (err) pushToast("error", `Couldn’t save agent preference: ${err}`);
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
        />
      );
    } else {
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
    }

    workspace = (
      <div className={`workspace${sidebarCollapsed ? " is-sidebar-collapsed" : ""}`}>
        <TopBar
          projectName={project.name}
          projectRoot={project.root}
          stats={stats}
          view={activeView}
          onViewChange={setActiveView}
          onOpenPalette={openPalette}
          agents={agents}
          agentsLoading={agentsLoading}
          agentsError={agentsError}
          selectedAgent={selectedAgent}
          onChooseAgent={(id) => void handleChooseAgent(id)}
          onRefreshAgents={() => void refreshAgents()}
          indexing={indexing}
          onReindex={() => void startIndex()}
          onOpenAnother={() => void handleOpenAnother()}
          onGoHome={goHome}
          sidebarCollapsed={sidebarCollapsed}
          onToggleSidebar={() => setSidebarCollapsed((c) => !c)}
        />

        <div className="workspace-banners">
          {indexing ? <IndexProgressStrip progress={progress} /> : null}
          {!indexing && indexError ? (
            <div className="banner banner--error banner--strip" role="alert">
              <AlertCircle size={14} />
              <span className="banner-grow">Indexing failed: {indexError}</span>
              <button type="button" className="link-btn" onClick={clearIndexError}>
                Dismiss
              </button>
            </div>
          ) : null}
          {!indexing && indexSummary ? (
            <IndexSummaryBanner summary={indexSummary} onDismiss={dismissSummary} />
          ) : null}
          {dataError ? (
            <div className="banner banner--warn banner--strip" role="status">
              <AlertTriangle size={14} />
              <span className="banner-grow">Couldn’t refresh graph data: {dataError}</span>
              <button type="button" className="link-btn" onClick={reloadData}>
                Retry
              </button>
            </div>
          ) : null}
        </div>

        <div className="workspace-body">
          {!sidebarCollapsed ? (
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

          <main className="main-area">{mainContent}</main>

          {agentWs.panelOpen ? (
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

          {selection && !agentWs.panelOpen ? (
            <Inspector
              key={`inspector:${refreshTick}`}
              selection={selection}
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
        </div>
      </div>
    );
  }

  return (
    <div className="app">
      {boot === "loading" ? <BootSplash /> : null}
      {boot === "error" ? (
        <BootErrorScreen message={bootError ?? "Unknown error"} onRetry={retryBoot} />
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
      <Toasts toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
