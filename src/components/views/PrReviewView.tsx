import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FileCode,
  GitCompareArrows,
  GitPullRequest,
  LoaderCircle,
  Maximize2,
  MoreHorizontal,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Square,
  StickyNote,
  X,
} from "lucide-react";
import { getModelForAgent, getUiLanguage, useAppSettings } from "../../lib/appSettings";
import { t, tCount, useI18n } from "../../i18n";
import { errMsg, formatRelativeTime } from "../../lib/format";
import {
  getReviewCommits,
  getReviewOverview,
  listReviewBranches,
  listWorktrees,
  runReviewChecks,
} from "../../lib/ipc";
import { startRun, useAgentsList } from "../../lib/agentsStore";
import { useActiveSwarmMission } from "../../lib/swarmStore";
import {
  applyValidationToRisk,
  buildFixOrderPrompt,
  buildTriageGroups,
  groupSymbolsByFlow,
  rankSymbolsByRisk,
  reviewShortcutAction,
} from "../../lib/reviewTriage";
import {
  countChangeKinds,
  countReviewNotes,
  fileReviewId,
  loadReviewedPaths,
  loadReviewNotes,
  nextUnreviewedSymbol,
  normReviewPath,
  normalizeReviewNote,
  otherChangedFiles,
  pickDefaultFocusSymbol,
  prefersReducedMotion,
  pruneReviewNotes,
  reviewNoteEntries,
  reviewNotesEqual,
  reviewNotesStorageKey,
  prReviewOutcomeSummary,
  reviewStorageKey,
  saveReviewedPaths,
  saveReviewNotes,
  shortHash,
  statusLetter,
  statusWord,
  symbolReviewId,
  type ReviewNotesMap,
} from "../../lib/prReview";
import {
  findOpenPrForBranch,
  refreshOpenPrs,
  refreshOpenPrsIfStale,
  useOpenPrs,
} from "../../lib/pullRequests";
import { normalizeGitHubBaseName, resolvePrBaseRef } from "../../lib/githubPr";
import { layoutAllChanges, layoutFocusGraph } from "../../lib/reviewLayout";
import {
  cacheReviewOverview,
  cancelReviewBatch,
  dismissReviewBatch,
  getCachedReviewOverview,
  getReviewScroll,
  getReviewSessionSnapshot,
  invalidateReviewOverviewCache,
  recordReviewAnnotation,
  rememberReviewBaseBranch,
  rememberReviewFocus,
  rememberReviewGraphCollapsed,
  rememberReviewGraphMode,
  rememberReviewScroll,
  rememberReviewWorktree,
  resetReviewBaseState,
  runReviewBatch,
  useReviewSession,
  type ReviewBatchState as BatchState,
} from "../../lib/reviewSession";
import type {
  AgentId,
  AgentInfo,
  AnnotationRecord,
  PrReviewOutcome,
  ReviewCommit,
  ReviewOverviewPayload,
  ReviewValidation,
  Settings,
  SymbolChange,
  WorktreeInfo,
} from "../../types/wire";
import { FlowViewport, MIN_ALL_FIT_SCALE } from "../flow/FlowViewport";
import { PathText } from "../PathText";
import { ReviewCreatePr } from "../review/ReviewCreatePr";
import { ReviewDetail } from "../review/ReviewDetail";
import { ReviewFilePreview, type PreviewTarget } from "../review/ReviewFilePreview";
import { ReviewGraph } from "../review/ReviewGraph";
import { ReviewGitHubPr } from "../review/ReviewGitHubPr";
import { ReviewGraphFullscreen } from "../review/ReviewGraphFullscreen";
import { ReviewNewWorktree } from "../review/ReviewNewWorktree";
import { ReviewPrChip } from "../review/ReviewPrChip";
import { ReviewPrPurpose } from "../review/ReviewPrPurpose";
import { ReviewSemanticGroups } from "../review/ReviewSemanticGroups";
import { ReviewSubmitDialog } from "../review/ReviewSubmitDialog";
import { ReviewTriageQueue } from "../review/ReviewTriageQueue";
import { useDismiss } from "../review/overlayHooks";

/** Legible floor for automatic Focus-node fit (keeps the focused change centered + readable). */
const REVIEW_FOCUS_FIT_SCALE = 0.75;

const EMPTY_EXPLAINED_IDS = new Set<string>();
const EMPTY_NOTES: ReviewNotesMap = {};

interface PrReviewViewProps {
  refreshTick: number;
  agents: AgentInfo[];
  agentsLoading: boolean;
  agentsError: string | null;
  selectedAgent: AgentId | null;
  onChooseAgent: (id: AgentId) => void | Promise<unknown>;
  onUpdateSettings: (patch: Partial<Settings>) => Promise<string | null>;
  /** Opens a symbol in Symbol view (inspector offers Explain / Ask there). */
  onOpenSymbol: (id: string) => void;
  /** Opens a symbol in the full program graph (Graph view). */
  onOpenInGraph: (id: string) => void;
  /** Switches to the Rules tab (used by the Create PR wizard when no rules are enabled). */
  onOpenRules: () => void;
  /** Optional handoff from Agents: preselect this worktree path once loaded. */
  initialWorktreePath?: string | null;
  /** Increments on every handoff so repeated jumps re-apply the selection. */
  initialWorktreeNonce?: number;
}

function batchSummaryText(state: BatchState): string {
  if (state.cancelled) {
    const parts = [t("Cancelled — {explained} explained", { explained: state.explained })];
    if (state.failed.length > 0) parts.push(t("{n} failed", { n: state.failed.length }));
    if (state.skipped > 0) parts.push(t("{n} already cached", { n: state.skipped }));
    return parts.join(" · ");
  }
  if (state.explained === 0 && state.failed.length === 0 && state.skipped > 0) {
    return t("All changes already explained");
  }
  const parts = [t("{n} explained", { n: state.explained })];
  if (state.failed.length > 0) parts.push(t("{n} failed", { n: state.failed.length }));
  if (state.skipped > 0) parts.push(t("{n} already cached", { n: state.skipped }));
  return parts.join(" · ");
}

function normalizeOverview(payload: ReviewOverviewPayload | null | undefined): ReviewOverviewPayload {
  const files = Array.isArray(payload?.files)
    ? [...payload.files].sort((a, b) => a.path.localeCompare(b.path))
    : [];
  const symbols = Array.isArray(payload?.symbols)
    ? payload.symbols.filter((s) => s && s.node && s.node.id)
    : [];
  const neighbors = Array.isArray(payload?.neighbors)
    ? payload.neighbors.filter((n) => n && n.id)
    : [];
  const edges = Array.isArray(payload?.edges)
    ? payload.edges.filter((e) => e && e.source && e.target)
    : [];
  const risk = Array.isArray(payload?.risk)
    ? payload.risk.filter((r) => r && r.symbolId && r.tier)
    : [];
  return {
    base: payload?.base?.trim() || "main",
    files,
    symbols,
    neighbors,
    edges,
    risk,
  };
}

