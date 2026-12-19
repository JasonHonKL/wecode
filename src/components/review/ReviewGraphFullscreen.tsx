import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  FileCode,
  LoaderCircle,
  Sparkles,
  X,
} from "lucide-react";
import { shortenPath } from "../../lib/format";
import { changeKindLabel, shortHash } from "../../lib/prReview";
import { useI18n } from "../../i18n";
import type { ReviewGraphLayout } from "../../lib/reviewLayout";
import type { SymbolChange } from "../../types/wire";
import { KindGlyph } from "../KindGlyph";
import { FlowViewport } from "../flow/FlowViewport";
import { ReviewGraph } from "./ReviewGraph";

interface ReviewGraphFullscreenProps {
  branch: string;
  head: string;
  base: string;
  graphMode: "focus" | "all";
  onGraphModeChange: (mode: "focus" | "all") => void;
  layout: ReviewGraphLayout;
  fitKey: string;
  fitTargetKey: string;
  fitMinScale: number;
  ariaLabel: string;
  focusSymbol: SymbolChange;
  /** Zero-based index of the focused symbol in the sorted changed-symbol list. */
  focusIndex: number;
  symbolCount: number;
  focusReviewed: boolean;
  onStepFocus: (delta: number) => void;
  onOpenNeighbor: (id: string) => void;
  onFocusSymbol: (id: string) => void;
  onSeeAllChanges: () => void;
  explainedIds: Set<string>;
  onToggleReviewed: () => void;
  onExplainFocused: () => void;
  batchRunning: boolean;
  hasAgent: boolean;
  onOpenPreview: (filePath: string, line?: number | null, endLine?: number | null) => void;
  onClose: () => void;
  /** True while a child modal (file preview) is open on top, so Esc closes that first. */
  suspendEsc?: boolean;
}

/**
 * Full-window review graph. Portaled to document.body so it covers the top bar,
 * sidebar and inspector (z-index above every other overlay), with a slim header,
 * a canvas filling all remaining height, and a focused-symbol action bar.
 */
