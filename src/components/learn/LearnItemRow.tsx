import { Check, ChevronRight, Code2, Compass } from "lucide-react";
import type { LearnItem, LearnItemState } from "../../lib/learnPlan";
import type { CourseFact } from "../../lib/learnCourse";
import { useI18n } from "../../i18n";

export interface LearnItemRowProps {
  item: LearnItem;
  state: LearnItemState;
  isNext?: boolean;
  /** Real project fact shown as a sublabel (modules, hub, branch, graph counts…). */
  fact?: CourseFact | null;
  onClick: () => void;
}

/** Checklist row shared by the level page and the home checklist view. */
export function LearnItemRow({
  item,
  state,
  isNext = false,
  fact = null,
  onClick,
}: LearnItemRowProps) {
  const { t } = useI18n();
  const status =
    state === "done" ? t("Done ✓") : state === "in_progress" ? t("In progress") : t("Not started");
  const factText = fact ? t(fact.key, fact.vars) : "";
  return (
    <button
      type="button"
      className={`learn-check-row is-${state}${isNext ? " is-next" : ""}`}
      onClick={onClick}
    >
      <span className={`learn-type-chip is-${item.kind}`}>
        {item.kind === "lab" ? (
          <Code2 size={12} aria-hidden="true" />
        ) : (
          <Compass size={12} aria-hidden="true" />
        )}
        {item.kind === "lab" ? t("Code lab") : t("Explore")}
      </span>
      <span className="learn-check-main">
        <span className="learn-check-title" title={t(item.title)}>
          {t(item.title)}
        </span>
        <span className="learn-check-meta">
          {t("~{n} min", { n: item.minutes })}
          {isNext ? ` · ${t("Next")}` : ""}
        </span>
        {factText ? (
          <span className="learn-check-fact" title={factText}>
            {factText}
          </span>
        ) : null}
      </span>
      <span
        className={`learn-status${state === "done" ? " is-passed" : state === "in_progress" ? " is-progress" : ""}`}
      >
        {state === "done" ? <Check size={12} aria-hidden="true" /> : null}
        {status}
      </span>
      <ChevronRight size={14} className="learn-check-chev" aria-hidden="true" />
    </button>
  );
}
