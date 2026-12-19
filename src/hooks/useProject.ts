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
  openProject,
  pickProjectFolder,
  setSettings,
} from "../lib/ipc";
import { clearCaches } from "../lib/caches";
import { errMsg } from "../lib/format";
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
  selectedAgent: AgentId | null;
  installedAgents: AgentInfo[];
  chooseAgent: (id: AgentId) => Promise<string | null>;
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
  const [preferredAgent, setPreferredAgent] = useState<AgentId | null>(null);

  const bootSeq = useRef(0);
  const dataSeq = useRef(0);
  const agentsSeq = useRef(0);
  const projectRef = useRef<ProjectInfo | null>(null);
  const indexingRef = useRef(false);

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
      if (s && typeof s === "object") {
        setSettingsState(s);
        setPreferredAgent(s.defaultAgent ?? null);
      }
    } catch {
      // Settings are optional; keep defaults.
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
      if (!proj) return { ok: false, error: "The backend returned no project information." };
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
        message: "Index complete",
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

  const chooseAgent = useCallback(async (id: AgentId): Promise<string | null> => {
    setPreferredAgent(id);
    try {
      const saved = await setSettings({ defaultAgent: id });
      setSettingsState((prev) => ({ ...prev, ...(saved ?? {}), defaultAgent: id }));
      return null;
    } catch (e) {
      return errMsg(e);
    }
  }, []);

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
    selectedAgent,
    installedAgents,
    chooseAgent,
  };
}
