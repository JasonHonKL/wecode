import { ArrowLeft, Check, Map as MapIcon } from "lucide-react";
import {
  getItemState,
  levelProgress,
  nextLevelOf,
  type LearnLevel,
} from "../../lib/learnPlan";
import type { CourseFact } from "../../lib/learnCourse";
import type { LabProgressMap, RoadmapState } from "../../lib/learnProgress";
import { useI18n } from "../../i18n";
import { LearnItemRow } from "./LearnItemRow";

export interface LevelPageProps {
  level: LearnLevel;
  roadmap: Pick<RoadmapState, "done">;
  labProgress: LabProgressMap;
  levelFact?: CourseFact | null;
  itemFacts?: Record<string, CourseFact | null>;
  onBack: () => void;
  onOpenItem: (itemId: string) => void;
  onOpenLevel: (levelId: number) => void;
  onOpenMap: () => void;
}

export function LevelPage({
  level,
  roadmap,
  labProgress,
  levelFact = null,
  itemFacts = {},
  onBack,
  onOpenItem,
  onOpenLevel,
  onOpenMap,
}: LevelPageProps) {
  const { t } = useI18n();
  const progress = levelProgress(level, roadmap, labProgress);
  const nextLevel = nextLevelOf(level.id);
  const nextItem =
    level.items.find((item) => getItemState(item, roadmap, labProgress) !== "done") ?? null;
  const anyStarted = level.items.some(
    (item) => getItemState(item, roadmap, labProgress) !== "not_started",
  );
  const factText = levelFact ? t(levelFact.key, levelFact.vars) : "";

  return (
    <div className="learn-level">
      <button type="button" className="learn-back" onClick={onBack}>
        <ArrowLeft size={14} aria-hidden="true" /> {t("All levels")}
      </button>

      <div className="learn-detail-head">
        <div className="eyebrow">
          {t("Level {n}", { n: level.id })} ·{" "}
          {t("{items} items · ~{minutes} min", {
            items: level.items.length,
            minutes: level.minutes,
          })}
        </div>
        <h1 className="learn-detail-title">{t(level.title)}</h1>
        <p className="learn-detail-goal">{t(level.goal)}</p>
        {factText ? (
          <p className="learn-detail-fact">
            <span className="learn-live-dot" aria-hidden="true" /> {factText}
          </p>
        ) : null}
      </div>

      <div className="learn-level-progress">
        <div className="learn-progress-head">
          <span>{t("Level progress")}</span>
          <span className="learn-progress-count">
            {t("{done} of {total} done", { done: progress.done, total: progress.total })}
          </span>
        </div>
        <div
          className="learn-progress-bar"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={progress.total}
          aria-valuenow={progress.done}
          aria-label={t("Level progress")}
        >
          <span
            className={`learn-progress-fill${progress.complete ? " is-complete" : ""}`}
            style={{ width: `${Math.round((progress.done / Math.max(1, progress.total)) * 100)}%` }}
          />
        </div>
      </div>

      {progress.complete ? (
        <div className="learn-complete" role="status">
          <div className="learn-complete-main">
            <span className="learn-complete-icon" aria-hidden="true">
              <Check size={16} />
            </span>
            <div className="learn-complete-copy">
              <h2 className="learn-complete-title">
                {nextLevel
                  ? t("Level {n} complete ✓", { n: level.id })
                  : t("All levels complete ✓")}
              </h2>
              <p className="learn-complete-text">
                {nextLevel
                  ? t("Nice work. Level {n} is ready when you are.", { n: nextLevel.id })
                  : t("You finished every level. Revisit any node on the map whenever you like.")}
              </p>
            </div>
          </div>
          <div className="learn-actions">
            {nextLevel ? (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => onOpenLevel(nextLevel.id)}
              >
                {t("Next level →")}
              </button>
            ) : null}
            <button type="button" className="btn btn-ghost" onClick={onOpenMap}>
              <MapIcon size={13} aria-hidden="true" /> {t("Back to map")}
            </button>
          </div>
        </div>
      ) : null}

      <div className="learn-checklist">
        {level.items.map((item) => (
          <LearnItemRow
            key={item.id}
            item={item}
            state={getItemState(item, roadmap, labProgress)}
            isNext={nextItem?.id === item.id}
            fact={itemFacts[item.id] ?? null}
            onClick={() => onOpenItem(item.id)}
          />
        ))}
      </div>

      {!progress.complete && nextItem ? (
        <div className="learn-detail-foot">
          <button
            type="button"
            className="btn btn-primary btn-lg"
            onClick={() => onOpenItem(nextItem.id)}
          >
            {anyStarted ? t("Continue from here →") : t("Start next item →")}
          </button>
          <button type="button" className="btn btn-quiet" onClick={onOpenMap}>
            <MapIcon size={13} aria-hidden="true" /> {t("Back to map")}
          </button>
          <span className="learn-foot-hint">
            {t("Next up: {title}", { title: t(nextItem.title) })}
          </span>
        </div>
      ) : null}
    </div>
  );
}
