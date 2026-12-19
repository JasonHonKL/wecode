import { useCallback, useEffect, useState } from "react";
import { ArrowRight, Check } from "lucide-react";
import { LEARN_LABS, getLabById, totalLabMinutes } from "../../lib/learnLabs";
import {
  loadLabProgress,
  saveLabProgress,
  type LabProgressMap,
} from "../../lib/learnProgress";
import { useI18n } from "../../i18n";
import { LabDetail } from "./LabDetail";

export interface ExercisesPanelProps {
  /** Scrolls the outer Learn scroller back to the top when switching between list and lab. */
  onScrollTop: () => void;
}

export function ExercisesPanel({ onScrollTop }: ExercisesPanelProps) {
  const { t } = useI18n();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [progress, setProgress] = useState<LabProgressMap>(() => loadLabProgress());

  useEffect(() => {
    saveLabProgress(progress);
  }, [progress]);

  const markInProgress = useCallback((labId: string) => {
    setProgress((prev) => {
      if (prev[labId] === "in_progress" || prev[labId] === "passed") return prev;
      return { ...prev, [labId]: "in_progress" };
    });
  }, []);

  const markPassed = useCallback((labId: string) => {
    setProgress((prev) => (prev[labId] === "passed" ? prev : { ...prev, [labId]: "passed" }));
  }, []);

  const openLab = (id: string) => {
    setSelectedId(id);
    onScrollTop();
  };

  const backToList = () => {
    setSelectedId(null);
    onScrollTop();
  };

  const selectedIndex = selectedId ? LEARN_LABS.findIndex((lab) => lab.id === selectedId) : -1;
  const selectedLab = getLabById(selectedId);

  if (selectedLab && selectedIndex >= 0) {
    const nextLab = LEARN_LABS[selectedIndex + 1] ?? null;
    return (
      <LabDetail
        key={selectedLab.id}
        lab={selectedLab}
        nextLab={nextLab}
        status={progress[selectedLab.id]}
        onBack={backToList}
        onOpenLab={openLab}
        onEdit={markInProgress}
        onPassed={markPassed}
      />
    );
  }

  const passedCount = LEARN_LABS.filter((lab) => progress[lab.id] === "passed").length;

  return (
    <div className="learn-ex">
      <div className="learn-ex-top">
        <p className="learn-ex-meta">
          {t("{labs} short labs · ~{minutes} min · no setup — just replace the TODOs", {
            labs: LEARN_LABS.length,
            minutes: totalLabMinutes(),
          })}
        </p>
        <p className="learn-ex-sub">
          {passedCount > 0
            ? t("{passed} of {total} passed", {
                passed: passedCount,
                total: LEARN_LABS.length,
              })
            : t("Labs run in a sandbox in the app — your project files are never touched.")}
        </p>
      </div>

      <div className="learn-ex-list">
        {LEARN_LABS.map((lab, index) => {
          const status = progress[lab.id];
          const statusLabel =
            status === "passed"
              ? t("Passed ✓")
              : status === "in_progress"
                ? t("In progress")
                : t("Not started");
          const statusClass =
            status === "passed" ? " is-passed" : status === "in_progress" ? " is-progress" : "";
          return (
            <button
              key={lab.id}
              type="button"
              className={`learn-lab-card${status === "passed" ? " is-passed" : ""}`}
              onClick={() => openLab(lab.id)}
            >
              <span className="learn-lab-num" aria-hidden="true">
                {status === "passed" ? <Check size={13} /> : index + 1}
              </span>
              <span className="learn-lab-main">
                <span className="learn-lab-title">{t(lab.title)}</span>
                <span className="learn-lab-summary">{t(lab.summary)}</span>
              </span>
              <span className="learn-lab-side">
                <span className="learn-lab-mins">{t("~{n} min", { n: lab.minutes })}</span>
                <span className={`learn-status${statusClass}`}>{statusLabel}</span>
              </span>
              <ArrowRight size={14} className="learn-lab-go" aria-hidden="true" />
            </button>
          );
        })}
      </div>
    </div>
  );
}