export function PrReviewView({
  refreshTick,
  agents,
  agentsLoading,
  agentsError,
  selectedAgent,
  onChooseAgent,
  onUpdateSettings,
  onOpenSymbol,
  onOpenInGraph,
  onOpenRules,
  initialWorktreePath = null,
  initialWorktreeNonce = 0,
}: PrReviewViewProps) {
  const { t, lang } = useI18n();
  useAppSettings();
  const model = selectedAgent ? getModelForAgent(selectedAgent) : null;

  /* ------------------------------- worktrees ------------------------------- */

  const [worktrees, setWorktrees] = useState<WorktreeInfo[] | null>(null);
  const [worktreesLoading, setWorktreesLoading] = useState(true);
  const [worktreesError, setWorktreesError] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(() => {
    const stored = getReviewSessionSnapshot().worktreePath;
    const handoff = initialWorktreePath?.trim() || "";
    if (handoff && (initialWorktreeNonce ?? 0) > 0 && stored !== handoff) return null;
    return stored;
  });
  const [missingWorktreePath, setMissingWorktreePath] = useState<string | null>(null);
  const missingWorktreePathRef = useRef<string | null>(null);
  const appliedInitialNonceRef = useRef<number | null>(null);
  const worktreePickerRef = useRef<HTMLElement | null>(null);
  const [newWorktreeOpen, setNewWorktreeOpen] = useState(false);

  /* -------------------------- base branch & commits ------------------------ */

  const [baseBranch, setBaseBranch] = useState<string | null>(
    () => getReviewSessionSnapshot().baseBranch ?? null,
  );
  const [branches, setBranches] = useState<string[]>([]);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [branchesError, setBranchesError] = useState(false);
  const [commits, setCommits] = useState<ReviewCommit[]>([]);
  const [commitsLoading, setCommitsLoading] = useState(false);
  const [commitsError, setCommitsError] = useState<string | null>(null);
  const [showAllCommits, setShowAllCommits] = useState(false);
  const [commitsOpen, setCommitsOpen] = useState(false);
  const commitsRef = useRef<HTMLDivElement | null>(null);
  useDismiss(commitsOpen, () => setCommitsOpen(false), commitsRef);

  /* -------------------------------- overview ------------------------------- */

  const [overview, setOverview] = useState<{
    path: string;
    /** Requested base branch for this payload (null = auto-detect). */
    base: string | null;
    payload: ReviewOverviewPayload;
  } | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [overviewRev, setOverviewRev] = useState(0);
  const [nonce, setNonce] = useState(0);

  /* ------------------------------ review state ----------------------------- */

  const [reviewed, setReviewed] = useState<Set<string>>(new Set());
  const [notesState, setNotesState] = useState<{ key: string | null; map: ReviewNotesMap }>({
    key: null,
    map: EMPTY_NOTES,
  });
  const [focusSel, setFocusSel] = useState<{ path: string; id: string } | null>(
    () => getReviewSessionSnapshot().focus,
  );
  const [graphMode, setGraphMode] = useState<"focus" | "all">(
    () => getReviewSessionSnapshot().graphMode,
  );
  const [graphCollapsed, setGraphCollapsed] = useState(
    () => getReviewSessionSnapshot().graphCollapsed,
  );
  const [graphExpanded, setGraphExpanded] = useState(false);
  const [createPrOpen, setCreatePrOpen] = useState(false);
  const [submitReviewOpen, setSubmitReviewOpen] = useState(false);
  const [reviewBanner, setReviewBanner] = useState<string | null>(null);
  const [purposeText, setPurposeText] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useDismiss(menuOpen, () => setMenuOpen(false), menuRef);
  const [detailFlash, setDetailFlash] = useState(0);
  const [otherFlash, setOtherFlash] = useState<{ path: string; tick: number } | null>(null);
  const [scrollRequest, setScrollRequest] = useState<{
    kind: "detail" | "other";
    path?: string;
    nonce: number;
  } | null>(null);
  const [preview, setPreview] = useState<PreviewTarget | null>(null);
  const [checks, setChecks] = useState<ReviewValidation | null>(null);
  const [checksLoading, setChecksLoading] = useState(false);
  const [checksError, setChecksError] = useState<string | null>(null);
  const [fixSendingId, setFixSendingId] = useState<string | null>(null);
  const [fixRunId, setFixRunId] = useState<string | null>(null);
  const [fixBanner, setFixBanner] = useState<string | null>(null);
  const [fixError, setFixError] = useState<string | null>(null);
  const activeMission = useActiveSwarmMission();
  const agentRuns = useAgentsList();

  const reviewViewRef = useRef<HTMLDivElement | null>(null);
  const restoredScrollRef = useRef(false);
  const prevSelectedPathRef = useRef<string | null>(selectedPath);
  const detailAnchorRef = useRef<HTMLDivElement | null>(null);
  const otherRowRefs = useRef<Map<string, HTMLLIElement>>(new Map());
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const closeFullscreen = useCallback(() => setGraphExpanded(false), []);

  const linkedWorktrees = useMemo(
    () => (worktrees ?? []).filter((w) => !w.isMain),
    [worktrees],
  );
  const mainWorktreePath = useMemo(
    () => (worktrees ?? []).find((w) => w.isMain)?.path ?? null,
    [worktrees],
  );
  const selectedWorktree = useMemo(
    () => linkedWorktrees.find((w) => w.path === selectedPath) ?? null,
    [linkedWorktrees, selectedPath],
  );
  // Open GitHub PR for the selected worktree (also drives the default review base).
  const { prs: openPrs, error: prsError, loading: prsLoading } = useOpenPrs();
  const matchingPr = useMemo(
    () => findOpenPrForBranch(openPrs, selectedWorktree?.branch),
    [openPrs, selectedWorktree?.branch],
  );
  const prBaseRef = useMemo(() => {
    if (!matchingPr) return null;
    const resolved = resolvePrBaseRef(matchingPr.baseBranch, branches);
    if (resolved) return resolved;
    // Branches haven't loaded yet: optimistically use origin/<pr base> so we fetch only once.
    if (branches.length === 0 && !branchesError) {
      const base = normalizeGitHubBaseName(matchingPr.baseBranch);
      return base ? `origin/${base}` : null;
    }
    return null;
  }, [matchingPr, branches, branchesError]);
  /** Base used for fetches: explicit user choice, else the GitHub PR's base branch when available. */
  const requestedBase = baseBranch ?? prBaseRef;
  const currentOverview =
    overview && overview.path === selectedPath && overview.base === requestedBase
      ? overview.payload
      : null;
  const effectiveBase = baseBranch ?? currentOverview?.base ?? prBaseRef ?? "";
  const compareBranch = selectedWorktree?.branch?.trim() || selectedWorktree?.relativePath || "";
  const branchLabel = compareBranch;

  /* --------------------------- explanations (batch) ------------------------ */

  const session = useReviewSession();
  const explainedIds =
    session.explainedWorktreePath === selectedPath ? session.explainedIds : EMPTY_EXPLAINED_IDS;
  const batch =
    session.batch &&
    session.batch.worktreePath === selectedPath &&
    (session.batch.baseBranch ?? null) === (effectiveBase || null)
      ? session.batch
      : null;
  const liveAnnotation = session.lastAnnotation;

  // Refresh PRs quietly on mount / worktree change when the store is stale.
  useEffect(() => {
    void refreshOpenPrsIfStale().catch(() => {});
  }, [selectedPath]);

  /* ----------------------------- load worktrees ---------------------------- */

  useEffect(() => {
    let alive = true;
    setWorktreesLoading(true);
    setWorktreesError(null);
    listWorktrees()
      .then((list) => {
        if (!alive) return;
        const next = Array.isArray(list) ? list : [];
        const linked = next.filter((w) => !w.isMain);
        setWorktrees(next);
        setWorktreesLoading(false);

        const wantedPath = initialWorktreePath?.trim() || "";
        const wantedNonce = initialWorktreeNonce ?? 0;
        if (wantedPath && wantedNonce > 0 && appliedInitialNonceRef.current !== wantedNonce) {
          appliedInitialNonceRef.current = wantedNonce;
          const match = linked.find((w) => w.path === wantedPath || w.relativePath === wantedPath);
          if (match) {
            missingWorktreePathRef.current = null;
            setMissingWorktreePath(null);
            setSelectedPath(match.path);
          } else {
            missingWorktreePathRef.current = wantedPath;
            setMissingWorktreePath(wantedPath);
            setSelectedPath(null);
          }
          return;
        }

        // Keep the calm "worktree not found" notice until the worktree appears, the user
        // changes worktree, or a new handoff arrives.
        if (missingWorktreePathRef.current) {
          const missingPath = missingWorktreePathRef.current;
          const recovered = linked.find(
            (w) => w.path === missingPath || w.relativePath === missingPath,
          );
          if (recovered) {
            missingWorktreePathRef.current = null;
            setMissingWorktreePath(null);
            setSelectedPath(recovered.path);
            return;
          }
          setSelectedPath((prev) =>
            prev && linked.some((w) => w.path === prev) ? prev : null,
          );
          return;
        }

        setSelectedPath((prev) => {
          if (prev && linked.some((w) => w.path === prev)) return prev;
          if (linked.length === 1) return linked[0].path;
          return null;
        });
      })
      .catch((e) => {
        if (!alive) return;
        setWorktreesError(errMsg(e));
        setWorktreesLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [refreshTick, nonce, initialWorktreePath, initialWorktreeNonce]);

  /* -------------------------- load branches & commits ---------------------- */

  useEffect(() => {
    if (!selectedPath) {
      setBranches([]);
      setBranchesLoading(false);
      setBranchesError(false);
      return;
    }
    let alive = true;
    setBranchesLoading(true);
    setBranchesError(false);
    listReviewBranches(selectedPath)
      .then((list) => {
        if (!alive) return;
        const clean = Array.isArray(list)
          ? list
              .filter((b): b is string => typeof b === "string" && b.trim().length > 0)
              .map((b) => b.trim())
          : [];
        setBranches(Array.from(new Set(clean)));
        setBranchesLoading(false);
      })
      .catch(() => {
        if (!alive) return;
        setBranches([]);
        setBranchesError(true);
        setBranchesLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [selectedPath, refreshTick, nonce]);

  useEffect(() => {
    if (!selectedPath) {
      setCommits([]);
      setCommitsLoading(false);
      setCommitsError(null);
      return;
    }
    let alive = true;
    setCommitsLoading(true);
    setCommitsError(null);
    setShowAllCommits(false);
    getReviewCommits(selectedPath, requestedBase)
      .then((list) => {
        if (!alive) return;
        const clean = (Array.isArray(list) ? list : []).filter(
          (c): c is ReviewCommit => Boolean(c && typeof c.subject === "string"),
        );
        clean.sort((a, b) => (b.date ?? 0) - (a.date ?? 0));
        setCommits(clean);
        setCommitsLoading(false);
      })
      .catch((e) => {
        if (!alive) return;
        setCommits([]);
        setCommitsError(errMsg(e));
        setCommitsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [selectedPath, requestedBase, refreshTick, nonce]);

  /* ------------------------------ load overview ---------------------------- */

  useEffect(() => {
    if (!selectedPath) {
      setOverview(null);
      setOverviewError(null);
      setOverviewLoading(false);
      return;
    }
    let alive = true;
    // Show the cached overview immediately when returning to a worktree; refresh quietly after.
    const cached = getCachedReviewOverview(selectedPath, requestedBase);
    if (cached) {
      setOverview({ path: selectedPath, base: requestedBase, payload: cached });
    } else {
      setOverview((prev) =>
        prev && prev.path === selectedPath && prev.base === requestedBase ? prev : null,
      );
    }
    setOverviewLoading(true);
    setOverviewError(null);
    getReviewOverview(selectedPath, requestedBase)
      .then((payload) => {
        if (!alive) return;
        const normalized = normalizeOverview(payload);
        cacheReviewOverview(selectedPath, normalized, requestedBase);
        setOverview({ path: selectedPath, base: requestedBase, payload: normalized });
        setOverviewRev((n) => n + 1);
        setOverviewLoading(false);
      })
      .catch((e) => {
        if (!alive) return;
        setOverview(null);
        setOverviewError(errMsg(e));
        setOverviewLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [selectedPath, requestedBase, refreshTick, nonce]);

  // Deterministic pre-review verification proof (rules run instantly, no agent).
  useEffect(() => {
    if (!selectedPath) {
      setChecks(null);
      setChecksLoading(false);
      setChecksError(null);
      return;
    }
    let alive = true;
    setChecksLoading(true);
    setChecksError(null);
    runReviewChecks(selectedPath, effectiveBase || null)
      .then((result) => {
        if (!alive) return;
        setChecks(result ?? null);
        setChecksLoading(false);
      })
      .catch((e) => {
        if (!alive) return;
        setChecks(null);
        setChecksError(errMsg(e));
        setChecksLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [selectedPath, effectiveBase, overviewRev, refreshTick, nonce]);

  // Reset per-worktree view state only when the worktree actually changes (not on restored mounts).
  useEffect(() => {
    if (prevSelectedPathRef.current === selectedPath) return;
    prevSelectedPathRef.current = selectedPath;
    rememberReviewWorktree(selectedPath);
    setBaseBranch(null);
    rememberReviewBaseBranch(null);
    setBranches([]);
    setBranchesError(false);
    setCommits([]);
    setCommitsError(null);
    setShowAllCommits(false);
    setCommitsOpen(false);
    setFocusSel(null);
    rememberReviewFocus(null);
    setGraphMode("focus");
    rememberReviewGraphMode("focus");
    setGraphCollapsed(false);
    setPurposeText(null);
    restoredScrollRef.current = false;
    if (reviewViewRef.current) reviewViewRef.current.scrollTop = 0;
    setGraphExpanded(false);
    setCreatePrOpen(false);
    setSubmitReviewOpen(false);
    setNewWorktreeOpen(false);
    setReviewBanner(null);
    setMenuOpen(false);
    setPreview(null);
    setDetailFlash(0);
    setOtherFlash(null);
    setScrollRequest(null);
    setChecks(null);
    setFixBanner(null);
    setFixError(null);
    setFixSendingId(null);
    setFixRunId(null);
  }, [selectedPath]);

  useEffect(() => {
    rememberReviewBaseBranch(baseBranch);
  }, [baseBranch]);

  useEffect(() => {
    rememberReviewFocus(focusSel);
  }, [focusSel]);

  useEffect(() => {
    rememberReviewGraphMode(graphMode);
  }, [graphMode]);

  // Restore the scroll position once the worktree content is present again.
  useEffect(() => {
    if (restoredScrollRef.current) return;
    if (!selectedPath) return;
    if (!currentOverview && !overviewError) return;
    const el = reviewViewRef.current;
    if (!el) return;
    el.scrollTop = getReviewScroll(selectedPath);
    restoredScrollRef.current = true;
  }, [selectedPath, currentOverview, overviewError]);

  /* ------------------------------ derived data ----------------------------- */

  const riskMap = useMemo(
    () => applyValidationToRisk(currentOverview, checks),
    [currentOverview, checks],
  );
  const rankedSymbols = useMemo(() => {
    if (!currentOverview) return [];
    return rankSymbolsByRisk({
      ...currentOverview,
      risk: Array.from(riskMap.values()),
    });
  }, [currentOverview, riskMap]);
  const orderedSymbols = useMemo(
    () => rankedSymbols.map((item) => item.symbol),
    [rankedSymbols],
  );
  const triageGroups = useMemo(
    () =>
      currentOverview
        ? buildTriageGroups({ ...currentOverview, risk: Array.from(riskMap.values()) })
        : [],
    [currentOverview, riskMap],
  );
  const flowGroups = useMemo(() => groupSymbolsByFlow(rankedSymbols), [rankedSymbols]);
  const riskCounts = useMemo(() => {
    const counts = { high: 0, medium: 0, low: 0 };
    for (const item of rankedSymbols) {
      const tier = item.risk.tier;
      if (tier in counts) counts[tier] += 1;
    }
    return counts;
  }, [rankedSymbols]);
  const defaultFocusId = useMemo(
    () => rankedSymbols[0]?.symbol.node.id ?? pickDefaultFocusSymbol(currentOverview)?.node.id ?? null,
    [rankedSymbols, currentOverview],
  );
  const activeFocusId = useMemo(() => {
    if (!currentOverview) return null;
    if (
      focusSel &&
      focusSel.path === selectedPath &&
      orderedSymbols.some((s) => s.node.id === focusSel.id)
    ) {
      return focusSel.id;
    }
    return defaultFocusId;
  }, [currentOverview, orderedSymbols, focusSel, selectedPath, defaultFocusId]);
  const focusSymbol = useMemo(
    () => orderedSymbols.find((s) => s.node.id === activeFocusId) ?? null,
    [orderedSymbols, activeFocusId],
  );
  const focusIdx = useMemo(
    () => orderedSymbols.findIndex((s) => s.node.id === activeFocusId),
    [orderedSymbols, activeFocusId],
  );
  const otherFiles = useMemo(
    () => (currentOverview ? otherChangedFiles(currentOverview.files, orderedSymbols) : []),
    [currentOverview, orderedSymbols],
  );
  const reviewItems = useMemo(
    () => [
      ...orderedSymbols.map((s) => ({
        id: symbolReviewId(s.node.id),
        kind: "symbol" as const,
        path: s.node.filePath,
        label: s.node.qualifiedName || s.node.name,
      })),
      ...otherFiles.map((f) => ({
        id: fileReviewId(f.path),
        kind: "file" as const,
        path: f.path,
        label: f.path,
      })),
    ],
    [orderedSymbols, otherFiles],
  );
  const reviewItemIds = useMemo(() => reviewItems.map((item) => item.id), [reviewItems]);
  const changeCounts = useMemo(() => countChangeKinds(orderedSymbols), [orderedSymbols]);

  const storageKey = useMemo(() => {
    if (!selectedWorktree || !currentOverview) return null;
    return reviewStorageKey(selectedWorktree.path, selectedWorktree.head, currentOverview.base);
  }, [selectedWorktree, currentOverview]);
  const notesKey = useMemo(
    () => (storageKey ? reviewNotesStorageKey(storageKey) : null),
    [storageKey],
  );

  useEffect(() => {
    if (!storageKey) {
      setReviewed(new Set());
      return;
    }
    setReviewed(loadReviewedPaths(storageKey));
  }, [storageKey]);

  // Load private notes for this worktree/head/base scope.
  useEffect(() => {
    if (!notesKey) {
      setNotesState({ key: null, map: EMPTY_NOTES });
      return;
    }
    setNotesState({ key: notesKey, map: loadReviewNotes(notesKey) });
  }, [notesKey]);
  const notes = notesState.key === notesKey ? notesState.map : EMPTY_NOTES;
  const notesCount = useMemo(() => countReviewNotes(notes), [notes]);
  const noteEntries = useMemo(() => reviewNoteEntries(notes, reviewItems), [notes, reviewItems]);

  // Drop notes for symbols/files that no longer exist in the current diff.
  useEffect(() => {
    if (!notesKey || notesState.key !== notesKey) return;
    const pruned = pruneReviewNotes(notesState.map, reviewItemIds);
    if (!reviewNotesEqual(pruned, notesState.map)) {
      setNotesState({ key: notesKey, map: pruned });
      saveReviewNotes(notesKey, pruned);
    }
  }, [notesKey, notesState, reviewItemIds]);

  const reviewedCount = useMemo(
    () => reviewItems.reduce((count, item) => count + (reviewed.has(item.id) ? 1 : 0), 0),
    [reviewItems, reviewed],
  );
  const allReviewed = reviewItems.length > 0 && reviewedCount === reviewItems.length;

  const focusLayout = useMemo(
    () =>
      focusSymbol && currentOverview
        ? layoutFocusGraph(focusSymbol, currentOverview.neighbors, currentOverview.edges)
        : null,
    [focusSymbol, currentOverview, lang],
  );
  const allLayout = useMemo(
    () =>
      graphMode === "all" && currentOverview
        ? layoutAllChanges(orderedSymbols, currentOverview.edges)
        : null,
    [graphMode, currentOverview, orderedSymbols, lang],
  );
  const activeLayout = graphMode === "all" ? allLayout : focusLayout;

  const fitKey = `${selectedWorktree?.path ?? ""}|${overviewRev}|${graphMode}`;
  const fitTargetKey = `${graphMode}:${activeFocusId ?? "all"}:${overviewRev}`;
  const fitMinScale = graphMode === "all" ? MIN_ALL_FIT_SCALE : REVIEW_FOCUS_FIT_SCALE;
  const graphAriaLabel =
    graphMode === "all"
      ? t("All changed symbols grouped by file")
      : t("Callers and callees of {name}", {
          name: focusSymbol?.node.name ?? t("the focused change"),
        });

  const busy = worktreesLoading || overviewLoading;
  const refreshing = overviewLoading && currentOverview !== null;
  const batchRunning = batch?.status === "running";
  const showNextUnreviewed = reviewItems.length > 0 && !allReviewed;
  const hasChanges = Boolean(
    currentOverview &&
      (orderedSymbols.length > 0 || currentOverview.files.length > 0),
  );

  const baseOptions = useMemo(() => {
    const own = compareBranch.trim();
    const filtered = branches.filter((b) => {
      if (!own) return true;
      if (b === own) return false;
      if (b === `origin/${own}` || b === `upstream/${own}`) return false;
      return true;
    });
    const effectiveValue = baseBranch ?? effectiveBase;
    const out = [...filtered];
    if (effectiveValue && !out.includes(effectiveValue)) out.unshift(effectiveValue);
    // Put the active base and the usual main/master refs first; keep the rest stable.
    const rank = (branch: string) => {
      if (effectiveValue && branch === effectiveValue) return 0;
      if (/^(origin\/|upstream\/)?(main|master)$/.test(branch)) return 1;
      return 2;
    };
    return out.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  }, [branches, compareBranch, baseBranch, effectiveBase]);
  const baseSelectValue = baseBranch ?? effectiveBase;

  const handleChangeBase = (nextBase: string) => {
    const currentValue = baseBranch ?? effectiveBase;
    if (!nextBase || nextBase === currentValue) return;
    setBaseBranch(nextBase);
    rememberReviewBaseBranch(nextBase);
    // Drop everything derived from the previous base.
    resetReviewBaseState();
    setOverview(null);
    setOverviewError(null);
    setOverviewLoading(true);
    setCommits([]);
    setCommitsLoading(true);
    setCommitsError(null);
    setShowAllCommits(false);
    setCommitsOpen(false);
    setMenuOpen(false);
    setFocusSel(null);
    rememberReviewFocus(null);
    setDetailFlash(0);
    setOtherFlash(null);
    setScrollRequest(null);
    setPreview(null);
    setGraphExpanded(false);
    setPurposeText(null);
    setSubmitReviewOpen(false);
    setReviewBanner(null);
  };

  /* -------------------------------- actions -------------------------------- */

  const handleAnnotationKnown = useCallback((symbolId: string, record: AnnotationRecord) => {
    if (!record) return;
    recordReviewAnnotation(symbolId, record);
  }, []);

  const handleSelectWorktree = (path: string) => {
    if (path === selectedPath) return;
    missingWorktreePathRef.current = null;
    setMissingWorktreePath(null);
    setOverviewError(null);
    setSelectedPath(path);
  };

  const handleWorktreeCreated = useCallback(
    (wt: WorktreeInfo) => {
      setNewWorktreeOpen(false);
      setWorktrees((prev) => {
        const list = prev ?? [];
        return list.some((w) => w.path === wt.path) ? list : [...list, wt];
      });
      missingWorktreePathRef.current = null;
      setMissingWorktreePath(null);
      setOverviewError(null);
      setSelectedPath(wt.path);
      reload();
    },
    [reload],
  );

  const focusWorktreePicker = () => {
    missingWorktreePathRef.current = null;
    setMissingWorktreePath(null);
    const el = worktreePickerRef.current;
    if (!el) return;
    const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";
    el.scrollIntoView({ block: "start", behavior });
    const current =
      el.querySelector<HTMLElement>(".review-worktree.is-selected") ??
      el.querySelector<HTMLElement>(".review-worktree");
    current?.focus({ preventScroll: true });
  };

  const setFocusId = useCallback(
    (id: string) => {
      if (selectedPath) setFocusSel({ path: selectedPath, id });
    },
    [selectedPath],
  );

  const toggleReviewed = (itemId: string) => {
    if (!storageKey) return;
    const next = new Set(reviewed);
    if (next.has(itemId)) next.delete(itemId);
    else next.add(itemId);
    setReviewed(next);
    saveReviewedPaths(storageKey, next);
  };

  const resetChecks = () => {
    if (!storageKey) return;
    const empty = new Set<string>();
    setReviewed(empty);
    saveReviewedPaths(storageKey, empty);
    setDetailFlash(0);
    setOtherFlash(null);
    // Private notes are intentionally untouched by Reset checks.
  };

  const handleSaveNote = useCallback(
    (itemId: string, raw: string) => {
      if (!notesKey) return;
      const next: ReviewNotesMap = { ...notes };
      const clean = normalizeReviewNote(raw);
      if (clean) next[itemId] = clean;
      else delete next[itemId];
      const pruned = pruneReviewNotes(next, reviewItemIds);
      setNotesState({ key: notesKey, map: pruned });
      saveReviewNotes(notesKey, pruned);
    },
    [notes, notesKey, reviewItemIds],
  );

  const handleToggleGraph = () => {
    const next = !graphCollapsed;
    setGraphCollapsed(next);
    rememberReviewGraphCollapsed(next);
  };

  const handleReviewSubmitted = useCallback(
    (outcome: PrReviewOutcome) => {
      setSubmitReviewOpen(false);
      setReviewBanner(prReviewOutcomeSummary(outcome.event));
      void refreshOpenPrs();
    },
    [],
  );

  const stepFocus = (delta: number) => {
    if (orderedSymbols.length === 0) return;
    const base = focusIdx < 0 ? 0 : focusIdx;
    const nextIdx =
      (((base + delta) % orderedSymbols.length) + orderedSymbols.length) % orderedSymbols.length;
    setFocusId(orderedSymbols[nextIdx].node.id);
    setGraphMode("focus");
  };

  const focusFromAll = (id: string) => {
    setFocusId(id);
    setGraphMode("focus");
  };

  /** One-click "Fix this" loop: dispatch the reviewer's private note to a worker in this worktree. */
  const handleSendFix = useCallback(
    async (symbol: SymbolChange, note: string) => {
      const trimmed = note.trim();
      setFixError(null);
      setFixBanner(null);
      if (!selectedWorktree || !selectedAgent) {
        setFixError(t("Install a coding agent first."));
        return;
      }
      if (!trimmed) {
        setFixError(t("Add a private note before sending a fix order."));
        return;
      }
      const risk = riskMap.get(symbol.node.id) ?? null;
      const pathNorm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
      const owningUnit = activeMission?.units.find(
        (u) => pathNorm(u.worktreePath) === pathNorm(selectedWorktree.path),
      );
      const fixAgent = (owningUnit?.agent || selectedAgent) as AgentId;
      const fixModel = owningUnit ? owningUnit.model ?? null : model ?? null;
      setFixSendingId(symbol.node.id);
      try {
        const run = await startRun({
          title: `Fix: ${symbol.node.name}`,
          prompt: buildFixOrderPrompt({
            worktreePath: selectedWorktree.path,
            branch: selectedWorktree.branch || selectedWorktree.relativePath,
            symbolName: symbol.node.name,
            qualifiedName: symbol.node.qualifiedName,
            filePath: symbol.node.filePath,
            line: symbol.node.startLine,
            note: trimmed,
            riskTier: risk?.tier ?? null,
            reasons: risk?.reasons ?? [],
          }),
          worktreePath: selectedWorktree.path,
          agent: fixAgent,
          model: fixModel,
          missionId: activeMission?.status === "active" ? activeMission.id : undefined,
          role: activeMission?.status === "active" ? "engineer" : undefined,
          sectorPaths:
            activeMission?.status === "active"
              ? owningUnit && owningUnit.sectorPaths.length > 0
                ? owningUnit.sectorPaths
                : [symbol.node.filePath]
              : undefined,
        });
        setFixBanner(
          t("Fix order sent to {agent} in {branch}", {
            agent: run.agent,
            branch: selectedWorktree.branch || selectedWorktree.relativePath,
          }),
        );
        setFixRunId(run.id);
      } catch (e) {
        setFixError(errMsg(e));
      } finally {
        setFixSendingId(null);
      }
    },
    [selectedWorktree, selectedAgent, model, activeMission, t, riskMap],
  );

  // When a dispatched fix worker settles, re-run deterministic checks + refresh review overview automatically.
  useEffect(() => {
    if (!fixRunId) return;
    const run = agentRuns.runs.find((r) => r.id === fixRunId);
    if (!run || (run.status !== "succeeded" && run.status !== "failed" && run.status !== "cancelled")) {
      return;
    }
    setFixRunId(null);
    if (run.status === "succeeded") {
      setFixBanner(t("Fix worker finished — review changes and checks refreshed."));
    } else if (run.status === "failed") {
      setFixError(run.error || t("Fix worker failed."));
    }
    reload();
  }, [fixRunId, agentRuns.runs, reload, t]);

  // Single-key triage loop: J/K navigate risk queue, V reviewed, C note, R fix order, A approve/PR.
  useEffect(() => {
    if (!selectedWorktree) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName ?? "";
      const typing =
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        Boolean(target?.isContentEditable);
      const action = reviewShortcutAction(e.key, {
        typing,
        modifier: e.metaKey || e.ctrlKey || e.altKey,
      });
      if (!action) return;
      if (action === "next") {
        e.preventDefault();
        stepFocus(1);
        return;
      }
      if (action === "prev") {
        e.preventDefault();
        stepFocus(-1);
        return;
      }
      if (action === "toggle_reviewed") {
        if (!focusSymbol) return;
        e.preventDefault();
        toggleReviewed(symbolReviewId(focusSymbol.node.id));
        return;
      }
      if (action === "note") {
        e.preventDefault();
        const existing = document.querySelector<HTMLTextAreaElement>("[data-review-note-input]");
        if (existing) {
          existing.focus();
        } else {
          document.querySelector<HTMLButtonElement>(".review-note-add")?.click();
          window.setTimeout(() => {
            document.querySelector<HTMLTextAreaElement>("[data-review-note-input]")?.focus();
          }, 0);
        }
        return;
      }
      if (action === "send_fix") {
        if (!focusSymbol) return;
        e.preventDefault();
        const note = notes[symbolReviewId(focusSymbol.node.id)] ?? "";
        if (note.trim()) {
          void handleSendFix(focusSymbol, note);
        } else {
          setFixError(t("Add a private note before sending a fix order."));
        }
        return;
      }
      if (action === "approve") {
        e.preventDefault();
        if (matchingPr) setSubmitReviewOpen(true);
        else if (hasChanges) setCreatePrOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    selectedWorktree,
    focusSymbol,
    orderedSymbols,
    focusIdx,
    notes,
    handleSendFix,
    matchingPr,
    hasChanges,
    reviewed,
  ]);

  const handleNextUnreviewed = () => {
    if (!currentOverview || reviewItems.length === 0 || allReviewed) return;
    const nextSymbol = nextUnreviewedSymbol(orderedSymbols, reviewed, activeFocusId);
    if (nextSymbol) {
      setFocusId(nextSymbol.node.id);
      setGraphMode("focus");
      setDetailFlash((n) => n + 1);
      setScrollRequest((prev) => ({ kind: "detail", nonce: (prev?.nonce ?? 0) + 1 }));
      return;
    }
    const nextFile = otherFiles.find((f) => !reviewed.has(fileReviewId(f.path)));
    if (nextFile) {
      setOtherFlash((prev) => ({ path: nextFile.path, tick: (prev?.tick ?? 0) + 1 }));
      setScrollRequest((prev) => ({
        kind: "other",
        path: nextFile.path,
        nonce: (prev?.nonce ?? 0) + 1,
      }));
    }
  };

  const openPreview = useCallback(
    (filePath: string, line: number | null = null, endLine: number | null = null) => {
      const trimmed = (filePath ?? "").trim();
      if (!trimmed) return;
      const norm = normReviewPath(trimmed);
      const file = currentOverview?.files.find((f) => normReviewPath(f.path) === norm);
      setPreview({ path: file?.path ?? trimmed, status: file?.status, line, endLine });
    },
    [currentOverview],
  );

  /* --------------------------- batch explain-all --------------------------- */

  const cancelExplanationBatch = () => {
    cancelReviewBatch();
  };

  const runExplanationBatch = (targetIds?: string[]) => {
    if (!selectedAgent || !selectedWorktree || !currentOverview) return;
    if (batch?.status === "running") return;
    const targets = targetIds
      ? orderedSymbols.filter((s) => targetIds.includes(s.node.id))
      : orderedSymbols;
    if (targets.length === 0) return;
    void runReviewBatch({
      worktreePath: selectedWorktree.path,
      baseBranch: effectiveBase || null,
      targets: targets.map((s) => ({ id: s.node.id, name: s.node.name })),
      agent: selectedAgent,
      model: model ?? null,
      language: getUiLanguage(),
    });
  };

  // Clear the "jumped here" detail highlight after a moment.
  useEffect(() => {
    if (detailFlash <= 0) return;
    const timer = window.setTimeout(() => setDetailFlash(0), 1800);
    return () => window.clearTimeout(timer);
  }, [detailFlash]);

  // Clear the other-file highlight after a moment.
  useEffect(() => {
    if (!otherFlash) return;
    const tick = otherFlash.tick;
    const timer = window.setTimeout(() => {
      setOtherFlash((cur) => (cur && cur.tick === tick ? null : cur));
    }, 1800);
    return () => window.clearTimeout(timer);
  }, [otherFlash]);

  // Scroll the requested target (focused detail or an other-file row) into view.
  useEffect(() => {
    if (!scrollRequest) return;
    const el =
      scrollRequest.kind === "detail"
        ? detailAnchorRef.current
        : scrollRequest.path
          ? otherRowRefs.current.get(scrollRequest.path) ?? null
          : null;
    if (!el) return;
    const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";
    el.scrollIntoView({ block: "nearest", behavior });
  }, [scrollRequest]);

  /* --------------------------------- render -------------------------------- */

  const liveForFocus =
    liveAnnotation && focusSymbol && liveAnnotation.symbolId === focusSymbol.node.id
      ? liveAnnotation
      : null;
  const createPrDisabled = !currentOverview || !hasChanges;
  const createPrButtonClass = createPrDisabled
    ? "btn btn-ghost btn-sm review-create-pr-btn"
    : showNextUnreviewed
      ? "btn btn-ghost btn-sm review-create-pr-btn is-tonal"
      : "btn btn-primary btn-sm review-create-pr-btn";

  return (
    <div
      className="review-view"
      ref={reviewViewRef}
      onScroll={(e) => {
        if (selectedPath) rememberReviewScroll(selectedPath, e.currentTarget.scrollTop);
      }}
    >
      <div className="review-inner">
        {!selectedWorktree ? (
          <>
            <header className="review-header review-header--landing">
              <div className="eyebrow">{t("Review changes")}</div>
              <h1 className="review-title">{t("Review what changed, one change at a time")}</h1>
              <p className="review-sub">
                {t("Pick a worktree to review its changed symbols, how they connect, and why they changed.")}
              </p>
            </header>

            <section
              className="review-section review-landing"
              aria-labelledby="review-worktrees-heading"
              ref={worktreePickerRef}
            >
              <div className="review-section-head">
                <div className="review-section-copy">
                  <div className="section-label" id="review-worktrees-heading">
                    {t("Worktrees")}
                  </div>
                  <p className="review-section-sub">
                    {t("Linked worktrees under")} <code>.worktrees/</code>{" "}
                    {t("are compared with the base branch")} (<code>main</code> {t("or")}{" "}
                    <code>master</code>).
                  </p>
                </div>
                <div className="review-landing-actions">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => setNewWorktreeOpen(true)}
                    disabled={worktreesLoading && worktrees === null}
                  >
                    <Plus size={13} aria-hidden="true" /> {t("New worktree")}
                  </button>
                  <button
                    type="button"
                    className="icon-btn icon-btn--sm"
                    onClick={reload}
                    disabled={busy}
                    title={t("Reload worktrees and review data")}
                    aria-label={t("Reload worktrees and review data")}
                  >
                    <RefreshCw size={13} className={busy ? "spin" : ""} />
                  </button>
                </div>
              </div>

              {worktreesError ? (
                <div className="banner banner--error review-banner" role="alert">
                  <AlertTriangle size={15} aria-hidden="true" />
                  <span className="banner-grow">
                    {t("Couldn’t list worktrees: {error}", { error: worktreesError })}
                  </span>
                  <button type="button" className="link-btn" onClick={reload}>
                    {t("Retry")}
                  </button>
                </div>
              ) : null}

              {!missingWorktreePath &&
              worktrees !== null &&
              linkedWorktrees.length === 0 &&
              !worktreesError &&
              !worktreesLoading ? (
                <div className="review-empty review-empty--landing">
                  <div className="review-empty-icon" aria-hidden="true">
                    <GitPullRequest size={20} />
                  </div>
                  <div className="review-empty-title">{t("No worktrees to review yet")}</div>
                  <p className="review-empty-text">
                    {t("Create a worktree to review changes in isolation. It’s a separate checkout under .worktrees/, so your main checkout stays untouched. After switching branches, reindex the project so the graph reflects the current checkout.")}
                  </p>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => setNewWorktreeOpen(true)}
                  >
                    <Plus size={13} aria-hidden="true" /> {t("New worktree")}
                  </button>
                </div>
              ) : null}

              {!selectedWorktree &&
              missingWorktreePath &&
              worktrees !== null &&
              !worktreesLoading &&
              !worktreesError ? (
                <div className="review-empty review-missing-worktree" role="status">
                  <div className="review-empty-icon" aria-hidden="true">
                    <GitPullRequest size={20} />
                  </div>
                  <div className="review-empty-title">{t("That worktree isn’t available to review")}</div>
                  <p className="review-empty-text">
                    {t(
                      "We couldn’t find this worktree under .worktrees/. It may have been removed, or it might still be starting up:",
                    )}{" "}
                    <code>{missingWorktreePath}</code>
                  </p>
                  <div className="review-missing-actions">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={reload}
                      disabled={busy}
                    >
                      <RefreshCw size={13} className={busy ? "spin" : ""} aria-hidden="true" />{" "}
                      {t("Refresh")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={focusWorktreePicker}
                    >
                      {t("Change worktree")}
                    </button>
                  </div>
                </div>
              ) : null}

              {worktreesLoading && worktrees === null ? (
                <div
                  className="review-card review-skel-card"
                  role="status"
                  aria-label={t("Loading worktrees")}
                >
                  {[0, 1].map((row) => (
                    <div key={row} className="review-skel-row">
                      <div className="review-skel-lines">
                        <span
                          className="skel skel-line"
                          style={{ width: `${38 + row * 12}%`, margin: 0 }}
                        />
                        <span className="skel skel-line" style={{ width: "26%", margin: 0 }} />
                      </div>
                      <span className="skel skel-block review-skel-check" />
                    </div>
                  ))}
                </div>
              ) : linkedWorktrees.length > 0 ? (
                <div
                  className="review-worktrees"
                  role="radiogroup"
                  aria-label={t("Worktrees to review")}
                >
                  {linkedWorktrees.map((wt) => {
                    const selected = wt.path === selectedPath;
                    const branch = wt.branch?.trim() || t("detached HEAD");
                    const dirty = Number.isFinite(wt.dirtyFiles) ? wt.dirtyFiles : 0;
                    return (
                      <button
                        key={wt.path}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        className={`review-worktree${selected ? " is-selected" : ""}`}
                        onClick={() => handleSelectWorktree(wt.path)}
                        title={wt.path}
                      >
                        <span className="review-worktree-main">
                          <span className="review-worktree-title">
                            <span className="review-worktree-branch">{branch}</span>
                            <span className="review-worktree-head" title={`HEAD ${wt.head}`}>
                              {shortHash(wt.head)}
                            </span>
                            {dirty > 0 ? (
                              <span className="review-worktree-dirty">
                                {tCount(dirty, "{n} uncommitted file", "{n} uncommitted files")}
                              </span>
                            ) : null}
                          </span>
                          <span className="review-worktree-path">{wt.relativePath || wt.path}</span>
                        </span>
                        <span
                          className={`review-radio${selected ? " is-selected" : ""}`}
                          aria-hidden="true"
                        >
                          {selected ? <Check size={11} /> : null}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </section>
          </>
        ) : (
          <>
            <h1 className="review-sr-title">{t("Review changes")}</h1>
            <section className="review-toolbar" aria-label={t("Review toolbar")}>
              <div className="review-toolbar-row">
                <div className="review-toolbar-context">
                  <select
                    className="review-tool-select review-tool-wt"
                    aria-label={t("Worktree")}
                    value={selectedPath ?? ""}
                    onChange={(e) => {
                      const next = e.target.value;
                      if (next) handleSelectWorktree(next);
                    }}
                    title={selectedWorktree.path}
                  >
                    {linkedWorktrees.map((wt) => {
                      const dirty = Number.isFinite(wt.dirtyFiles) ? wt.dirtyFiles : 0;
                      const b = wt.branch?.trim() || t("detached HEAD");
                      return (
                        <option key={wt.path} value={wt.path}>
                          {b}
                          {dirty > 0
                            ? ` · ${tCount(dirty, "{n} uncommitted file", "{n} uncommitted files")}`
                            : ""}
                        </option>
                      );
                    })}
                  </select>

                  <div
                    className="review-tool-compare"
                    title={t(
                      "Showing what {compare} adds on top of {base} (compared from their merge-base).",
                      {
                        compare: branchLabel || t("this branch"),
                        base: effectiveBase || baseSelectValue || t("the base branch"),
                      },
                    )}
                  >
                    <span className="review-tool-compare-icon" aria-hidden="true">
                      <GitCompareArrows size={14} />
                    </span>
                    <label className="review-branch-label" htmlFor="review-base-branch-select">
                      {t("base")}
                    </label>
                    <span
                      className={`review-branch-select-wrap${
                        branchesLoading || branchesError ? " is-disabled" : ""
                      }`}
                      title={
                        branchesError
                          ? t("Couldn’t load branches — using the detected base branch.")
                          : t("Base branch")
                      }
                    >
                      <select
                        id="review-base-branch-select"
                        className="review-branch-select review-tool-base-select"
                        aria-label={t("Base branch")}
                        value={baseSelectValue}
                        onChange={(e) => handleChangeBase(e.target.value)}
                        disabled={branchesLoading || branchesError || baseOptions.length === 0}
                      >
                        {baseOptions.length === 0 ? <option value="">{t("Auto")}</option> : null}
                        {baseOptions.map((option) => (
                          <option key={option} value={option}>
                            {option}
                          </option>
                        ))}
                      </select>
                    </span>
                    <span className="review-branch-arrow" aria-hidden="true">
                      ←
                    </span>
                    <code className="review-branch-name review-tool-branch" title={branchLabel}>
                      {branchLabel || t("detached HEAD")}
                    </code>
                    {branchesError ? (
                      <span
                        className="review-tool-warn"
                        title={t("Couldn’t load branches — using the detected base branch.")}
                        aria-label={t("Couldn’t load branches — using the detected base branch.")}
                      >
                        <AlertTriangle size={12} aria-hidden="true" />
                      </span>
                    ) : null}
                  </div>

                  <div className="review-tool-commits-wrap" ref={commitsRef}>
                    <button
                      type="button"
                      className={`btn btn-quiet btn-sm review-tool-commits-btn${
                        commitsOpen ? " is-open" : ""
                      }`}
                      aria-haspopup="dialog"
                      aria-expanded={commitsOpen}
                      onClick={() => {
                        setCommitsOpen((v) => !v);
                        setMenuOpen(false);
                      }}
                      title={
                        commitsError
                          ? t("Couldn’t load commits.")
                          : t("Commits on this branch")
                      }
                    >
                      {commitsLoading ? (
                        <LoaderCircle size={11} className="spin" aria-hidden="true" />
                      ) : commitsError ? (
                        <AlertTriangle size={11} className="review-tool-warn" aria-hidden="true" />
                      ) : null}
                      {t("Commits ({n})", { n: commits.length })}
                      <ChevronDown size={11} aria-hidden="true" />
                    </button>
                    {commitsOpen ? (
                      <div
                        className="popover review-commits-pop"
                        role="dialog"
                        aria-label={t("Commits ({n})", { n: commits.length })}
                      >
                        {commits.length === 0 ? (
                          <p className="review-commits-empty">
                            {commitsError
                              ? t("Couldn’t load commits.")
                              : commitsLoading
                                ? t("Loading commits…")
                                : t("No new commits on this branch — showing uncommitted changes only.")}
                          </p>
                        ) : (
                          <>
                            <ul className="review-commit-list">
                              {(showAllCommits ? commits : commits.slice(0, 5)).map((commit) => (
                                <li key={commit.hash} className="review-commit-row">
                                  <code className="review-commit-hash" title={commit.hash}>
                                    {commit.shortHash}
                                  </code>
                                  <span className="review-commit-subject" title={commit.subject}>
                                    {commit.subject}
                                  </span>
                                  <span className="review-commit-meta">
                                    <span className="review-commit-author">{commit.author}</span>
                                    <span className="dot-sep" aria-hidden="true">
                                      ·
                                    </span>
                                    <span title={new Date(commit.date).toLocaleString()}>
                                      {formatRelativeTime(commit.date)}
                                    </span>
                                  </span>
                                </li>
                              ))}
                            </ul>
                            {commits.length > 5 ? (
                              <button
                                type="button"
                                className="link-btn review-commits-more"
                                onClick={() => setShowAllCommits((v) => !v)}
                              >
                                {showAllCommits
                                  ? t("Show latest 5")
                                  : t("Show all {n}", { n: commits.length })}
                              </button>
                            ) : null}
                          </>
                        )}
                      </div>
                    ) : null}
                  </div>

                  {matchingPr ? (
                    <ReviewPrChip pr={matchingPr} onSubmitReview={() => setSubmitReviewOpen(true)} />
                  ) : null}
                </div>

                <div className="review-toolbar-actions">
                  {currentOverview && showNextUnreviewed ? (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm review-next-btn"
                      onClick={handleNextUnreviewed}
                      title={t("Jump to the next change you haven’t reviewed")}
                    >
                      {t("Next unreviewed")} <ArrowRight size={13} aria-hidden="true" />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={createPrButtonClass}
                    onClick={() => setCreatePrOpen(true)}
                    disabled={createPrDisabled}
                    title={
                      createPrDisabled
                        ? t("No changes to create a pull request from")
                        : t("Validate changes and open a pull request")
                    }
                  >
                    <GitPullRequest size={13} aria-hidden="true" /> {t("Create PR")}
                  </button>
                  <div className="review-menu-wrap" ref={menuRef}>
                    <button
                      type="button"
                      className="icon-btn icon-btn--sm review-overflow-btn"
                      aria-haspopup="menu"
                      aria-expanded={menuOpen}
                      aria-label={t("More review actions")}
                      title={t("More review actions")}
                      onClick={() => {
                        setMenuOpen((v) => !v);
                        setCommitsOpen(false);
                      }}
                    >
                      <MoreHorizontal size={16} aria-hidden="true" />
                    </button>
                    {menuOpen ? (
                      <div className="popover review-menu" role="menu" aria-label={t("More review actions")}>
                        <button
                          type="button"
                          role="menuitem"
                          className="menu-item"
                          disabled={!selectedAgent || batchRunning || orderedSymbols.length === 0}
                          onClick={() => {
                            setMenuOpen(false);
                            void runExplanationBatch();
                          }}
                          title={
                            !selectedAgent
                              ? t("Install a coding-agent CLI to explain changes")
                              : batchRunning
                                ? t("Explanations are running…")
                                : t("Explain every changed symbol that isn’t explained yet")
                          }
                        >
                          {batchRunning ? (
                            <LoaderCircle size={13} className="spin" aria-hidden="true" />
                          ) : (
                            <Sparkles size={13} aria-hidden="true" />
                          )}
                          {t("Explain all changes")}
                        </button>
                        {reviewedCount > 0 ? (
                          <button
                            type="button"
                            role="menuitem"
                            className="menu-item"
                            onClick={() => {
                              setMenuOpen(false);
                              resetChecks();
                            }}
                            title={t("Clear all reviewed ticks for this worktree")}
                          >
                            <RotateCcw size={13} aria-hidden="true" /> {t("Reset checks")}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          role="menuitem"
                          className="menu-item"
                          onClick={() => {
                            setMenuOpen(false);
                            setNewWorktreeOpen(true);
                          }}
                        >
                          <Plus size={13} aria-hidden="true" /> {t("New worktree")}
                        </button>
                        <div className="popover-sep" role="separator" />
                        <button
                          type="button"
                          role="menuitem"
                          className="menu-item"
                          disabled={busy}
                          onClick={() => {
                            setMenuOpen(false);
                            reload();
                          }}
                          title={t("Reload worktrees and review data")}
                        >
                          <RefreshCw
                            size={13}
                            className={busy ? "spin" : ""}
                            aria-hidden="true"
                          />{" "}
                          {t("Refresh")}
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>

              {currentOverview ? (
                <div className="review-tool-progress">
                  <div className="review-progress-inline">
                    <span className="review-progress-label">
                      {reviewItems.length === 0
                        ? t("Nothing to review")
                        : t("{reviewed} of {total} reviewed", {
                            reviewed: reviewedCount,
                            total: reviewItems.length,
                          })}
                    </span>
                    {allReviewed ? (
                      <span className="review-progress-done">
                        <Check size={12} aria-hidden="true" /> {t("All reviewed")}
                      </span>
                    ) : null}
                  </div>
                  {reviewItems.length > 0 ? (
                    <div
                      className="review-progress-track"
                      role="progressbar"
                      aria-label={t("Review progress")}
                      aria-valuemin={0}
                      aria-valuemax={reviewItems.length}
                      aria-valuenow={reviewedCount}
                      aria-valuetext={t("{reviewed} of {total} review items reviewed", {
                        reviewed: reviewedCount,
                        total: reviewItems.length,
                      })}
                    >
                      <div
                        className="review-progress-fill"
                        style={{
                          width: `${Math.round((reviewedCount / reviewItems.length) * 100)}%`,
                        }}
                      />
                    </div>
                  ) : null}
                  {notesCount > 0 ? (
                    <span
                      className="review-notes-count"
                      title={t("Private notes saved on this device")}
                    >
                      <StickyNote size={11} aria-hidden="true" />{" "}
                      {tCount(notesCount, "{n} note", "{n} notes")}
                    </span>
                  ) : null}
                  {refreshing ? (
                    <span className="review-refreshing">
                      <LoaderCircle size={11} className="spin" aria-hidden="true" />{" "}
                      {t("Refreshing…")}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </section>

            {worktreesError ? (
              <div className="banner banner--error review-banner" role="alert">
                <AlertTriangle size={15} aria-hidden="true" />
                <span className="banner-grow">
                  {t("Couldn’t list worktrees: {error}", { error: worktreesError })}
                </span>
                <button type="button" className="link-btn" onClick={reload} disabled={busy}>
                  {t("Retry")}
                </button>
              </div>
            ) : null}

            {reviewBanner ? (
              <div className="banner review-banner review-submit-banner" role="status">
                <Check size={14} aria-hidden="true" />
                <span className="banner-grow">{reviewBanner}</span>
                <button
                  type="button"
                  className="icon-btn icon-btn--sm"
                  onClick={() => setReviewBanner(null)}
                  title={t("Dismiss")}
                  aria-label={t("Dismiss")}
                >
                  <X size={13} />
                </button>
              </div>
            ) : null}

            {matchingPr ? (
              <ReviewGitHubPr
                pr={matchingPr}
                worktreeHead={selectedWorktree.head}
                dirtyFiles={selectedWorktree.dirtyFiles}
                onRefresh={() => void refreshOpenPrs()}
                refreshing={prsLoading}
              />
            ) : null}
            {prsError ? (
              <div className="review-gh-error" role="status">
                <AlertTriangle size={13} aria-hidden="true" />
                <span className="banner-grow">
                  {t("Couldn’t refresh GitHub pull requests: {error}", { error: prsError })}
                </span>
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => void refreshOpenPrs()}
                  disabled={prsLoading}
                >
                  {t("Retry")}
                </button>
              </div>
            ) : null}
            {fixBanner ? (
              <div className="banner review-banner review-fix-banner" role="status">
                <Check size={14} aria-hidden="true" />
                <span className="banner-grow">{fixBanner}</span>
                <button
                  type="button"
                  className="icon-btn icon-btn--sm"
                  onClick={() => setFixBanner(null)}
                  title={t("Dismiss")}
                  aria-label={t("Dismiss")}
                >
                  <X size={13} />
                </button>
              </div>
            ) : null}
            {fixError ? (
              <div className="banner banner--warn review-banner review-fix-error" role="alert">
                <AlertTriangle size={14} aria-hidden="true" />
                <span className="banner-grow">{fixError}</span>
                <button
                  type="button"
                  className="icon-btn icon-btn--sm"
                  onClick={() => setFixError(null)}
                  title={t("Dismiss")}
                  aria-label={t("Dismiss")}
                >
                  <X size={13} />
                </button>
              </div>
            ) : null}

            {overviewError ? (
              <div className="banner banner--error review-banner review-overview-error" role="alert">
                <AlertTriangle size={15} aria-hidden="true" />
                <span className="banner-grow">
                  {t("Couldn’t compare {branch} with its base branch: {error}", {
                    branch: selectedWorktree.branch || selectedWorktree.relativePath,
                    error: overviewError,
                  })}
                </span>
                <button type="button" className="link-btn" onClick={reload} disabled={busy}>
                  {t("Retry")}
                </button>
              </div>
            ) : currentOverview ? (
              !hasChanges ? (
                <div className="review-empty review-empty--clean" role="status">
                  <div className="review-empty-title">
                    {t("No changes on this branch yet")}
                  </div>
                  <p className="review-empty-text">
                    {t(
                      "This worktree matches {base}. Make or commit a change in the worktree, then refresh to review it here.",
                      { base: currentOverview.base || t("the base branch") },
                    )}
                  </p>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={reload}
                    disabled={busy}
                  >
                    <RefreshCw size={13} className={busy ? "spin" : ""} aria-hidden="true" />{" "}
                    {t("Refresh")}
                  </button>
                </div>
              ) : (
              <>
                {!selectedAgent && !agentsLoading && orderedSymbols.length > 0 ? (
                  <p className="review-agent-note is-warn review-explain-all-note">
                    {t("No coding agent found — install Claude Code, Codex, or opencode to explain changes.")}
                  </p>
                ) : null}

                {batch ? (
                  <div
                    className={`review-batch-bar${batch.status === "running" ? " is-running" : " is-done"}${
                      batch.cancelled ? " is-cancelled" : ""
                    }`}
                    role="status"
                    aria-live="polite"
                  >
                    {batch.status === "running" ? (
                      <>
                        <LoaderCircle size={13} className="spin review-batch-icon" aria-hidden="true" />
                        <span className="review-batch-label">
                          {t("Explaining {current} of {total}…", {
                            current: Math.min(batch.processed + 1, batch.total),
                            total: batch.total,
                          })}
                          {batch.currentName ? (
                            <span className="review-batch-current"> · {batch.currentName}</span>
                          ) : null}
                        </span>
                        <div
                          className="review-batch-track"
                          role="progressbar"
                          aria-label={t("Explain all changes progress")}
                          aria-valuemin={0}
                          aria-valuemax={batch.total}
                          aria-valuenow={batch.processed}
                        >
                          <div
                            className="review-batch-fill"
                            style={{
                              width: `${
                                batch.total > 0
                                  ? Math.round((batch.processed / batch.total) * 100)
                                  : 0
                              }%`,
                            }}
                          />
                        </div>
                        <button
                          type="button"
                          className="btn btn-quiet btn-sm review-batch-cancel"
                          onClick={cancelExplanationBatch}
                        >
                          <Square size={10} aria-hidden="true" /> {t("Cancel")}
                        </button>
                      </>
                    ) : (
                      <>
                        {batch.cancelled ? (
                          <X size={13} className="review-batch-icon" aria-hidden="true" />
                        ) : batch.failed.length > 0 ? (
                          <AlertTriangle
                            size={13}
                            className="review-batch-icon is-warn"
                            aria-hidden="true"
                          />
                        ) : (
                          <Check size={13} className="review-batch-icon is-ok" aria-hidden="true" />
                        )}
                        <span className="review-batch-label">{batchSummaryText(batch)}</span>
                        {batch.failed.length > 0 ? (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm review-batch-retry"
                            onClick={() =>
                              void runExplanationBatch(batch.failed.map((f) => f.symbolId))
                            }
                          >
                            <RefreshCw size={12} aria-hidden="true" /> {t("Retry failed")}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="icon-btn icon-btn--sm review-batch-dismiss"
                          onClick={() => dismissReviewBatch()}
                          title={t("Dismiss")}
                          aria-label={t("Dismiss explanation summary")}
                        >
                          <X size={13} />
                        </button>
                      </>
                    )}
                  </div>
                ) : null}

                <section className="review-sitrep" aria-label={t("Executive sitrep")}>
                  <div className="review-sitrep-head">
                    <div>
                      <div className="section-label">{t("Executive sitrep")}</div>
                      <p className="review-sitrep-sub">
                        {t("Why it changed, blast radius and verification proof before the diff.")}
                      </p>
                    </div>
                    <div className="review-sitrep-badges">
                      {riskCounts.high > 0 ? (
                        <span className="review-risk-pill is-high">
                          {t("High")} {riskCounts.high}
                        </span>
                      ) : null}
                      {riskCounts.medium > 0 ? (
                        <span className="review-risk-pill is-medium">
                          {t("Medium")} {riskCounts.medium}
                        </span>
                      ) : null}
                      {riskCounts.low > 0 ? (
                        <span className="review-risk-pill is-low">
                          {t("Low")} {riskCounts.low}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <div className="review-sitrep-grid">
                    <div className="review-sitrep-item">
                      <div className="review-sitrep-label">{t("Intent")}</div>
                      <p>
                        {purposeText?.trim()
                          ? purposeText.trim().split("\n")[0]
                          : t("Reviewing {n} changed symbols across {f} files.", {
                              n: orderedSymbols.length,
                              f: currentOverview.files.length,
                            })}
                      </p>
                    </div>
                    <div className="review-sitrep-item">
                      <div className="review-sitrep-label">{t("What changed")}</div>
                      <p>
                        {t("{n} symbol(s) · {f} file(s) · +{add} −{del}", {
                          n: orderedSymbols.length,
                          f: currentOverview.files.length,
                          add: currentOverview.files.reduce((sum, f) => sum + (f.additions ?? 0), 0),
                          del: currentOverview.files.reduce((sum, f) => sum + (f.deletions ?? 0), 0),
                        })}
                      </p>
                      {flowGroups.length > 0 ? (
                        <div className="review-sitrep-flows">
                          {flowGroups.slice(0, 4).map((g) => (
                            <button
                              key={g.id}
                              type="button"
                              className="review-flow-chip"
                              onClick={() =>
                                document
                                  .getElementById(`review-flow-${g.id}`)
                                  ?.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "nearest" })
                              }
                              title={t("Jump to {flow}", { flow: t(g.label) })}
                            >
                              {t(g.label)} <span>{g.symbols.length}</span>
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </div>
                    <div className="review-sitrep-item">
                      <div className="review-sitrep-label">{t("Verification proof")}</div>
                      {checksLoading ? (
                        <p className="review-sitrep-muted">
                          <LoaderCircle size={11} className="spin" aria-hidden="true" />{" "}
                          {t("Running deterministic rules…")}
                        </p>
                      ) : checksError ? (
                        <p className="review-sitrep-muted">
                          {t("Checks unavailable: {error}", { error: checksError })}
                        </p>
                      ) : checks ? (
                        <p>
                          {checks.passed
                            ? t("Rules passed")
                            : t("Rules need attention")}{" "}
                          · {t("{passed} passed · {failed} failed · {total} total", {
                            passed: checks.results.filter((r) => r.status === "pass").length,
                            failed: checks.results.filter((r) => r.status === "fail").length,
                            total: checks.results.length,
                          })}
                        </p>
                      ) : (
                        <p className="review-sitrep-muted">{t("No rule results yet")}</p>
                      )}
                      <div className="review-sitrep-proof-actions">
                        <button type="button" className="link-btn" onClick={onOpenRules}>
                          {t("Rules")}
                        </button>
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => {
                            if (!selectedPath) return;
                            setChecksLoading(true);
                            setChecksError(null);
                            void runReviewChecks(selectedPath, effectiveBase || null)
                              .then((r) => setChecks(r ?? null))
                              .catch((e) => setChecksError(errMsg(e)))
                              .finally(() => setChecksLoading(false));
                          }}
                        >
                          {t("Re-run")}
                        </button>
                      </div>
                    </div>
                  </div>
                </section>

                {triageGroups.length > 0 ? (
                  <ReviewTriageQueue
                    groups={triageGroups}
                    activeFocusId={activeFocusId}
                    reviewed={reviewed}
                    onSelect={(id) => {
                      focusFromAll(id);
                      setScrollRequest((prev) => ({
                        kind: "detail",
                        nonce: (prev?.nonce ?? 0) + 1,
                      }));
                    }}
                    onToggleReviewed={toggleReviewed}
                    reviewIdFor={symbolReviewId}
                  />
                ) : null}

                {flowGroups.length > 0 ? (
                  <ReviewSemanticGroups
                    groups={flowGroups}
                    riskMap={riskMap}
                    activeFocusId={activeFocusId}
                    reviewed={reviewed}
                    reviewIdFor={symbolReviewId}
                    onSelect={(id) => {
                      focusFromAll(id);
                      setScrollRequest((prev) => ({
                        kind: "detail",
                        nonce: (prev?.nonce ?? 0) + 1,
                      }));
                    }}
                    onToggleReviewed={toggleReviewed}
                  />
                ) : null}

                <ReviewPrPurpose
                  key={`${selectedWorktree.path}:${lang}:${effectiveBase}`}
                  worktreePath={selectedWorktree.path}
                  base={effectiveBase || currentOverview.base}
                  baseLabel={
                    normalizeGitHubBaseName(effectiveBase || currentOverview.base) ||
                    effectiveBase ||
                    currentOverview.base
                  }
                  branchLabel={branchLabel}
                  files={currentOverview.files}
                  refreshToken={overviewRev}
                  agents={agents}
                  agentsError={agentsError}
                  agentsLoading={agentsLoading}
                  selectedAgent={selectedAgent}
                  onChooseAgent={onChooseAgent}
                  onUpdateSettings={onUpdateSettings}
                  model={model}
                  onOpenPreview={openPreview}
                  onPurposeText={setPurposeText}
                />

                {orderedSymbols.length === 0 ? (
                  <div className="review-empty review-empty--diff">
                    <div className="review-empty-title">{t("No changed symbols detected")}</div>
                    <p className="review-empty-text">
                      {t("This worktree changes files but no indexed symbols were found. Open the changed files below to review them.")}
                    </p>
                  </div>
                ) : (
                  <section
                    className={`review-section review-graph-section${
                      graphCollapsed ? " is-collapsed" : ""
                    }`}
                    aria-label={t("Changed symbols graph")}
                  >
                    <div className="review-graph-bar">
                      <button
                        type="button"
                        className="review-graph-toggle"
                        aria-expanded={!graphCollapsed}
                        aria-controls="review-graph-body"
                        onClick={handleToggleGraph}
                        title={graphCollapsed ? t("Show change map") : t("Hide change map")}
                      >
                        <ChevronDown
                          size={14}
                          className={`review-graph-toggle-chev${graphCollapsed ? " is-collapsed" : ""}`}
                          aria-hidden="true"
                        />
                        <span className="section-label">{t("Change map")}</span>
                      </button>
                      <span className="review-graph-caption">
                        {graphMode === "focus" && focusSymbol
                          ? t("Callers and callees around {name}", {
                              name: focusSymbol.node.name,
                            })
                          : tCount(
                              orderedSymbols.length,
                              "{n} changed symbol by file",
                              "{n} changed symbols by file",
                            )}
                      </span>
                      <div
                        className="seg review-graph-seg"
                        role="group"
                        aria-label={t("Graph scope")}
                      >
                        <button
                          type="button"
                          className={`seg-btn${graphMode === "focus" ? " is-active" : ""}`}
                          aria-pressed={graphMode === "focus"}
                          onClick={() => setGraphMode("focus")}
                        >
                          {t("Focus")}
                        </button>
                        <button
                          type="button"
                          className={`seg-btn${graphMode === "all" ? " is-active" : ""}`}
                          aria-pressed={graphMode === "all"}
                          onClick={() => setGraphMode("all")}
                        >
                          {t("All changes")}
                        </button>
                      </div>
                      <button
                        type="button"
                        className="icon-btn review-expand-btn"
                        onClick={() => setGraphExpanded(true)}
                        title={t("Expand graph to full page")}
                        aria-label={t("Expand graph")}
                      >
                        <Maximize2 size={15} aria-hidden="true" />
                      </button>
                    </div>
                    <div id="review-graph-body" hidden={graphCollapsed}>
                      {!graphCollapsed ? (
                        <>
                          <div className="review-graph">
                            {activeLayout ? (
                              <FlowViewport
                                contentWidth={activeLayout.width}
                                contentHeight={activeLayout.height}
                                fitKey={fitKey}
                                fitTarget={activeLayout.bounds}
                                fitTargetKey={fitTargetKey}
                                fitMinScale={fitMinScale}
                                ariaLabel={graphAriaLabel}
                              >
                                <ReviewGraph
                                  layout={activeLayout}
                                  onOpenNeighbor={onOpenSymbol}
                                  onFocusSymbol={focusFromAll}
                                  explainedIds={explainedIds}
                                  onSeeAllChanges={() => setGraphMode("all")}
                                  riskById={riskMap}
                                />
                              </FlowViewport>
                            ) : null}
                          </div>
                          <p className="review-graph-hint">
                            {t("Drag to pan · scroll to zoom ·")}{" "}
                            {graphMode === "all"
                              ? t("click a changed symbol to focus its change")
                              : t("click a neighbor to open it in Symbol view")}
                          </p>
                        </>
                      ) : null}
                    </div>
                  </section>
                )}

                {focusSymbol ? (
                  <>
                    <div className="review-stepper-row">
                      <span className="review-stepper-caption">{t("Changed symbol")}</span>
                      <div
                        className="review-stepper"
                        role="group"
                        aria-label={t("Changed symbols")}
                      >
                        <button
                          type="button"
                          className="review-stepper-btn"
                          onClick={() => stepFocus(-1)}
                          disabled={orderedSymbols.length <= 1}
                          aria-label={t("Previous changed symbol")}
                          title={t("Previous changed symbol (wraps)")}
                        >
                          <ChevronLeft size={14} aria-hidden="true" />
                        </button>
                        <span className="review-stepper-label" aria-live="polite">
                          {t("{current} of {total}", {
                            current: Math.max(focusIdx, 0) + 1,
                            total: orderedSymbols.length,
                          })}
                        </span>
                        <button
                          type="button"
                          className="review-stepper-btn"
                          onClick={() => stepFocus(1)}
                          disabled={orderedSymbols.length <= 1}
                          aria-label={t("Next changed symbol")}
                          title={t("Next changed symbol (wraps)")}
                        >
                          <ChevronRight size={14} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                    <div ref={detailAnchorRef} className="review-detail-anchor">
                      <ReviewDetail
                        worktreePath={selectedWorktree.path}
                        baseBranch={effectiveBase || null}
                        symbol={focusSymbol}
                        reviewed={reviewed.has(symbolReviewId(focusSymbol.node.id))}
                        onToggleReviewed={() => toggleReviewed(symbolReviewId(focusSymbol.node.id))}
                        onOpenSymbol={onOpenSymbol}
                        onOpenInGraph={onOpenInGraph}
                        onOpenPreview={openPreview}
                        note={notes[symbolReviewId(focusSymbol.node.id)] ?? ""}
                        onSaveNote={(next) => handleSaveNote(symbolReviewId(focusSymbol.node.id), next)}
                        risk={riskMap.get(focusSymbol.node.id) ?? null}
                        onSendFix={
                          selectedAgent
                            ? (noteText) => void handleSendFix(focusSymbol, noteText)
                            : undefined
                        }
                        fixSending={fixSendingId === focusSymbol.node.id}
                        liveRecord={liveForFocus}
                        onRecord={handleAnnotationKnown}
                        agents={agents}
                        agentsLoading={agentsLoading}
                        agentsError={agentsError}
                        selectedAgent={selectedAgent}
                        onChooseAgent={onChooseAgent}
                        onUpdateSettings={onUpdateSettings}
                        model={model}
                        refreshTick={refreshTick}
                        flash={detailFlash > 0}
                      />
                    </div>
                  </>
                ) : null}

                {otherFiles.length > 0 ? (
                  <section className="review-other-section" aria-labelledby="review-other-heading">
                    <div className="review-section-head">
                      <div className="review-section-copy">
                        <div className="section-label" id="review-other-heading">
                          {t("Other changed files")}
                        </div>
                        <p className="review-section-sub">
                          {t("Files with changes but no indexed symbols — open them to review.")}
                        </p>
                      </div>
                    </div>
                    <ul className="review-other-list">
                      {otherFiles.map((file) => {
                        const itemId = fileReviewId(file.path);
                        const isReviewed = reviewed.has(itemId);
                        const flashing = otherFlash?.path === file.path;
                        return (
                          <li
                            key={file.path}
                            ref={(el) => {
                              if (el) otherRowRefs.current.set(file.path, el);
                              else otherRowRefs.current.delete(file.path);
                            }}
                            className={`review-other-row${isReviewed ? " is-reviewed" : ""}${
                              flashing ? " is-flash" : ""
                            }`}
                          >
                            <button
                              type="button"
                              role="checkbox"
                              aria-checked={isReviewed}
                              aria-label={
                                isReviewed
                                  ? t("Mark {path} as not reviewed", { path: file.path })
                                  : t("Mark {path} as reviewed", { path: file.path })
                              }
                              className={`review-check${isReviewed ? " is-checked" : ""}`}
                              onClick={() => toggleReviewed(itemId)}
                              title={
                                isReviewed
                                  ? t("Reviewed — click to unmark")
                                  : t("Mark as reviewed")
                              }
                            >
                              {isReviewed ? <Check size={12} strokeWidth={2.5} /> : null}
                            </button>
                            <button
                              type="button"
                              className="review-other-main"
                              onClick={() => openPreview(file.path)}
                              title={t("Preview {path}", { path: file.path })}
                            >
                              <span
                                className={`review-status is-${file.status}`}
                                title={statusWord(file.status)}
                                aria-label={statusWord(file.status)}
                              >
                                {statusLetter(file.status)}
                              </span>
                              <PathText
                                path={file.path}
                                maxDirChars={46}
                                className="review-other-path"
                              />
                            </button>
                            <span
                              className="review-stats review-other-stats"
                              aria-label={t("{added} added, {deleted} deleted", {
                                added: file.additions,
                                deleted: file.deletions,
                              })}
                            >
                              <span className="review-add">+{file.additions}</span>{" "}
                              <span className="review-del">−{file.deletions}</span>
                            </span>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm review-open-btn"
                              onClick={() => openPreview(file.path)}
                              title={t("Open {path} in the file preview", {
                                path: file.path,
                              })}
                            >
                              <FileCode size={12} aria-hidden="true" /> {t("Open file")}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ) : null}
              </>
              )
            ) : (
              <div className="review-overview-loading" role="status" aria-live="polite">
                <div className="review-loading-row">
                  <LoaderCircle size={15} className="spin" aria-hidden="true" />
                  <span>{t("Reading changes in this worktree…")}</span>
                </div>
                <p className="review-loading-sub">
                  {t("Indexing the worktree and comparing its symbols with the base branch. This can take a few seconds.")}
                </p>
                <div className="review-loading-skel" aria-hidden="true">
                  <span className="skel skel-line" style={{ width: "42%", height: 10 }} />
                  <span className="skel skel-line" style={{ width: "88%", height: 10 }} />
                  <span className="skel skel-line" style={{ width: "64%", height: 10 }} />
                </div>
              </div>
            )}
          </>
        )}

        {createPrOpen && currentOverview && selectedWorktree ? (
          <ReviewCreatePr
            worktree={selectedWorktree}
            overview={currentOverview}
            baseBranch={effectiveBase || currentOverview.base}
            symbols={orderedSymbols}
            changeCounts={changeCounts}
            reviewedCount={reviewedCount}
            reviewedTotal={reviewItems.length}
            notes={noteEntries}
            purposeText={purposeText}
            agents={agents}
            agentsError={agentsError}
            selectedAgent={selectedAgent}
            model={model}
            onClose={() => setCreatePrOpen(false)}
            onOpenRules={() => {
              setCreatePrOpen(false);
              onOpenRules();
            }}
            onDone={() => {
              setCreatePrOpen(false);
              invalidateReviewOverviewCache(selectedWorktree.path);
              setOverview(null);
              reload();
            }}
          />
        ) : null}
      </div>

      {newWorktreeOpen ? (
        <ReviewNewWorktree
          branchSourcePath={mainWorktreePath}
          onClose={() => setNewWorktreeOpen(false)}
          onCreated={handleWorktreeCreated}
        />
      ) : null}

      {submitReviewOpen && matchingPr && selectedWorktree ? (
        <ReviewSubmitDialog
          worktreePath={selectedWorktree.path}
          pr={matchingPr}
          onClose={() => setSubmitReviewOpen(false)}
          onSubmitted={handleReviewSubmitted}
        />
      ) : null}

      {graphExpanded && currentOverview && activeLayout && selectedWorktree && focusSymbol ? (
        <ReviewGraphFullscreen
          branch={branchLabel}
          head={selectedWorktree.head}
          base={currentOverview.base}
          graphMode={graphMode}
          onGraphModeChange={setGraphMode}
          layout={activeLayout}
          fitKey={fitKey}
          fitTargetKey={fitTargetKey}
          fitMinScale={fitMinScale}
          ariaLabel={graphAriaLabel}
          focusSymbol={focusSymbol}
          focusIndex={focusIdx}
          symbolCount={orderedSymbols.length}
          focusReviewed={reviewed.has(symbolReviewId(focusSymbol.node.id))}
          onStepFocus={stepFocus}
          onOpenNeighbor={onOpenSymbol}
          onFocusSymbol={focusFromAll}
          onSeeAllChanges={() => setGraphMode("all")}
          explainedIds={explainedIds}
          onToggleReviewed={() => toggleReviewed(symbolReviewId(focusSymbol.node.id))}
          onExplainFocused={() => {
            if (batchRunning || !focusSymbol) return;
            void runExplanationBatch([focusSymbol.node.id]);
          }}
          batchRunning={batchRunning}
          hasAgent={Boolean(selectedAgent)}
          onOpenPreview={openPreview}
          onClose={closeFullscreen}
          suspendEsc={Boolean(preview || createPrOpen || submitReviewOpen)}
        />
      ) : null}

      {preview ? (
        <ReviewFilePreview
          worktreePath={selectedPath ?? ""}
          target={preview}
          onClose={() => setPreview(null)}
        />
      ) : null}
    </div>
  );
}
