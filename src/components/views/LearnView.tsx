import { useEffect, useMemo, useRef, useState } from "react";
import { getCallFlow, getEntryPoints, getLearnGraph, getReviewOverview, getStats, listWorktrees } from "../../lib/ipc";
import { errMsg } from "../../lib/format";
import { LEARN_LABS, buildLearnLabs } from "../../lib/learnLabs";
import { buildLiveLabGraph } from "../../lib/learnDemos";
import {
  ROADMAP_STEP_IDS,
  getLearnItem,
  getLearnLevel,
  getLevelOfItem,
  nextItemInLevel,
  type RoadmapStepId,
} from "../../lib/learnPlan";
import {
  MAX_CUSTOM_MODULES_COUNT,
  clearLabDraft,
  customLabId,
  loadCustomDone,
  loadCustomModules,
  loadLabProgress,
  loadRoadmapState,
  saveCustomDone,
  saveCustomModules,
  saveLabProgress,
  saveRoadmapState,
  type CustomLearnModule,
  type LabProgressMap,
  type RoadmapState,
} from "../../lib/learnProgress";
import { useI18n } from "../../i18n";
import type {
  CallFlowPayload,
  EntryPointsPayload,
  GraphStats,
  LearnGraphPayload,
} from "../../types/wire";
import type { ViewId } from "../../types/ui";
import { CustomModuleDetail } from "../learn/CustomModuleDetail";
import { ExtendComposer } from "../learn/ExtendComposer";
import { LabDetail } from "../learn/LabDetail";
import { LearnHome } from "../learn/LearnHome";
import { LevelPage } from "../learn/LevelPage";
import { StepDetail } from "../learn/StepDetail";
import type { ReviewDemoState } from "../learn/RoadmapDemos";

export interface LearnViewProps {
  projectName: string;
  projectRoot: string;
  refreshTick: number;
  anyAgent: boolean;
  onOpenView: (view: ViewId) => void;
  onOpenNode: (id: string) => void;
}

type LearnRoute =
  | { view: "home" }
  | { view: "level"; levelId: number }
  | { view: "item"; itemId: string; fromLevel?: number };

