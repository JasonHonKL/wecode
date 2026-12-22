import { GitFork, Layers, LogIn, Map as MapIcon } from "lucide-react";
import type { CourseFacts } from "../../lib/learnCourse";
import { dependentsLabel, entryFileMeta } from "../../lib/entries";
import { useI18n } from "../../i18n";
import type { ViewId } from "../../types/ui";

export interface CourseGlanceProps {
  facts: CourseFacts;
  projectName: string;
  loading: boolean;
  onOpenView: (view: ViewId) => void;
  onOpenNode: (id: string) => void;
}

/**
 * Compact "Course at a glance" strip: real top modules, top hub and entry file
 * from the indexed project. Keeps the learning map itself uncluttered.
 */
export function CourseGlance({
  facts,
  projectName,
  loading,
  onOpenView,
  onOpenNode,
}: CourseGlanceProps) {
  const { t } = useI18n();
  const hasFacts =
    facts.topModules.length > 0 || Boolean(facts.hub) || Boolean(facts.entry);
  const skeleton = loading && !hasFacts;

  return (
    <section className="learn-glance" aria-label={t("Course at a glance")}>
      <div className="learn-glance-head">
        <span className="section-label">{t("Course at a glance")}</span>
        <span className="learn-glance-project">{projectName}</span>
      </div>
      {skeleton ? (
        <div className="learn-glance-chips" aria-hidden="true">
          <span className="learn-skeleton learn-skeleton--chip" />
          <span className="learn-skeleton learn-skeleton--chip" />
          <span className="learn-skeleton learn-skeleton--chip" />
        </div>
      ) : hasFacts ? (
        <div className="learn-glance-chips">
          {facts.topModules.map((mod) => (
            <button
              key={mod.id}
              type="button"
              className="learn-glance-chip"
              onClick={() => onOpenView("map")}
              title={mod.path}
            >
              <span className="learn-glance-chip-top">
                <Layers size={11} aria-hidden="true" />
                <span className="learn-glance-chip-label">{t("Module")}</span>
              </span>
              <span className="learn-glance-chip-name">{mod.label}</span>
              <span className="learn-glance-chip-meta">
                {t("{files} files · {symbols} symbols", {
                  files: mod.fileCount,
                  symbols: mod.symbolCount,
                })}
              </span>
            </button>
          ))}
          {facts.hub ? (
            <button
              type="button"
              className="learn-glance-chip is-hub"
              onClick={() => onOpenNode(facts.hub!.node.id)}
              title={facts.hub.node.filePath}
            >
              <span className="learn-glance-chip-top">
                <GitFork size={11} aria-hidden="true" />
                <span className="learn-glance-chip-label">{t("Top hub")}</span>
              </span>
              <span className="learn-glance-chip-name">
                {facts.hubName ?? facts.hub.node.name}
              </span>
              <span className="learn-glance-chip-meta">
                {dependentsLabel(facts.hub.dependents)}
              </span>
            </button>
          ) : null}
          {facts.entry ? (
            <button
              type="button"
              className="learn-glance-chip is-entry"
              onClick={() => onOpenNode(facts.entry!.node.id)}
              title={facts.entry.node.filePath}
            >
              <span className="learn-glance-chip-top">
                <LogIn size={11} aria-hidden="true" />
                <span className="learn-glance-chip-label">{t("Entry")}</span>
              </span>
              <span className="learn-glance-chip-name">
                {facts.entryName ?? facts.entry.node.name}
              </span>
              <span className="learn-glance-chip-meta">
                {entryFileMeta(facts.entry.callCount, facts.entry.reaches)}
              </span>
            </button>
          ) : null}
          <button
            type="button"
            className="learn-glance-map-link"
            onClick={() => onOpenView("map")}
          >
            <MapIcon size={12} aria-hidden="true" /> {t("Open the map")} →
          </button>
        </div>
      ) : (
        <p className="learn-quiet-note">
          {t("No project facts yet — index this project to build a live course.")}
        </p>
      )}
    </section>
  );
}
