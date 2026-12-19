import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronRight,
  Eye,
  List,
  Map as MapIcon,
  Route,
  RotateCcw,
  Sparkles,
  Users,
} from "lucide-react";
import { getEntryPoints, getStats } from "../../lib/ipc";
import { dependentsLabel, entryFileMeta, rootKindLabel } from "../../lib/entries";
import { basename, errMsg, formatNumber, kindLabel, shortenPath } from "../../lib/format";
import {
  loadRoadmapState,
  saveRoadmapState,
  type RoadmapState,
} from "../../lib/learnProgress";
import { useI18n } from "../../i18n";
import type {
  EntryHub,
  EntryPointFile,
  EntryPointsPayload,
  GraphStats,
} from "../../types/wire";
import type { ViewId } from "../../types/ui";
import { KindGlyph } from "../KindGlyph";
import { InlineText } from "./InlineText";

export interface RoadmapPanelProps {
  projectName: string;
  projectRoot: string;
  refreshTick: number;
  anyAgent: boolean;
  onOpenView: (view: ViewId) => void;
  onOpenNode: (id: string) => void;
  onStartExercises: () => void;
}

type StepId = "shape" | "start" | "hubs" | "symbol" | "review" | "agents";

const STEP_META: { id: StepId; minutes: number }[] = [
  { id: "shape", minutes: 1 },
  { id: "start", minutes: 2 },
  { id: "hubs", minutes: 2 },
  { id: "symbol", minutes: 3 },
  { id: "review", minutes: 2 },
  { id: "agents", minutes: 2 },
];

const STEP_IDS: StepId[] = STEP_META.map((step) => step.id);
const TOTAL_MINUTES = STEP_META.reduce((sum, step) => sum + step.minutes, 0);

const STEP_TITLES: Record<StepId, string> = {
  shape: "See the shape of the project",
  start: "Start where the program starts",
  hubs: "Meet the hubs everyone depends on",
  symbol: "Understand one symbol deeply",
  review: "Read a change like a reviewer",
  agents: "Let the agents help",
};

type EntryRow = EntryPointFile & { isTest: boolean };

function DataSkeleton({ rows = 2 }: { rows?: number }) {
  return (
    <div className="learn-skel" aria-hidden="true">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="learn-skel-row">
          <span className="skel skel-block learn-skel-glyph" />
          <span className="learn-skel-lines">
            <span
              className="skel skel-line"
              style={{ width: `${44 + ((i * 17) % 28)}%`, margin: 0 }}
            />
            <span className="skel skel-line" style={{ width: "28%", margin: 0 }} />
          </span>
        </div>
      ))}
    </div>
  );
}