export function ReviewGraphFullscreen({
  branch,
  head,
  base,
  graphMode,
  onGraphModeChange,
  layout,
  fitKey,
  fitTargetKey,
  fitMinScale,
  ariaLabel,
  focusSymbol,
  focusIndex,
  symbolCount,
  focusReviewed,
  onStepFocus,
  onOpenNeighbor,
  onFocusSymbol,
  onSeeAllChanges,
  explainedIds,
  onToggleReviewed,
  onExplainFocused,
  batchRunning,
  hasAgent,
  onOpenPreview,
  onClose,
  suspendEsc = false,
}: ReviewGraphFullscreenProps) {
  const { t } = useI18n();
  const panelRef = useRef<HTMLDivElement | null>(null);

  // Focus the overlay on open, restore the opener on close, and lock body scroll.
  useEffect(() => {
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    panelRef.current?.focus({ preventScroll: true });
    return () => {
      document.body.style.overflow = prevOverflow;
      if (prevFocus && document.contains(prevFocus)) {
        try {
          prevFocus.focus({ preventScroll: true });
        } catch {
          // ignore focus restoration failures
        }
      }
    };
  }, []);

  // Esc closes the full-page view (unless a child modal is open on top of it).
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || ev.defaultPrevented || suspendEsc) return;
      ev.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, suspendEsc]);

  const node = focusSymbol.node;
  const loc = `${shortenPath(node.filePath, 34)}:${node.startLine}`;

  return createPortal(
    <div
      className="review-full"
      role="dialog"
      aria-modal="true"
      aria-label={t("Expanded review graph: {branch}", { branch })}
      tabIndex={-1}
      ref={panelRef}
    >
      <header className="review-full-head">
        <div className="review-full-head-left">
          <span className="review-full-branch" title={branch}>
            {branch}
          </span>
          <span className="review-worktree-head" title={`HEAD ${head}`}>
            {shortHash(head)}
          </span>
          <span className="dot-sep" aria-hidden="true">
            ·
          </span>
          <span className="review-full-base">
            {t("against")} {base}
          </span>
        </div>

        <div
          className="seg review-graph-seg review-full-seg"
          role="group"
          aria-label={t("Graph scope")}
        >
          <button
            type="button"
            className={`seg-btn${graphMode === "focus" ? " is-active" : ""}`}
            aria-pressed={graphMode === "focus"}
            onClick={() => onGraphModeChange("focus")}
          >
            {t("Focus")}
          </button>
          <button
            type="button"
            className={`seg-btn${graphMode === "all" ? " is-active" : ""}`}
            aria-pressed={graphMode === "all"}
            onClick={() => onGraphModeChange("all")}
          >
            {t("All changes")}
          </button>
        </div>

        <div
          className="review-stepper review-full-stepper"
          role="group"
          aria-label={t("Changed symbols")}
        >
          <button
            type="button"
            className="review-stepper-btn"
            onClick={() => onStepFocus(-1)}
            disabled={symbolCount <= 1}
            aria-label={t("Previous changed symbol")}
            title={t("Previous changed symbol (wraps)")}
          >
            <ChevronLeft size={15} aria-hidden="true" />
          </button>
          <span className="review-stepper-label" aria-live="polite">
            {t("{current} of {total}", {
              current: Math.max(focusIndex, 0) + 1,
              total: symbolCount,
            })}
          </span>
          <button
            type="button"
            className="review-stepper-btn"
            onClick={() => onStepFocus(1)}
            disabled={symbolCount <= 1}
            aria-label={t("Next changed symbol")}
            title={t("Next changed symbol (wraps)")}
          >
            <ChevronRight size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="review-full-head-right">
          <span className="review-full-esc-hint" aria-hidden="true">
            {t("Esc to exit")}
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-sm review-full-close"
            onClick={onClose}
            title={t("Exit full-page graph (Esc)")}
            aria-label={t("Close expanded graph")}
          >
            <X size={14} aria-hidden="true" /> {t("Close")}
          </button>
        </div>
      </header>

      <div className="review-full-canvas">
        <FlowViewport
          contentWidth={layout.width}
          contentHeight={layout.height}
          fitKey={`full|${fitKey}`}
          fitTarget={layout.bounds}
          fitTargetKey={`full|${fitTargetKey}`}
          fitMinScale={fitMinScale}
          ariaLabel={ariaLabel}
        >
          <ReviewGraph
            layout={layout}
            onOpenNeighbor={onOpenNeighbor}
            onFocusSymbol={onFocusSymbol}
            explainedIds={explainedIds}
            onSeeAllChanges={onSeeAllChanges}
          />
        </FlowViewport>
      </div>

      <footer className="review-full-foot">
        <div className="review-full-focus">
          <KindGlyph kind={node.kind} size="xs" />
          <span className="review-full-focus-name" title={node.qualifiedName || node.name}>
            {node.name}
          </span>
          <span className={`review-gbadge is-${focusSymbol.change}`}>
            {changeKindLabel(focusSymbol.change)}
          </span>
          <span className="review-stats">
            <span className="review-add">+{focusSymbol.additions}</span>{" "}
            <span className="review-del">−{focusSymbol.deletions}</span>
          </span>
          <span className="review-full-focus-loc" title={`${node.filePath}:${node.startLine}`}>
            {loc}
          </span>
        </div>

        <div className="review-full-actions">
          <button
            type="button"
            className={`btn btn-ghost btn-sm review-mark-btn${focusReviewed ? " is-reviewed" : ""}`}
            aria-pressed={focusReviewed}
            onClick={onToggleReviewed}
            title={
              focusReviewed ? t("Mark as not reviewed") : t("Mark this change as reviewed")
            }
          >
            <Check size={13} aria-hidden="true" />{" "}
            {focusReviewed ? t("Reviewed") : t("Mark reviewed")}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm review-explain-all-btn"
            onClick={onExplainFocused}
            disabled={!hasAgent || batchRunning}
            title={
              !hasAgent
                ? t("Install a coding-agent CLI to explain changes")
                : batchRunning
                  ? t("Explanation in progress…")
                  : t("Explain this change with your local coding agent")
            }
          >
            {batchRunning ? (
              <LoaderCircle size={13} className="spin" aria-hidden="true" />
            ) : (
              <Sparkles size={13} aria-hidden="true" />
            )}
            {batchRunning ? t("Explaining…") : t("Explain change")}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() =>
              onOpenPreview(focusSymbol.node.filePath, focusSymbol.node.startLine, focusSymbol.node.endLine)
            }
            title={t("Open {path} in the file preview", {
              path: focusSymbol.node.filePath,
            })}
          >
            <FileCode size={13} aria-hidden="true" /> {t("Open file")}
          </button>
          <button
            type="button"
            className="btn btn-quiet btn-sm"
            onClick={onClose}
            title={t("Exit full-page graph")}
          >
            <ArrowLeft size={13} aria-hidden="true" /> {t("Back to review")}
          </button>
        </div>
      </footer>
    </div>,
    document.body,
  );
}
