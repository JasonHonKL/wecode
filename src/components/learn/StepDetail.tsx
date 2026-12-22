import type { ReactNode } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  Eye,
  List,
  Map as MapIcon,
  Route,
  Sparkles,
  Users,
} from "lucide-react";
import { getLearnItem, getLevelOfItem, getStepMeta, type RoadmapStepId } from "../../lib/learnPlan";
import type { AgentTeamSnapshot } from "../../lib/learnCourse";
import { useI18n } from "../../i18n";
import type {
  AgentId,
  CallFlowPayload,
  EntryPointsPayload,
  GraphStats,
  LearnGraphPayload,
  MapPayload,
  NodeRef,
  OpenPullRequest,
} from "../../types/wire";
import type { ViewId } from "../../types/ui";
import { AgentsTeam } from "./AgentsTeam";
import {
  BriefDemo,
  FlowDemo,
  HubDemo,
  ReviewDemo,
  ShapeDemo,
  StatsChips,
  type ReviewDemoState,
} from "./RoadmapDemos";
import { InlineText } from "./InlineText";

const STEP_GOALS: Record<RoadmapStepId, string> = {
  shape: "Here is {project} — just boxes and the lines between them.",
  start: "Programs begin at an entry file, then call outward from there.",
  hubs: "These symbols are used everywhere — the best places to start reading.",
  symbol: "Read a real symbol from {project} — its source, callers, callees and brief.",
  review: "See what changed in {project} — and why — one symbol at a time.",
  agents: "Hand small tasks to agents, then review their work in {project}.",
};

const STEP_MORE: Record<RoadmapStepId, string> = {
  shape:
    "A symbol is any named thing: a function, class or variable. Edges show how they connect.",
  start:
    "Flow shows calls left → right. Reading from an entry beats opening a random file.",
  hubs: "Symbols others rely on affect the most behaviour when edited. Read them carefully first.",
  symbol:
    "The source excerpt, callers and callees come straight from this project's graph. Briefs cover purpose, inputs, outputs, steps and risks — ask follow-ups any time.",
  review:
    "Pick a changed symbol to focus the graph, then Explain this change. Expand to full page for more room; no agent is needed for diffs or checks.",
  agents:
    "Talk to the Manager to split a task into pieces, spawn workers in their own worktrees, then Run checks and Create PR with your rules.",
};

export interface StepDetailProps {
  stepId: RoadmapStepId;
  done: boolean;
  projectName: string;
  anyAgent: boolean;
  stats: GraphStats | null;
  entries: EntryPointsPayload | null;
  flow: CallFlowPayload | null;
  liveGraph: LearnGraphPayload | null;
  map: MapPayload | null;
  reviewDemo: ReviewDemoState;
  openPrs: OpenPullRequest[];
  prsLoading: boolean;
  prsError: string | null;
  onRefreshPrs: () => void;
  team: AgentTeamSnapshot;
  preferredAgentId: AgentId | null;
  onRefreshTeam: () => void;
  refreshTick?: number;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  backLabel: string;
  onBack: () => void;
  onOpenView: (view: ViewId) => void;
  onOpenNode: (id: string) => void;
  /** Marks the step done and moves on (next item in the level, or the level page). */
  onMarkDone: () => void;
  onMarkNotDone: () => void;
  /** For completed steps: move to the next item or back to the level page. */
  onNext: () => void;
  nextText: string;
}

