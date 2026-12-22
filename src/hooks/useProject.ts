// Project lifecycle: boot, open folder, indexing (with progress), stats/tree, agents & settings.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  detectAgents,
  getFileTree,
  getProject,
  getSettings,
  getStats,
  indexProject,
  onIndexProgress,
  onIndexSynced,
  openProject,
  pickProjectFolder,
  setSettings,
} from "../lib/ipc";
import {
  getSettingsSnapshot,
  mergeSettings,
  setSettingsSnapshot,
} from "../lib/appSettings";
import { clearCaches } from "../lib/caches";
import { errMsg } from "../lib/format";
import { t } from "../i18n";
import type {
  AgentId,
  AgentInfo,
  FileTreeNode,
  GraphStats,
  IndexProgress,
  IndexSummary,
  ProjectInfo,
  Settings,
} from "../types/wire";

export type BootStatus = "loading" | "ready" | "error";

export interface OpenFolderResult {
  ok: boolean;
  canceled?: boolean;
  error?: string;
}

export interface ProjectController {
  boot: BootStatus;
  bootError: string | null;
  retryBoot: () => void;

  project: ProjectInfo | null;
  stats: GraphStats | null;
  tree: FileTreeNode[];
  dataLoading: boolean;
  dataError: string | null;
  reloadData: () => void;
  refreshTick: number;

  showLanding: boolean;
  /** Increments each time a new project folder is opened (used to reset navigation state). */
  projectEpoch: number;
  goHome: () => void;
  enterWorkspace: () => void;
  openFolder: () => Promise<OpenFolderResult>;

  indexing: boolean;
  progress: IndexProgress | null;
  indexSummary: IndexSummary | null;
  indexError: string | null;
  dismissSummary: () => void;
  clearIndexError: () => void;
  startIndex: () => Promise<void>;

  agents: AgentInfo[];
  agentsLoading: boolean;
  agentsError: string | null;
  refreshAgents: () => Promise<void>;
  settings: Settings;
  /** True once the initial settings load has finished (even if it failed). */
  settingsLoaded: boolean;
  selectedAgent: AgentId | null;
  installedAgents: AgentInfo[];
  chooseAgent: (id: AgentId) => Promise<string | null>;
  /** Merge a partial settings update into the full settings object and persist it. */
  updateSettings: (patch: Partial<Settings>) => Promise<string | null>;
}

