import { useState } from "react";
import { ArrowRight, Check, ChevronRight, Sparkles } from "lucide-react";
import {
  ALL_LEARN_ITEMS,
  LEARN_LEVELS,
  TOTAL_LEARN_ITEMS,
  TOTAL_LEARN_MINUTES,
  firstIncompleteItem,
  getCustomModuleState,
  getItemState,
  isItemDone,
  levelProgress,
  type LearnItemState,
} from "../../lib/learnPlan";
import type {
  CustomLearnModule,
  LabProgressMap,
  RoadmapState,
} from "../../lib/learnProgress";
import type { CourseFact } from "../../lib/learnCourse";
import { useI18n } from "../../i18n";
import { LearnItemRow } from "./LearnItemRow";
import { LearnMap } from "./LearnMap";

export interface LearnHomeProps {
  projectRoot: string;
  roadmap: Pick<RoadmapState, "done">;
  labProgress: LabProgressMap;
  customModules: CustomLearnModule[];
  customDone: string[];
  levelFacts?: Record<number, CourseFact | null>;
  itemFacts?: Record<string, CourseFact | null>;
  /** Opens a built-in item; `fromLevel` is set when opened from the checklist. */
  onOpenItem: (itemId: string, fromLevel?: number) => void;
  onOpenLevel: (levelId: number) => void;
  onOpenCustom: (moduleId: string) => void;
  onOpenComposer: () => void;
}

type HomeMode = "map" | "checklist";

function customStatusLabel(state: LearnItemState, t: (key: string) => string): string {
  if (state === "done") return t("Done ✓");
  if (state === "in_progress") return t("In progress");
  return t("Not started");
}

