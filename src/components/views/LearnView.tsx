import { useRef, useState } from "react";
import { ListChecks, Map as MapIcon } from "lucide-react";
import type { ViewId } from "../../types/ui";
import { useI18n } from "../../i18n";
import { ExercisesPanel } from "../learn/ExercisesPanel";
import { RoadmapPanel } from "../learn/RoadmapPanel";

export interface LearnViewProps {
  projectName: string;
  projectRoot: string;
  refreshTick: number;
  anyAgent: boolean;
  onOpenView: (view: ViewId) => void;
  onOpenNode: (id: string) => void;
}

type LearnTab = "roadmap" | "exercises";

export function LearnView({
  projectName,
  projectRoot,
  refreshTick,
  anyAgent,
  onOpenView,
  onOpenNode,
}: LearnViewProps) {
  const { t } = useI18n();
  const [tab, setTab] = useState<LearnTab>("roadmap");
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const scrollTop = () => {
    const el = scrollRef.current;
    if (el) el.scrollTop = 0;
  };

  const switchTab = (next: LearnTab) => {
    setTab(next);
    scrollTop();
  };

  return (
    <div className="learn-view" ref={scrollRef}>
      <div className="learn-inner">
        <header className="learn-header">
          <div className="eyebrow">{t("Learn")}</div>
          <h1 className="learn-title">{t("A calm way into this codebase")}</h1>
          <p className="learn-lead">
            {t(
              "A short guided tour of {project} — one small step at a time. Then a few tiny coding labs right here, with no setup needed.",
              { project: projectName },
            )}
          </p>
        </header>

        <div className="learn-tabs" role="tablist" aria-label={t("Learn sections")}>
          <button
            type="button"
            role="tab"
            id="learn-tab-roadmap"
            aria-selected={tab === "roadmap"}
            aria-controls="learn-panel"
            className={`learn-tab${tab === "roadmap" ? " is-active" : ""}`}
            onClick={() => switchTab("roadmap")}
          >
            <MapIcon size={15} aria-hidden="true" /> {t("Roadmap")}
          </button>
          <button
            type="button"
            role="tab"
            id="learn-tab-exercises"
            aria-selected={tab === "exercises"}
            aria-controls="learn-panel"
            className={`learn-tab${tab === "exercises" ? " is-active" : ""}`}
            onClick={() => switchTab("exercises")}
          >
            <ListChecks size={15} aria-hidden="true" /> {t("Exercises")}
          </button>
        </div>

        <div
          id="learn-panel"
          role="tabpanel"
          aria-labelledby={tab === "roadmap" ? "learn-tab-roadmap" : "learn-tab-exercises"}
        >
          {tab === "roadmap" ? (
            <RoadmapPanel
              key={projectRoot}
              projectName={projectName}
              projectRoot={projectRoot}
              refreshTick={refreshTick}
              anyAgent={anyAgent}
              onOpenView={onOpenView}
              onOpenNode={onOpenNode}
              onStartExercises={() => switchTab("exercises")}
            />
          ) : (
            <ExercisesPanel onScrollTop={scrollTop} />
          )}
        </div>
      </div>
    </div>
  );
}