export function RoadmapPanel({
  projectName,
  projectRoot,
  refreshTick,
  anyAgent,
  onOpenView,
  onOpenNode,
  onStartExercises,
}: RoadmapPanelProps) {
  const { t } = useI18n();

  const [stats, setStats] = useState<GraphStats | null>(null);
  const [entries, setEntries] = useState<EntryPointsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const seqRef = useRef(0);

  useEffect(() => {
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    Promise.allSettled([getStats(), getEntryPoints(5)]).then(([statsRes, entriesRes]) => {
      if (seqRef.current !== seq) return;
      if (statsRes.status === "fulfilled") {
        setStats(statsRes.value ?? null);
      }
      if (entriesRes.status === "fulfilled") {
        setEntries(entriesRes.value ?? { topLevel: [], tests: [], hubs: [] });
      }
      const failure =
        entriesRes.status === "rejected"
          ? entriesRes.reason
          : statsRes.status === "rejected"
            ? statsRes.reason
            : null;
      if (failure !== null) setError(errMsg(failure));
      setLoading(false);
    });
  }, [refreshTick, nonce]);

  const [rm, setRm] = useState<RoadmapState>(() =>
    loadRoadmapState(projectRoot, STEP_IDS, STEP_IDS[0]),
  );
  const [expandedId, setExpandedId] = useState<string | null>(() => rm.currentId);

  const persist = (next: RoadmapState) => {
    setRm(next);
    saveRoadmapState(projectRoot, next);
  };

  const doneSet = useMemo(() => new Set(rm.done), [rm.done]);
  const doneCount = useMemo(
    () => STEP_IDS.filter((id) => doneSet.has(id)).length,
    [doneSet],
  );
  const allDone = doneCount === STEP_IDS.length;

  const entryRows = useMemo<EntryRow[]>(() => {
    if (!entries) return [];
    const seen = new Set<string>();
    const rows: EntryRow[] = [];
    for (const row of entries.topLevel) {
      if (seen.has(row.node.id)) continue;
      seen.add(row.node.id);
      rows.push({ ...row, isTest: false });
    }
    for (const row of entries.tests) {
      if (seen.has(row.node.id)) continue;
      seen.add(row.node.id);
      rows.push({ ...row, isTest: true });
    }
    return rows.slice(0, 3);
  }, [entries]);

  const hubRows: EntryHub[] = useMemo(() => (entries?.hubs ?? []).slice(0, 3), [entries]);
  const topHub: EntryHub | null = entries?.hubs?.[0] ?? null;

  const nextUndoneAfter = (id: string): StepId | null => {
    const idx = STEP_IDS.indexOf(id as StepId);
    for (let i = idx + 1; i < STEP_IDS.length; i++) {
      if (STEP_IDS[i] !== id && !doneSet.has(STEP_IDS[i])) return STEP_IDS[i];
    }
    for (let i = 0; i < STEP_IDS.length; i++) {
      if (STEP_IDS[i] !== id && !doneSet.has(STEP_IDS[i])) return STEP_IDS[i];
    }
    return null;
  };

  const markDoneAndContinue = (id: string) => {
    const done = doneSet.has(id) ? rm.done : [...rm.done, id];
    const nextDone = new Set(done);
    const idx = STEP_IDS.indexOf(id as StepId);
    let nextId: StepId | null = null;
    for (let i = idx + 1; i < STEP_IDS.length; i++) {
      if (!nextDone.has(STEP_IDS[i])) {
        nextId = STEP_IDS[i];
        break;
      }
    }
    if (!nextId) {
      for (let i = 0; i < STEP_IDS.length; i++) {
        if (!nextDone.has(STEP_IDS[i])) {
          nextId = STEP_IDS[i];
          break;
        }
      }
    }
    const currentId = nextId ?? id;
    persist({ done, currentId });
    setExpandedId(currentId);
  };

  const markNotDone = (id: string) => {
    const done = rm.done.filter((item) => item !== id);
    persist({ done, currentId: id });
    setExpandedId(id);
  };

  const goToStep = (id: string) => {
    persist({ ...rm, currentId: id });
    setExpandedId(id);
  };

  const skipForNow = (id: string) => {
    const target = nextUndoneAfter(id);
    if (!target) return;
    goToStep(target);
  };

  const resetRoadmap = () => {
    persist({ done: [], currentId: STEP_IDS[0] });
    setExpandedId(STEP_IDS[0]);
  };

  const toggleOpen = (id: string) => {
    setExpandedId((prev) => (prev === id ? null : id));
  };

  const retry = () => setNonce((n) => n + 1);

  const renderStepBody = (id: StepId): ReactNode => {
    switch (id) {
      case "shape":
        return (
          <>
            <p className="learn-step-goal">
              <InlineText
                text={t(
                  "Before you read a single file, get a bird’s-eye view of {project}. A symbol is simply a named thing in code — a function, class or variable — and edges are the connections between them.",
                  { project: projectName },
                )}
              />
            </p>
            {stats ? (
              <div className="learn-stats" aria-label={t("Project statistics")}>
                <span className="learn-stat">
                  <strong>{formatNumber(stats.files)}</strong> {t("files")}
                </span>
                <span className="learn-stat">
                  <strong>{formatNumber(stats.nodes)}</strong> {t("symbols")}
                </span>
                <span className="learn-stat">
                  <strong>{formatNumber(stats.edges)}</strong> {t("edges")}
                </span>
              </div>
            ) : loading ? (
              <div className="learn-stats learn-stats--loading" aria-hidden="true">
                <span className="skel skel-line" style={{ width: 220 }} />
              </div>
            ) : (
              <p className="learn-quiet-note">
                {t("Project statistics aren’t available right now.")}
              </p>
            )}
            <p className="learn-step-tip">
              {t(
                "Open the map and look at the biggest boxes first. You don’t need to read everything — just notice what the main parts are called.",
              )}
            </p>
            <div className="learn-actions">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => onOpenView("map")}
              >
                <MapIcon size={14} aria-hidden="true" /> {t("Open the map")}
              </button>
              <button
                type="button"
                className="btn btn-quiet"
                onClick={() => onOpenView("entries")}
              >
                <List size={14} aria-hidden="true" /> {t("Check the entries")}
              </button>
            </div>
          </>
        );

      case "start":
        return (
          <>
            <p className="learn-step-goal">
              {t(
                "Programs start somewhere: a file that runs on load, or a test that exercises the code. Reading outward from an entry point is much easier than opening a random file.",
              )}
            </p>
            {loading && !entries ? (
              <DataSkeleton rows={2} />
            ) : entryRows.length > 0 ? (
              <div className="learn-rows" role="list">
                {entryRows.map((row) => {
                  const filePath = row.node.filePath || row.node.qualifiedName || row.node.name;
                  return (
                    <div key={row.node.id} className="learn-row" role="listitem">
                      <button
                        type="button"
                        className="learn-row-main"
                        onClick={() => onOpenNode(row.node.id)}
                        title={t("Open {path} in Symbol view", { path: filePath })}
                      >
                        <KindGlyph
                          kind={row.node.kind === "file" ? "file" : row.node.kind}
                          size="sm"
                        />
                        <span className="learn-row-text">
                          <span className="learn-row-name">
                            {basename(filePath) || row.node.name}
                          </span>
                          <span className="learn-row-sub">
                            {row.isTest ? `${rootKindLabel("test")} · ` : ""}
                            {entryFileMeta(row.callCount, row.reaches)}
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm learn-row-open"
                        onClick={() => onOpenNode(row.node.id)}
                      >
                        {t("Open")} <ArrowRight size={12} aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : entries ? (
              <p className="learn-quiet-note">
                {t(
                  "No entry files were detected in this graph — you can still open Flow and explore from any symbol.",
                )}
              </p>
            ) : (
              <p className="learn-quiet-note">
                {t("Entry points aren’t available right now.")}
              </p>
            )}
            <p className="learn-step-tip">
              {t(
                "Flow shows calls left → right: start on the left and follow the arrows to see what runs next.",
              )}
            </p>
            <div className="learn-actions">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => onOpenView("flow")}
              >
                <Route size={14} aria-hidden="true" /> {t("Follow a flow")}
              </button>
              <button
                type="button"
                className="btn btn-quiet"
                onClick={() => onOpenView("entries")}
              >
                <List size={14} aria-hidden="true" /> {t("Check the entries")}
              </button>
            </div>
          </>
        );

      case "hubs":
        return (
          <>
            <p className="learn-step-goal">
              {t(
                "Some symbols are used from all over the codebase. They are the best first reads: understanding one unlocks many other files.",
              )}
            </p>
            {loading && !entries ? (
              <DataSkeleton rows={3} />
            ) : hubRows.length > 0 ? (
              <div className="learn-rows" role="list">
                {hubRows.map((hub) => {
                  const label = hub.node.qualifiedName || hub.node.name;
                  const loc = `${shortenPath(hub.node.filePath, 34)}:${hub.node.startLine}`;
                  return (
                    <div key={hub.node.id} className="learn-row" role="listitem">
                      <button
                        type="button"
                        className="learn-row-main"
                        onClick={() => onOpenNode(hub.node.id)}
                        title={t("Open {name} in Symbol view", { name: label })}
                      >
                        <KindGlyph kind={hub.node.kind} size="sm" />
                        <span className="learn-row-text">
                          <span className="learn-row-name">{label}</span>
                          <span className="learn-row-sub">
                            {kindLabel(hub.node.kind)} · {loc}
                          </span>
                        </span>
                        <span className="learn-row-meta">{dependentsLabel(hub.dependents)}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm learn-row-open"
                        onClick={() => onOpenNode(hub.node.id)}
                      >
                        {t("Open")} <ArrowRight size={12} aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : entries ? (
              <p className="learn-quiet-note">
                {t("No hubs yet — once symbols call each other, the most-used ones appear here.")}
              </p>
            ) : (
              <p className="learn-quiet-note">
                {t("Entry points aren’t available right now.")}
              </p>
            )}
            <p className="learn-step-tip">
              {t(
                "Symbols others rely on affect the most behaviour when edited, so they are worth reading carefully first.",
              )}
            </p>
            {entries && hubRows.length === 0 ? (
              <div className="learn-actions">
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => onOpenView("entries")}
                >
                  <List size={14} aria-hidden="true" /> {t("Check the entries")}
                </button>
              </div>
            ) : null}
          </>
        );

      case "symbol":
        return (
          <>
            <p className="learn-step-goal">
              {t(
                "Open a symbol and click Explain. Its brief tells you what it is for, what goes in and out, how it works step by step, and what might break. You can ask follow-up questions in the Ask tab — and click other symbols while it thinks.",
              )}
            </p>
            {!anyAgent ? (
              <p className="learn-note">
                {t(
                  "Explanations need a coding-agent CLI. You can install one later — exploring symbols and the graph works right now.",
                )}
              </p>
            ) : null}
            <div className="learn-actions">
              {topHub ? (
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => onOpenNode(topHub.node.id)}
                >
                  <Sparkles size={14} aria-hidden="true" /> {t("Open the top hub")}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => onOpenView("map")}
                >
                  <MapIcon size={14} aria-hidden="true" /> {t("Open the map")}
                </button>
              )}
              <button
                type="button"
                className="btn btn-quiet"
                onClick={() => onOpenView("entries")}
              >
                <List size={14} aria-hidden="true" /> {t("Check the entries")}
              </button>
            </div>
          </>
        );

      case "review":
        return (
          <>
            <p className="learn-step-goal">
              {t(
                "The Review tab turns a branch’s changes into a small graph around each changed symbol. Select a changed symbol to focus on it, click Explain this change to hear what changed and why, or Explain all changes for the whole set. Expand to full page when you want more room.",
              )}
            </p>
            <p className="learn-step-tip">
              {t(
                "You don’t need an agent to see the diff, the graph or the deterministic checks — explanations are there when you want them.",
              )}
            </p>
            <div className="learn-actions">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => onOpenView("review")}
              >
                <Eye size={14} aria-hidden="true" /> {t("Open Review")}
              </button>
            </div>
          </>
        );

      case "agents":
        return (
          <>
            <p className="learn-step-goal">
              {t(
                "The Agents tab is where coding agents help with the work. Talk to the Manager to split a task into small pieces, spawn workers in their own worktrees, review their changes, then Run checks and Create PR using your rules.",
              )}
            </p>
            {!anyAgent ? (
              <p className="learn-note">
                {t(
                  "No coding-agent CLI detected yet — install Claude Code, Codex or opencode to unlock explanations and agents.",
                )}
              </p>
            ) : null}
            <div className="learn-actions">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => onOpenView("agents")}
              >
                <Users size={14} aria-hidden="true" /> {t("Open Agents")}
              </button>
              <button
                type="button"
                className="btn btn-quiet"
                onClick={() => onOpenView("rules")}
              >
                <List size={14} aria-hidden="true" /> {t("Set agent rules")}
              </button>
            </div>
          </>
        );
    }
  };

  const progressPct = Math.round((doneCount / STEP_IDS.length) * 100);

  return (
    <div className="learn-rm">
      <div className="learn-progress-head">
        <span>{t("{steps} steps · ~{minutes} min", { steps: STEP_IDS.length, minutes: TOTAL_MINUTES })}</span>
        <span className="learn-progress-count">
          {t("{done} of {total} done", { done: doneCount, total: STEP_IDS.length })}
        </span>
      </div>
      <div
        className="learn-progress-bar"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={STEP_IDS.length}
        aria-valuenow={doneCount}
        aria-label={t("Roadmap progress")}
      >
        <span
          className={`learn-progress-fill${allDone ? " is-complete" : ""}`}
          style={{ width: `${progressPct}%` }}
        />
      </div>

      {error ? (
        <div className="banner banner--error learn-rm-error" role="alert">
          <AlertTriangle size={14} aria-hidden="true" />
          <span className="banner-grow">
            {t("Couldn’t load project data: {error}", { error })}
          </span>
          <button type="button" className="link-btn" onClick={retry}>
            {t("Retry")}
          </button>
        </div>
      ) : null}

      {allDone ? (
        <div className="learn-complete" role="status">
          <div className="learn-complete-main">
            <span className="learn-complete-icon" aria-hidden="true">
              <Check size={16} />
            </span>
            <div className="learn-complete-copy">
              <h2 className="learn-complete-title">{t("You know your way around ✓")}</h2>
              <p className="learn-complete-text">
                {t(
                  "That’s the whole tour. Replay it any time, or try the ideas hands-on with four short exercises.",
                )}
              </p>
            </div>
          </div>
          <div className="learn-actions">
            <button type="button" className="btn btn-primary" onClick={onStartExercises}>
              {t("Start the exercises")} <ArrowRight size={13} aria-hidden="true" />
            </button>
            <button type="button" className="btn btn-quiet" onClick={resetRoadmap}>
              <RotateCcw size={13} aria-hidden="true" /> {t("Replay roadmap")}
            </button>
          </div>
        </div>
      ) : null}

      <div className="learn-steps">
        {STEP_META.map((meta, index) => {
          const id = meta.id;
          const title = t(STEP_TITLES[id]);
          const done = doneSet.has(id);
          const isOpen = expandedId === id;
          const isCurrent = rm.currentId === id;
          const nextId = done ? null : nextUndoneAfter(id);
          return (
            <section
              key={id}
              className={`learn-step${isOpen ? " is-open" : ""}${isCurrent && !done ? " is-current" : ""}${done ? " is-done" : ""}`}
              aria-current={isCurrent ? "step" : undefined}
            >
              <div className="learn-step-head">
                {done ? (
                  <button
                    type="button"
                    className="learn-step-badge is-done"
                    onClick={() => markNotDone(id)}
                    title={t("Mark as not done")}
                    aria-label={t("Mark {title} as not done", { title })}
                  >
                    <Check size={13} aria-hidden="true" />
                  </button>
                ) : (
                  <span className="learn-step-badge" aria-hidden="true">
                    {index + 1}
                  </span>
                )}
                <button
                  type="button"
                  className="learn-step-toggle"
                  onClick={() => toggleOpen(id)}
                  aria-expanded={isOpen}
                  aria-controls={`learn-step-body-${id}`}
                >
                  <span className="learn-step-title">{title}</span>
                  <span className="learn-step-mins">{t("~{n} min", { n: meta.minutes })}</span>
                  <ChevronRight size={14} className="learn-step-chev" aria-hidden="true" />
                </button>
              </div>

              {isOpen ? (
                <div
                  className="learn-step-body"
                  id={`learn-step-body-${id}`}
                  role="region"
                  aria-label={title}
                >
                  {renderStepBody(id)}
                  <div className="learn-step-foot">
                    {done ? (
                      <>
                        <span className="learn-step-done-note">
                          <Check size={12} aria-hidden="true" /> {t("Done")}
                        </span>
                        <button
                          type="button"
                          className="btn btn-quiet btn-sm"
                          onClick={() => markNotDone(id)}
                        >
                          {t("Mark as not done")}
                        </button>
                        {nextId ? (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => goToStep(nextId)}
                          >
                            {t("Go to next step")} <ArrowRight size={12} aria-hidden="true" />
                          </button>
                        ) : null}
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn btn-primary btn-lg"
                          onClick={() => markDoneAndContinue(id)}
                        >
                          {t("Mark done & continue →")}
                        </button>
                        {nextId ? (
                          <button
                            type="button"
                            className="btn btn-quiet"
                            onClick={() => skipForNow(id)}
                          >
                            {t("Skip for now")}
                          </button>
                        ) : null}
                        {index > 0 ? (
                          <button
                            type="button"
                            className="btn btn-quiet"
                            onClick={() => setExpandedId(STEP_IDS[index - 1])}
                          >
                            {t("Back")}
                          </button>
                        ) : null}
                      </>
                    )}
                  </div>
                </div>
              ) : null}
            </section>
          );
        })}
      </div>
    </div>
  );
}