export function StepDetail({
  stepId,
  done,
  projectName,
  anyAgent,
  stats,
  entries,
  flow,
  liveGraph,
  map,
  reviewDemo,
  openPrs,
  prsLoading,
  prsError,
  onRefreshPrs,
  team,
  preferredAgentId,
  onRefreshTeam,
  refreshTick = 0,
  loading,
  error,
  onRetry,
  backLabel,
  onBack,
  onOpenView,
  onOpenNode,
  onMarkDone,
  onMarkNotDone,
  onNext,
  nextText,
}: StepDetailProps) {
  const { t } = useI18n();
  const meta = getStepMeta(stepId);
  const item = getLearnItem(stepId);
  const level = getLevelOfItem(stepId);
  const topHub = entries?.hubs?.[0] ?? null;
  const briefSymbol = topHub?.node ?? liveGraph?.nodes?.[0] ?? flow?.root ?? null;

  const candidates: NodeRef[] = [];
  const seenCandidates = new Set<string>();
  const addCandidate = (node: NodeRef | null | undefined) => {
    if (!node || !node.id || seenCandidates.has(node.id)) return;
    seenCandidates.add(node.id);
    candidates.push(node);
  };
  for (const hub of entries?.hubs ?? []) {
    addCandidate(hub.node);
    if (candidates.length >= 5) break;
  }
  addCandidate(flow?.root ?? null);
  for (const node of liveGraph?.nodes ?? []) addCandidate(node);
  for (const itemNode of flow?.nodes ?? []) addCandidate(itemNode.node);
  const symbolCandidates = candidates.slice(0, 6);

  let demo: ReactNode = null;
  let actions: ReactNode = null;
  let notes: ReactNode = null;

  switch (stepId) {
    case "shape":
      demo = (
        <>
          <ShapeDemo
            flow={flow}
            live={liveGraph}
            map={map}
            projectName={projectName}
            loading={loading}
            onOpenNode={onOpenNode}
            onOpenMap={() => onOpenView("map")}
          />
          <StatsChips stats={stats} loading={loading} />
        </>
      );
      actions = (
        <>
          <button type="button" className="btn btn-ghost" onClick={() => onOpenView("map")}>
            <MapIcon size={14} aria-hidden="true" /> {t("Open the map")}
          </button>
          <button type="button" className="btn btn-quiet" onClick={() => onOpenView("entries")}>
            <List size={14} aria-hidden="true" /> {t("Check the entries")}
          </button>
        </>
      );
      break;
    case "start":
      demo = (
        <FlowDemo
          flow={flow}
          live={liveGraph}
          entries={entries}
          projectName={projectName}
          loading={loading}
          onOpenNode={onOpenNode}
        />
      );
      actions = (
        <>
          <button type="button" className="btn btn-ghost" onClick={() => onOpenView("flow")}>
            <Route size={14} aria-hidden="true" /> {t("Follow a flow")}
          </button>
          <button type="button" className="btn btn-quiet" onClick={() => onOpenView("entries")}>
            <List size={14} aria-hidden="true" /> {t("Check the entries")}
          </button>
        </>
      );
      break;
    case "hubs":
      demo = (
        <HubDemo
          hubs={entries?.hubs?.slice(0, 3) ?? []}
          loading={loading}
          projectName={projectName}
          onOpenNode={onOpenNode}
        />
      );
      actions = (
        <>
          {topHub ? (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => onOpenNode(topHub.node.id)}
            >
              <Sparkles size={14} aria-hidden="true" /> {t("Open the top hub")}
            </button>
          ) : null}
          <button type="button" className="btn btn-quiet" onClick={() => onOpenView("entries")}>
            <List size={14} aria-hidden="true" /> {t("Check the entries")}
          </button>
        </>
      );
      break;
    case "symbol":
      demo = (
        <BriefDemo
          symbol={briefSymbol}
          candidates={symbolCandidates}
          loading={loading}
          anyAgent={anyAgent}
          projectName={projectName}
          refreshTick={refreshTick}
          onOpenNode={onOpenNode}
        />
      );
      notes = !anyAgent ? (
        <p className="learn-note">
          {t("Explanations need an agent CLI — exploring works without one.")}
        </p>
      ) : null;
      actions = (
        <>
          {topHub ? (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => onOpenNode(topHub.node.id)}
            >
              <Sparkles size={14} aria-hidden="true" /> {t("Open the top hub")}
            </button>
          ) : (
            <button type="button" className="btn btn-ghost" onClick={() => onOpenView("map")}>
              <MapIcon size={14} aria-hidden="true" /> {t("Open the map")}
            </button>
          )}
          <button type="button" className="btn btn-quiet" onClick={() => onOpenView("entries")}>
            <List size={14} aria-hidden="true" /> {t("Check the entries")}
          </button>
        </>
      );
      break;
    case "review":
      demo = (
        <ReviewDemo
          state={reviewDemo}
          projectName={projectName}
          prs={openPrs}
          prsLoading={prsLoading}
          prsError={prsError}
          onRetryPrs={onRefreshPrs}
          onOpenView={onOpenView}
        />
      );
      actions = (
        <button type="button" className="btn btn-ghost" onClick={() => onOpenView("review")}>
          <Eye size={14} aria-hidden="true" /> {t("Open Review")}
        </button>
      );
      break;
    case "agents":
      demo = (
        <AgentsTeam
          snapshot={team}
          preferredAgentId={preferredAgentId}
          onRefresh={onRefreshTeam}
          onOpenView={onOpenView}
        />
      );
      actions = (
        <>
          <button type="button" className="btn btn-ghost" onClick={() => onOpenView("agents")}>
            <Users size={14} aria-hidden="true" /> {t("Open Agents")}
          </button>
          <button type="button" className="btn btn-quiet" onClick={() => onOpenView("rules")}>
            <List size={14} aria-hidden="true" /> {t("Set agent rules")}
          </button>
        </>
      );
      break;
  }

  return (
    <div className="learn-detail learn-step-detail">
      <button type="button" className="learn-back" onClick={onBack}>
        <ArrowLeft size={14} aria-hidden="true" /> {backLabel}
      </button>

      <div className="learn-detail-head">
        <div className="eyebrow">
          {t("Explore")}
          {level ? ` · ${t("Level {n}", { n: level.id })}` : ""}
          {item ? ` · ${t("~{n} min", { n: item.minutes })}` : ""}
        </div>
        <h1 className="learn-detail-title">{t(meta.title)}</h1>
        <p className="learn-detail-goal">
          <InlineText text={t(STEP_GOALS[stepId], { project: projectName })} />
        </p>
      </div>

      {error ? (
        <div className="banner banner--error learn-detail-error" role="alert">
          <AlertTriangle size={14} aria-hidden="true" />
          <span className="banner-grow">
            {t("Couldn’t load project data: {error}", { error })}
          </span>
          <button type="button" className="link-btn" onClick={onRetry}>
            {t("Retry")}
          </button>
        </div>
      ) : null}

      {demo}

      {notes}

      {actions ? <div className="learn-actions">{actions}</div> : null}

      <details className="learn-more">
        <summary>{t("More details")}</summary>
        <p>
          <InlineText text={t(STEP_MORE[stepId])} />
        </p>
      </details>

      <div className="learn-detail-foot">
        {done ? (
          <>
            <span className="learn-step-done-note">
              <Check size={13} aria-hidden="true" /> {t("Done ✓")}
            </span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={onNext}>
              {nextText} <ArrowRight size={12} aria-hidden="true" />
            </button>
            <button type="button" className="btn btn-quiet btn-sm" onClick={onMarkNotDone}>
              {t("Mark as not done")}
            </button>
          </>
        ) : (
          <button type="button" className="btn btn-primary btn-lg" onClick={onMarkDone}>
            {t("Mark done & next item →")}
          </button>
        )}
      </div>
    </div>
  );
}