export function LearnHome({
  projectRoot,
  roadmap,
  labProgress,
  customModules,
  customDone,
  levelFacts = {},
  itemFacts = {},
  onOpenItem,
  onOpenLevel,
  onOpenCustom,
  onOpenComposer,
}: LearnHomeProps) {
  const { t } = useI18n();
  const [mode, setMode] = useState<HomeMode>("map");

  const doneCount = ALL_LEARN_ITEMS.filter((item) => isItemDone(item, roadmap, labProgress)).length;
  const nextItem = firstIncompleteItem(roadmap, labProgress);
  const allDone = doneCount >= TOTAL_LEARN_ITEMS;
  const currentItem = nextItem;
  const customCount = customModules.length;
  const customDoneCount = customModules.filter(
    (module) => getCustomModuleState(module, labProgress, customDone) === "done",
  ).length;

  return (
    <div className="learn-home">
      <div className="learn-home-bar">
        <div className="learn-home-progress">
          <div className="learn-progress-head">
            <span className="learn-home-count">
              {t("{done} of {total} done · ~{minutes} min total", {
                done: doneCount,
                total: TOTAL_LEARN_ITEMS,
                minutes: TOTAL_LEARN_MINUTES,
              })}
              {customCount > 0 ? (
                <span className="learn-home-custom-count">
                  {" · "}
                  {customCount === 1
                    ? t("+ {n} agent-made lesson", { n: customCount })
                    : t("+ {n} agent-made lessons", { n: customCount })}
                  {customDoneCount > 0 ? ` (${customDoneCount} ✓)` : ""}
                </span>
              ) : null}
            </span>
          </div>
          <div
            className="learn-progress-bar"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={TOTAL_LEARN_ITEMS}
            aria-valuenow={doneCount}
            aria-label={t("Overall progress")}
          >
            <span
              className={`learn-progress-fill${allDone ? " is-complete" : ""}`}
              style={{ width: `${Math.round((doneCount / TOTAL_LEARN_ITEMS) * 100)}%` }}
            />
          </div>
        </div>

        <div className="learn-home-actions">
          {nextItem ? (
            <button
              type="button"
              className="btn btn-primary btn-lg"
              onClick={() => onOpenItem(nextItem.id)}
            >
              {doneCount === 0 ? t("Start →") : t("Continue →")}
              <ArrowRight size={14} aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-ghost learn-extend-btn"
            onClick={onOpenComposer}
            title={t(
              "Generate a new lesson or coding lab for this project with your local coding agent",
            )}
          >
            <Sparkles size={13} aria-hidden="true" /> {t("Extend with agent")}
          </button>
          <div className="learn-view-seg" role="group" aria-label={t("Home view")}>
            <button
              type="button"
              className={mode === "map" ? "is-active" : ""}
              aria-pressed={mode === "map"}
              onClick={() => setMode("map")}
            >
              {t("Map")}
            </button>
            <button
              type="button"
              className={mode === "checklist" ? "is-active" : ""}
              aria-pressed={mode === "checklist"}
              onClick={() => setMode("checklist")}
            >
              {t("Checklist")}
            </button>
          </div>
        </div>
      </div>

      {allDone ? (
        <div className="learn-home-done" role="status">
          <Check size={14} aria-hidden="true" />{" "}
          {t("All levels complete ✓ — revisit any item below.")}
        </div>
      ) : null}

      {mode === "map" ? (
        <LearnMap
          key={projectRoot}
          projectRoot={projectRoot}
          roadmap={roadmap}
          labProgress={labProgress}
          customModules={customModules}
          customDone={customDone}
          onOpenItem={(itemId) => onOpenItem(itemId)}
          onOpenCustom={onOpenCustom}
          onOpenLevel={onOpenLevel}
          onOpenComposer={onOpenComposer}
        />
      ) : (
        <div className="learn-home-checklist">
          {LEARN_LEVELS.map((level) => {
            const progress = levelProgress(level, roadmap, labProgress);
            const nextInLevel =
              level.items.find((item) => getItemState(item, roadmap, labProgress) !== "done") ??
              null;
            const levelFact = levelFacts[level.id] ?? null;
            const levelFactText = levelFact ? t(levelFact.key, levelFact.vars) : "";
            return (
              <section
                key={level.id}
                className={`learn-checklist-card${progress.complete ? " is-complete" : ""}`}
                aria-labelledby={`learn-home-level-${level.id}`}
              >
                <div className="learn-checklist-card-head">
                  <div className="learn-checklist-card-copy">
                    <div className="eyebrow">
                      {t("Level {n}", { n: level.id })} ·{" "}
                      {t("{items} items · ~{minutes} min", {
                        items: level.items.length,
                        minutes: level.minutes,
                      })}
                    </div>
                    <h2
                      className="learn-checklist-card-title"
                      id={`learn-home-level-${level.id}`}
                    >
                      {t(level.title)}
                    </h2>
                    <p className="learn-checklist-card-goal">{t(level.goal)}</p>
                    {levelFactText ? (
                      <p className="learn-checklist-card-fact">
                        <span className="learn-live-dot" aria-hidden="true" /> {levelFactText}
                      </p>
                    ) : null}
                  </div>
                  <div className="learn-checklist-card-side">
                    {nextInLevel ? (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => onOpenItem(nextInLevel.id, level.id)}
                      >
                        {progress.started ? t("Continue level") : t("Start level")}
                      </button>
                    ) : (
                      <span className="learn-status is-passed">
                        <Check size={12} aria-hidden="true" /> {t("Completed ✓")}
                      </span>
                    )}
                    <button
                      type="button"
                      className="btn btn-quiet btn-sm"
                      onClick={() => onOpenLevel(level.id)}
                    >
                      {t("Open level →")}
                    </button>
                  </div>
                </div>
                <div className="learn-checklist-card-progress">
                  <div className="learn-progress-bar" aria-hidden="true">
                    <span
                      className={`learn-progress-fill${progress.complete ? " is-complete" : ""}`}
                      style={{
                        width: `${Math.round((progress.done / Math.max(1, progress.total)) * 100)}%`,
                      }}
                    />
                  </div>
                  <span>{t("{done} of {total} done", { done: progress.done, total: progress.total })}</span>
                </div>
                <div className="learn-checklist">
                  {level.items.map((item) => (
                    <LearnItemRow
                      key={item.id}
                      item={item}
                      state={getItemState(item, roadmap, labProgress)}
                      isNext={currentItem?.id === item.id}
                      fact={itemFacts[item.id] ?? null}
                      onClick={() => onOpenItem(item.id, level.id)}
                    />
                  ))}
                </div>
              </section>
            );
          })}

          <section
            className="learn-checklist-card is-custom"
            aria-labelledby="learn-home-custom-title"
          >
            <div className="learn-checklist-card-head">
              <div className="learn-checklist-card-copy">
                <div className="eyebrow">
                  <Sparkles size={11} aria-hidden="true" /> {t("Your lessons")}
                  {customCount > 0 ? ` · ${customDoneCount}/${customCount}` : ""}
                </div>
                <h2 className="learn-checklist-card-title" id="learn-home-custom-title">
                  {t("Agent-made lessons")}
                </h2>
                <p className="learn-checklist-card-goal">
                  {t("Short lessons and labs generated for this project by your local coding agent.")}
                </p>
              </div>
              <div className="learn-checklist-card-side">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={onOpenComposer}
                >
                  <Sparkles size={12} aria-hidden="true" /> {t("Extend with agent")}
                </button>
              </div>
            </div>
            {customModules.length === 0 ? (
              <p className="learn-quiet-note">
                {t("No agent-made lessons yet — describe a topic and the agent writes one.")}
              </p>
            ) : (
              <div className="learn-checklist">
                {customModules.map((module) => {
                  const state = getCustomModuleState(module, labProgress, customDone);
                  return (
                    <button
                      key={module.id}
                      type="button"
                      className={`learn-check-row is-${state}`}
                      onClick={() => onOpenCustom(module.id)}
                    >
                      <span className="learn-type-chip is-custom">
                        <Sparkles size={12} aria-hidden="true" /> {t("Agent-made")}
                      </span>
                      <span className="learn-check-main">
                        <span className="learn-check-title" title={module.title}>
                          {module.title}
                        </span>
                        <span className="learn-check-meta">
                          {t("~{n} min", { n: module.minutes })}
                          {module.lab ? ` · ${t("includes a lab")}` : ""}
                        </span>
                      </span>
                      <span
                        className={`learn-status${state === "done" ? " is-passed" : state === "in_progress" ? " is-progress" : ""}`}
                      >
                        {state === "done" ? <Check size={12} aria-hidden="true" /> : null}
                        {customStatusLabel(state, t)}
                      </span>
                      <ChevronRight size={14} className="learn-check-chev" aria-hidden="true" />
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