export function LearnView({
  projectName,
  projectRoot,
  refreshTick,
  anyAgent,
  onOpenView,
  onOpenNode,
}: LearnViewProps) {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [route, setRoute] = useState<LearnRoute>({ view: "home" });

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = 0;
  }, [route]);

  // ----- Roadmap progress (per project) -----
  const [rm, setRm] = useState<RoadmapState>(() =>
    loadRoadmapState(projectRoot, ROADMAP_STEP_IDS, ROADMAP_STEP_IDS[0]),
  );
  const rmRef = useRef(rm);
  rmRef.current = rm;
  useEffect(() => {
    const loaded = loadRoadmapState(projectRoot, ROADMAP_STEP_IDS, ROADMAP_STEP_IDS[0]);
    rmRef.current = loaded;
    setRm(loaded);
  }, [projectRoot]);

  const persistRm = (next: RoadmapState) => {
    rmRef.current = next;
    setRm(next);
    saveRoadmapState(projectRoot, next);
  };

  // ----- Lab progress (shared across projects) -----
  const [labProgress, setLabProgress] = useState<LabProgressMap>(() => loadLabProgress());
  useEffect(() => {
    saveLabProgress(labProgress);
  }, [labProgress]);

  const markLabInProgress = (labId: string) => {
    setLabProgress((prev) => {
      if (prev[labId] === "in_progress" || prev[labId] === "passed") return prev;
      return { ...prev, [labId]: "in_progress" };
    });
  };

  const markLabPassed = (labId: string) => {
    setLabProgress((prev) => (prev[labId] === "passed" ? prev : { ...prev, [labId]: "passed" }));
  };

  // ----- Agent-made custom lessons (per project) + lesson done flags -----
  const [customModules, setCustomModules] = useState<CustomLearnModule[]>(() =>
    loadCustomModules(projectRoot),
  );
  useEffect(() => {
    setCustomModules(loadCustomModules(projectRoot));
  }, [projectRoot]);
  const [customDone, setCustomDone] = useState<string[]>(() => loadCustomDone());
  const [composerOpen, setComposerOpen] = useState(false);

  const persistCustomModules = (next: CustomLearnModule[]) => {
    setCustomModules(next);
    saveCustomModules(projectRoot, next);
  };

  const handleModuleCreated = (module: CustomLearnModule) => {
    const next = [module, ...customModules].slice(0, MAX_CUSTOM_MODULES_COUNT);
    persistCustomModules(next);
    setComposerOpen(false);
    setRoute({ view: "item", itemId: module.id });
  };

  const deleteCustomModule = (moduleId: string) => {
    persistCustomModules(customModules.filter((module) => module.id !== moduleId));
    const labId = customLabId(moduleId);
    clearLabDraft(labId);
    setLabProgress((prev) => {
      if (!(labId in prev)) return prev;
      const next = { ...prev };
      delete next[labId];
      return next;
    });
    if (customDone.includes(moduleId)) {
      const next = customDone.filter((id) => id !== moduleId);
      setCustomDone(next);
      saveCustomDone(next);
    }
    openHome();
  };

  const toggleLessonDone = (moduleId: string) => {
    const next = customDone.includes(moduleId)
      ? customDone.filter((id) => id !== moduleId)
      : [...customDone, moduleId];
    setCustomDone(next);
    saveCustomDone(next);
  };

  // ----- Project data for the Explore demos -----
  const [stats, setStats] = useState<GraphStats | null>(null);
  const [entries, setEntries] = useState<EntryPointsPayload | null>(null);
  const [flow, setFlow] = useState<CallFlowPayload | null>(null);
  const [learnPayload, setLearnPayload] = useState<LearnGraphPayload | null>(null);
  const [reviewDemo, setReviewDemo] = useState<ReviewDemoState>({
    loading: true,
    error: null,
    live: null,
  });
  const [dataLoading, setDataLoading] = useState(true);
  const [dataError, setDataError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const seqRef = useRef(0);
  const reviewSeqRef = useRef(0);
  const rootRef = useRef(projectRoot);

  const liveGraph = useMemo(() => buildLiveLabGraph(learnPayload), [learnPayload]);
  const liveLabs = useMemo(() => buildLearnLabs(liveGraph), [liveGraph]);

  useEffect(() => {
    const seq = ++seqRef.current;
    let cancelled = false;
    if (rootRef.current !== projectRoot) {
      rootRef.current = projectRoot;
      setStats(null);
      setEntries(null);
      setFlow(null);
      setLearnPayload(null);
    }
    setDataLoading(true);
    setDataError(null);
    Promise.allSettled([getStats(), getEntryPoints(5), getLearnGraph(6)]).then(
      async ([statsRes, entriesRes, learnRes]) => {
      if (cancelled || seqRef.current !== seq) return;
      if (statsRes.status === "fulfilled") setStats(statsRes.value ?? null);
      let nextEntries: EntryPointsPayload | null = null;
      if (entriesRes.status === "fulfilled") {
        nextEntries = entriesRes.value ?? { topLevel: [], tests: [], hubs: [] };
        setEntries(nextEntries);
      }
      if (learnRes.status === "fulfilled") {
        setLearnPayload(learnRes.value ?? null);
      } else {
        setLearnPayload(null);
      }
      const failure =
        entriesRes.status === "rejected"
          ? entriesRes.reason
          : statsRes.status === "rejected"
            ? statsRes.reason
            : learnRes.status === "rejected"
              ? learnRes.reason
              : null;
      if (failure !== null) setDataError(errMsg(failure));
      const entry = nextEntries
        ? (nextEntries.topLevel[0] ?? nextEntries.tests[0] ?? null)
        : null;
      if (entry) {
        try {
          const flowPayload = await getCallFlow(entry.node.id, 3);
          if (!cancelled && seqRef.current === seq) setFlow(flowPayload ?? null);
        } catch {
          if (!cancelled && seqRef.current === seq) setFlow(null);
        }
      } else if (nextEntries) {
        setFlow(null);
      }
      if (!cancelled && seqRef.current === seq) setDataLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [projectRoot, refreshTick, nonce]);

  // Real worktree changes for the Review step (first linked worktree with changes).
  useEffect(() => {
    const seq = ++reviewSeqRef.current;
    let cancelled = false;
    setReviewDemo({ loading: true, error: null, live: null });
    listWorktrees()
      .then(async (worktrees) => {
        if (cancelled || seq !== reviewSeqRef.current) return;
        const linked = (worktrees ?? []).filter((worktree) => !worktree.isMain);
        const candidate =
          linked.find((worktree) => worktree.dirtyFiles > 0) ?? linked[0] ?? null;
        if (!candidate) {
          setReviewDemo({ loading: false, error: null, live: null });
          return;
        }
        const overview = await getReviewOverview(candidate.path);
        if (cancelled || seq !== reviewSeqRef.current) return;
        setReviewDemo({
          loading: false,
          error: null,
          live: {
            base: overview.base,
            branch: candidate.branch,
            worktreePath: candidate.path,
            overview,
          },
        });
      })
      .catch((e) => {
        if (cancelled || seq !== reviewSeqRef.current) return;
        setReviewDemo({ loading: false, error: errMsg(e), live: null });
      });
    return () => {
      cancelled = true;
    };
  }, [projectRoot, refreshTick]);

  // ----- Navigation -----
  const openHome = () => setRoute({ view: "home" });
  const openLevel = (levelId: number) => setRoute({ view: "level", levelId });
  const openItem = (itemId: string, fromLevel?: number) => {
    const item = getLearnItem(itemId);
    if (!item) return;
    const current = rmRef.current;
    if (item.kind === "explore" && item.stepId && current.currentId !== item.stepId) {
      persistRm({ ...current, currentId: item.stepId });
    }
    setRoute({ view: "item", itemId, fromLevel });
  };
  const backFromItem = (fromLevel?: number) => {
    if (fromLevel) openLevel(fromLevel);
    else openHome();
  };

  const markStepDone = (stepId: RoadmapStepId) => {
    const current = rmRef.current;
    const done = current.done.includes(stepId) ? current.done : [...current.done, stepId];
    persistRm({ done, currentId: stepId });
  };

  const markStepNotDone = (stepId: RoadmapStepId) => {
    const current = rmRef.current;
    persistRm({ done: current.done.filter((id) => id !== stepId), currentId: stepId });
  };

  const homeView = (
    <>
      <header className="learn-header">
        <div className="eyebrow">{t("Learn")}</div>
        <h1 className="learn-title">{t("A calm way into this codebase")}</h1>
        <p className="learn-lead">
          {t("A short path through {project} — ten small items in three levels.", {
            project: projectName,
          })}
        </p>
      </header>
      <LearnHome
        projectRoot={projectRoot}
        roadmap={rm}
        labProgress={labProgress}
        customModules={customModules}
        customDone={customDone}
        onOpenItem={(itemId, fromLevel) => openItem(itemId, fromLevel)}
        onOpenLevel={openLevel}
        onOpenCustom={(moduleId) => setRoute({ view: "item", itemId: moduleId })}
        onOpenComposer={() => setComposerOpen(true)}
      />
    </>
  );

  let content = homeView;

  if (route.view === "level") {
    const level = getLearnLevel(route.levelId);
    if (level) {
      content = (
        <LevelPage
          level={level}
          roadmap={rm}
          labProgress={labProgress}
          onBack={openHome}
          onOpenItem={(itemId) => openItem(itemId, level.id)}
          onOpenLevel={openLevel}
          onOpenMap={openHome}
        />
      );
    }
  } else if (route.view === "item") {
    const item = getLearnItem(route.itemId);
    if (item) {
      const level = getLevelOfItem(item.id);
      const levelId = level?.id ?? item.level;
      const backLabel = route.fromLevel
        ? t("Back to Level {n}", { n: route.fromLevel })
        : t("Back to map");
      const nextInLevel = nextItemInLevel(item.id);

      if (item.kind === "explore" && item.stepId) {
        content = (
          <StepDetail
            stepId={item.stepId}
            done={rm.done.includes(item.stepId)}
            projectName={projectName}
            anyAgent={anyAgent}
            stats={stats}
            entries={entries}
            flow={flow}
            liveGraph={learnPayload}
            reviewDemo={reviewDemo}
            loading={dataLoading}
            error={dataError}
            onRetry={() => setNonce((n) => n + 1)}
            backLabel={backLabel}
            onBack={() => backFromItem(route.fromLevel)}
            onOpenView={onOpenView}
            onOpenNode={onOpenNode}
            onMarkDone={() => {
              markStepDone(item.stepId as RoadmapStepId);
              if (nextInLevel) openItem(nextInLevel.id, route.fromLevel);
              else openLevel(levelId);
            }}
            onMarkNotDone={() => markStepNotDone(item.stepId as RoadmapStepId)}
            onNext={() => {
              if (nextInLevel) openItem(nextInLevel.id, route.fromLevel);
              else openLevel(levelId);
            }}
            nextText={nextInLevel ? t("Next item →") : t("Back to level")}
          />
        );
      } else {
        const lab = liveLabs.find((entry) => entry.id === (item.labId ?? item.id));
        if (lab) {
          content = (
            <LabDetail
              key={lab.id}
              lab={lab}
              status={labProgress[lab.id]}
              levelId={levelId}
              backLabel={backLabel}
              onBack={() => backFromItem(route.fromLevel)}
              nextItem={
                nextInLevel ? { id: nextInLevel.id, title: nextInLevel.title } : null
              }
              onOpenNext={() => {
                if (nextInLevel) openItem(nextInLevel.id, route.fromLevel);
                else openLevel(levelId);
              }}
              onOpenLevel={() => openLevel(levelId)}
              onEdit={markLabInProgress}
              onPassed={markLabPassed}
              liveGraph={liveGraph}
              projectName={projectName}
            />
          );
        }
      }
    } else {
      const custom = customModules.find((module) => module.id === route.itemId);
      if (custom) {
        content = (
          <CustomModuleDetail
            key={custom.id}
            module={custom}
            labStatus={labProgress[customLabId(custom.id)]}
            lessonDone={customDone.includes(custom.id)}
            onBack={openHome}
            onEditLab={markLabInProgress}
            onPassedLab={markLabPassed}
            onToggleLessonDone={() => toggleLessonDone(custom.id)}
            onDelete={() => deleteCustomModule(custom.id)}
          />
        );
      }
    }
  }

  const existingTitles = [
    ...LEARN_LABS.map((lab) => lab.title),
    ...customModules.map((module) => module.title),
  ];

  return (
    <>
      <div className="learn-view" ref={scrollRef}>
        <div className="learn-inner">{content}</div>
      </div>
      <ExtendComposer
        open={composerOpen}
        existingTitles={existingTitles}
        anyAgent={anyAgent}
        onClose={() => setComposerOpen(false)}
        onCreated={handleModuleCreated}
      />
    </>
  );
}