export function useProject(): ProjectController {
  const [boot, setBoot] = useState<BootStatus>("loading");
  const [bootError, setBootError] = useState<string | null>(null);

  const [project, setProject] = useState<ProjectInfo | null>(null);
  const [stats, setStats] = useState<GraphStats | null>(null);
  const [tree, setTree] = useState<FileTreeNode[]>([]);
  const [dataLoading, setDataLoading] = useState(false);
  const [dataError, setDataError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const [showLanding, setShowLanding] = useState(false);
  const [projectEpoch, setProjectEpoch] = useState(0);

  const [indexing, setIndexing] = useState(false);
  const [progress, setProgress] = useState<IndexProgress | null>(null);
  const [indexSummary, setIndexSummary] = useState<IndexSummary | null>(null);
  const [indexError, setIndexError] = useState<string | null>(null);

  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [settings, setSettingsState] = useState<Settings>({});
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [preferredAgent, setPreferredAgent] = useState<AgentId | null>(null);

  const bootSeq = useRef(0);
  const dataSeq = useRef(0);
  const agentsSeq = useRef(0);
  const projectRef = useRef<ProjectInfo | null>(null);
  const indexingRef = useRef(false);
  const settingsSaveChain = useRef<Promise<unknown>>(Promise.resolve());

  const applyProject = useCallback((proj: ProjectInfo | null) => {
    projectRef.current = proj;
    setProject(proj);
  }, []);

  const loadData = useCallback(async () => {
    const seq = ++dataSeq.current;
    setDataLoading(true);
    try {
      const [s, t] = await Promise.all([getStats(), getFileTree()]);
      if (dataSeq.current !== seq) return;
      setStats(s ?? null);
      setTree(Array.isArray(t) ? t : []);
      setDataError(null);
    } catch (e) {
      if (dataSeq.current !== seq) return;
      setDataError(errMsg(e));
    } finally {
      if (dataSeq.current === seq) setDataLoading(false);
    }
  }, []);

  const loadAgents = useCallback(async () => {
    const seq = ++agentsSeq.current;
    setAgentsLoading(true);
    setAgentsError(null);
    try {
      const list = await detectAgents();
      if (agentsSeq.current !== seq) return;
      setAgents(Array.isArray(list) ? list : []);
    } catch (e) {
      if (agentsSeq.current !== seq) return;
      setAgentsError(errMsg(e));
    } finally {
      if (agentsSeq.current === seq) setAgentsLoading(false);
    }
  }, []);

  const loadSettings = useCallback(async () => {
    try {
      const s = await getSettings();
      const loaded: Settings = s && typeof s === "object" ? s : {};
      setSettingsSnapshot(loaded);
      setSettingsState(loaded);
      setPreferredAgent(loaded.defaultAgent ?? null);
    } catch {
      // Settings are optional; fall back to defaults without corrupting the store.
      setSettingsSnapshot({});
      setSettingsState({});
      setPreferredAgent(null);
    } finally {
      setSettingsLoaded(true);
    }
  }, []);

  const bootOnce = useCallback(async () => {
    const seq = ++bootSeq.current;
    setBoot("loading");
    setBootError(null);
    try {
      const proj = await getProject();
      if (bootSeq.current !== seq) return;
      applyProject(proj ?? null);
      setBoot("ready");
      if (proj?.indexed) void loadData();
      void loadAgents();
      void loadSettings();
    } catch (e) {
      if (bootSeq.current !== seq) return;
      setBootError(errMsg(e));
      setBoot("error");
    }
  }, [applyProject, loadData, loadAgents, loadSettings]);

  useEffect(() => {
    void bootOnce();
  }, [bootOnce]);

  // Subscribe to index progress for the whole app lifetime.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onIndexProgress((p) => {
      if (!disposed && p) setProgress(p);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {
        // Event bridge unavailable (e.g. plain browser preview) — indexing still works via promise.
      });
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, []);

  // Background workspace watcher finished a debounced incremental sync:
  // refresh caches + graph data without interrupting the user.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onIndexSynced((event) => {
      if (disposed || !event?.summary) return;
      if ((projectRef.current?.root ?? null) !== event.root) return;
      clearCaches();
      setProject((current) => (current ? { ...current, indexed: true } : current));
      setRefreshTick((v) => v + 1);
      void loadData();
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {
        // Browser preview / unavailable event bridge: watcher events are optional.
      });
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [loadData]);

  const openFolder = useCallback(async (): Promise<OpenFolderResult> => {
    let path: string | null = null;
    try {
      path = await pickProjectFolder();
    } catch (e) {
      return { ok: false, error: errMsg(e) };
    }
    if (!path) return { ok: false, canceled: true };
    try {
      const proj = await openProject(path);
      if (!proj) return { ok: false, error: t("The backend returned no project information.") };
      clearCaches();
      dataSeq.current += 1;
      setDataLoading(false);
      setDataError(null);
      setStats(null);
      setTree([]);
      setIndexSummary(null);
      setIndexError(null);
      setProgress(null);
      setShowLanding(false);
      applyProject(proj);
      setProjectEpoch((e) => e + 1);
      if (proj.indexed) void loadData();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: errMsg(e) };
    }
  }, [applyProject, loadData]);

  const startIndex = useCallback(async () => {
    if (indexingRef.current) return;
    const wasIndexed = projectRef.current?.indexed ?? false;
    const startedRoot = projectRef.current?.root ?? null;
    indexingRef.current = true;
    setIndexing(true);
    setIndexError(null);
    setProgress(null);
    setIndexSummary(null);
    try {
      const summary = await indexProject();
      // If the user switched to another folder while indexing, don't clobber the new project's state.
      if ((projectRef.current?.root ?? null) !== startedRoot) return;
      clearCaches();
      setIndexSummary(summary);
      const current = projectRef.current;
      applyProject(current ? { ...current, indexed: true } : null);
      if (!wasIndexed) setShowLanding(false);
      setRefreshTick((v) => v + 1);
      await loadData();
      setProgress((prev) => ({
        phase: "done",
        current: prev?.total ?? 0,
        total: prev?.total ?? 0,
        currentFile: null,
        message: t("Index complete"),
      }));
    } catch (e) {
      setIndexError(errMsg(e));
    } finally {
      indexingRef.current = false;
      setIndexing(false);
    }
  }, [applyProject, loadData]);

  const installedAgents = useMemo(() => agents.filter((a) => a.installed), [agents]);
  const selectedAgent = useMemo<AgentId | null>(() => {
    if (preferredAgent && installedAgents.some((a) => a.id === preferredAgent)) return preferredAgent;
    return installedAgents[0]?.id ?? null;
  }, [preferredAgent, installedAgents]);

  const updateSettings = useCallback(async (patch: Partial<Settings>): Promise<string | null> => {
    const prev = getSettingsSnapshot();
    const next = mergeSettings(prev, patch);
    // Optimistic update so controls (and request builders) see the new value immediately.
    setSettingsSnapshot(next);
    setSettingsState(next);
    if (Object.prototype.hasOwnProperty.call(patch, "defaultAgent")) {
      setPreferredAgent(next.defaultAgent ?? null);
    }

    // Serialize writes so a full-settings save can never land out of order and drop a change.
    const request = settingsSaveChain.current.then(() => setSettings(next));
    settingsSaveChain.current = request.catch(() => undefined);
    try {
      const saved = await request;
      const applied: Settings = saved && typeof saved === "object" ? saved : next;
      // Only apply the response if no newer optimistic update is on top of this one.
      if (getSettingsSnapshot() === next) {
        setSettingsSnapshot(applied);
        setSettingsState(applied);
        setPreferredAgent(applied.defaultAgent ?? null);
      }
      return null;
    } catch (e) {
      // Revert only if the snapshot still reflects this failed write; keep newer edits intact.
      if (getSettingsSnapshot() === next) {
        setSettingsSnapshot(prev);
        setSettingsState(prev);
        setPreferredAgent(prev.defaultAgent ?? null);
      }
      return errMsg(e);
    }
  }, []);

  const chooseAgent = useCallback(
    (id: AgentId): Promise<string | null> => updateSettings({ defaultAgent: id }),
    [updateSettings],
  );

  const retryBoot = useCallback(() => {
    void bootOnce();
  }, [bootOnce]);

  const reloadData = useCallback(() => {
    if (projectRef.current?.indexed) void loadData();
  }, [loadData]);

  const goHome = useCallback(() => setShowLanding(true), []);
  const enterWorkspace = useCallback(() => setShowLanding(false), []);
  const dismissSummary = useCallback(() => setIndexSummary(null), []);
  const clearIndexError = useCallback(() => setIndexError(null), []);

  return {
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
    refreshAgents: loadAgents,
    settings,
    settingsLoaded,
    selectedAgent,
    installedAgents,
    chooseAgent,
    updateSettings,
  };
}
