import { ChevronLeft, ChevronRight } from "lucide-react";
import {
  isPathPrefix,
  pathWithPrefix,
  resolveFocusOrder,
  type FlowFocus,
} from "./flowPaths";

interface FlowPathBarProps {
  paths: string[][];
  truncatedCount: number;
  focus: FlowFocus;
  nodeName: (id: string) => string;
  onFocusChange: (focus: FlowFocus) => void;
  onSetAll: (all: boolean) => void;
  /** Select the node in the inspector and focus the prefix root → node. */
  onPickNode: (id: string) => void;
}

/**
 * Calm one-row path stepper above the canvas: ‹ Path 1 of N › + breadcrumb
 * chips of the focused path/prefix + a Focus | All toggle.
 */
export function FlowPathBar({
  paths,
  truncatedCount,
  focus,
  nodeName,
  onFocusChange,
  onSetAll,
  onPickNode,
}: FlowPathBarProps) {
  const pathCount = paths.length;
  if (pathCount === 0) return null;

  const isAll = focus.kind === "all";
  const activePathIndex =
    focus.kind === "path"
      ? focus.index >= 0 && focus.index < pathCount
        ? focus.index
        : 0
      : focus.kind === "prefix"
        ? (focus.fromIndex != null &&
            focus.fromIndex >= 0 &&
            focus.fromIndex < pathCount &&
            isPathPrefix(focus.path, paths[focus.fromIndex])
            ? focus.fromIndex
            : pathWithPrefix(paths, focus.path))
        : 0;
  const displayPath = isAll
    ? []
    : focus.kind === "prefix"
      ? focus.path
      : (paths[activePathIndex] ?? []);
  const containingIndex = Math.max(0, activePathIndex);

  const stepPath = (delta: number) => {
    const base = Math.max(0, activePathIndex);
    const next = ((base + delta) % pathCount + pathCount) % pathCount;
    onFocusChange({ kind: "path", index: next });
  };

  const returnToFullPath = () => {
    const prefix =
      focus.kind === "prefix" ? focus.path : resolveFocusOrder(focus, paths);
    const idx =
      focus.kind === "prefix" && focus.fromIndex != null && isPathPrefix(prefix, paths[focus.fromIndex])
        ? focus.fromIndex
        : pathWithPrefix(paths, prefix);
    onFocusChange({ kind: "path", index: idx >= 0 ? idx : containingIndex });
  };

  return (
    <div className="flow-path-bar">
      {isAll ? (
        <span className="flow-path-all-label">Every symbol &amp; connection</span>
      ) : (
        <>
          {focus.kind === "path" && pathCount > 1 ? (
            <div className="flow-path-nav">
              <button
                type="button"
                className="flow-path-step"
                onClick={() => stepPath(-1)}
                aria-label="Previous path"
                title="Previous path"
              >
                <ChevronLeft size={14} aria-hidden="true" />
              </button>
              <span className="flow-path-count" aria-live="polite">
                Path {activePathIndex + 1} of {pathCount}
              </span>
              <button
                type="button"
                className="flow-path-step"
                onClick={() => stepPath(1)}
                aria-label="Next path"
                title="Next path"
              >
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            </div>
          ) : null}

          <div className="flow-path-chips">
            {displayPath.map((id, i) => {
              const name = nodeName(id);
              const isLast = i === displayPath.length - 1;
              return (
                <span className="flow-path-crumb" key={`${id}-${i}`}>
                  {i > 0 ? (
                    <span className="flow-path-sep" aria-hidden="true">
                      →
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className={`flow-path-chip${isLast ? " is-current" : ""}`}
                    onClick={() => onPickNode(id)}
                    title={`${name} — select and focus up to here`}
                  >
                    {name}
                  </button>
                </span>
              );
            })}
            {focus.kind === "prefix" ? (
              <button
                type="button"
                className="flow-path-full"
                onClick={returnToFullPath}
                title="Back to the full path"
              >
                Full path
              </button>
            ) : null}
            {truncatedCount > 0 ? (
              <span
                className="flow-path-more"
                title={`Only the first ${pathCount} paths are listed`}
              >
                +{truncatedCount} more path{truncatedCount === 1 ? "" : "s"}
              </span>
            ) : null}
          </div>
        </>
      )}

      <div className="seg flow-focus-seg" role="group" aria-label="Graph focus">
        <button
          type="button"
          className={`seg-btn${!isAll ? " is-active" : ""}`}
          aria-pressed={!isAll}
          onClick={() => onSetAll(false)}
          title="Focus on one path at a time"
        >
          Focus
        </button>
        <button
          type="button"
          className={`seg-btn${isAll ? " is-active" : ""}`}
          aria-pressed={isAll}
          onClick={() => onSetAll(true)}
          title="Show every symbol and connection"
        >
          All
        </button>
      </div>
    </div>
  );
}
