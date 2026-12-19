import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { Maximize2, ZoomIn, ZoomOut } from "lucide-react";
import { clamp } from "../../lib/format";
import { useI18n } from "../../i18n";
import type { FlowBounds } from "./flowPaths";

/** Legible lower bounds for automatic "fit" (Focus follows one path, All the whole graph). */
export const MIN_FOCUS_FIT_SCALE = 0.7;
export const MIN_ALL_FIT_SCALE = 0.55;
/** Manual zoom range (wheel / buttons / keys). */
export const MIN_ZOOM_SCALE = 0.35;
export const MAX_ZOOM_SCALE = 1.6;
export const FIT_PAD = 16;
const ZOOM_STEP = 1.25;
const ANIM_MS = 220;
const DOT_PITCH = 20;

export interface ViewTransform {
  x: number;
  y: number;
  scale: number;
}

/**
 * Fit `bounds` (canvas coordinates) into the viewport, centered. Never zooms in
 * past 100%. When the raw scale would fall below `minScale` we keep the legible
 * floor and center the bounds instead (the hidden surroundings may go negative).
 */
export function computeFitTransform(
  viewportW: number,
  viewportH: number,
  bounds: FlowBounds,
  minScale: number,
  pad: number = FIT_PAD,
): ViewTransform {
  const availW = Math.max(1, viewportW - pad * 2);
  const availH = Math.max(1, viewportH - pad * 2);
  const raw = Math.min(availW / Math.max(1, bounds.w), availH / Math.max(1, bounds.h));
  const scale = clamp(raw, minScale, 1);
  const cx = bounds.x + bounds.w / 2;
  const cy = bounds.y + bounds.h / 2;
  return {
    scale,
    x: viewportW / 2 - cx * scale,
    y: viewportH / 2 - cy * scale,
  };
}

interface FlowViewportProps {
  contentWidth: number;
  contentHeight: number;
  /** Structural identity of the graph (start/depth/layout); changes refit immediately. */
  fitKey: string;
  /** Canvas-space box the camera fits: active path/prefix in Focus, whole graph in All. */
  fitTarget: FlowBounds;
  /** Identity of `fitTarget`; changing it recenters (refit when near fit). */
  fitTargetKey: string;
  /** Legible floor for automatic fit scales. */
  fitMinScale: number;
  ariaLabel: string;
  children: ReactNode;
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : null;
  if (!el) return false;
  return Boolean(el.closest("button, a, input, select, textarea, [data-flow-no-pan]"));
}

/**
 * Pan/zoom camera for the call-flow canvas. Pointer-drag on empty space pans,
 * wheel / pinch zooms around the cursor, and the floating controls (or +, -, 0
 * while focused) zoom and fit.
 *
 * Camera rules:
 *  - structural change (new start/depth/layout): snap to fit the current target
 *  - target change (path/prefix/Focus↔All): smooth fit when the camera was at
 *    fit, otherwise center the new target at the current zoom
 *  - resize (inspector/sidebar/window): refit when untouched, else keep the
 *    world point at the viewport center anchored (same zoom, no jump)
 */
export function FlowViewport({
  contentWidth,
  contentHeight,
  fitKey,
  fitTarget,
  fitTargetKey,
  fitMinScale,
  ariaLabel,
  children,
}: FlowViewportProps) {
  const { t } = useI18n();
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<ViewTransform | null>(null);
  const [view, setView] = useState<ViewTransform | null>(null);
  viewRef.current = view;

  const [size, setSize] = useState({ w: 0, h: 0 });
  const [dragging, setDragging] = useState(false);
  const [animating, setAnimating] = useState(false);

  const userAdjustedRef = useRef(false);
  const lastSizeRef = useRef({ w: 0, h: 0 });
  const lastFitKeyRef = useRef<string | null>(null);
  const lastContentKeyRef = useRef<string>("");
  const lastTargetKeyRef = useRef<string | null>(null);
  const lastFitScaleRef = useRef<number | null>(null);
  const animTimerRef = useRef<number | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);

  const stopAnim = useCallback(() => {
    if (animTimerRef.current !== null) {
      window.clearTimeout(animTimerRef.current);
      animTimerRef.current = null;
    }
    setAnimating(false);
  }, []);

  const startAnim = useCallback(() => {
    if (animTimerRef.current !== null) window.clearTimeout(animTimerRef.current);
    setAnimating(true);
    animTimerRef.current = window.setTimeout(() => {
      animTimerRef.current = null;
      setAnimating(false);
    }, ANIM_MS + 40);
  }, []);

  useEffect(
    () => () => {
      if (animTimerRef.current !== null) window.clearTimeout(animTimerRef.current);
    },
    [],
  );

  // Track the viewport's rendered size (inspector open/close, window resizes).
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const w = Math.round(rect.width * 100) / 100;
      const h = Math.round(rect.height * 100) / 100;
      setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Camera updates for structural changes, target changes and resizes.
  useEffect(() => {
    if (size.w <= 0 || size.h <= 0) return;
    const prev = viewRef.current;
    const prevSize = lastSizeRef.current;
    const contentKey = `${contentWidth}x${contentHeight}`;
    const firstMeasure = prevSize.w <= 0;
    const sizeChanged =
      !firstMeasure &&
      (Math.abs(prevSize.w - size.w) > 0.5 || Math.abs(prevSize.h - size.h) > 0.5);
    const structural = lastFitKeyRef.current !== fitKey || lastContentKeyRef.current !== contentKey;
    const targetChanged = lastTargetKeyRef.current !== fitTargetKey;

    lastSizeRef.current = { w: size.w, h: size.h };
    lastFitKeyRef.current = fitKey;
    lastContentKeyRef.current = contentKey;
    lastTargetKeyRef.current = fitTargetKey;

    const fitNow = () => computeFitTransform(size.w, size.h, fitTarget, fitMinScale);

    if (!prev || firstMeasure || structural) {
      const next = fitNow();
      userAdjustedRef.current = false;
      lastFitScaleRef.current = next.scale;
      stopAnim();
      setView(next);
      return;
    }

    let next = prev;
    let dirty = false;

    if (targetChanged) {
      const nextFit = fitNow();
      const prevFit = lastFitScaleRef.current;
      const closeToFit =
        prevFit != null && Math.abs(prev.scale - prevFit) <= Math.max(0.08, prevFit * 0.12);
      if (closeToFit) {
        next = nextFit;
        userAdjustedRef.current = false;
      } else {
        const cx = fitTarget.x + fitTarget.w / 2;
        const cy = fitTarget.y + fitTarget.h / 2;
        next = {
          scale: prev.scale,
          x: size.w / 2 - cx * prev.scale,
          y: size.h / 2 - cy * prev.scale,
        };
      }
      lastFitScaleRef.current = nextFit.scale;
      dirty = true;
    }

    if (sizeChanged) {
      if (!userAdjustedRef.current) {
        next = fitNow();
        lastFitScaleRef.current = next.scale;
      } else {
        // Keep the world point at the viewport center fixed across the resize.
        const wx = (prevSize.w / 2 - next.x) / next.scale;
        const wy = (prevSize.h / 2 - next.y) / next.scale;
        next = {
          scale: next.scale,
          x: size.w / 2 - wx * next.scale,
          y: size.h / 2 - wy * next.scale,
        };
      }
      dirty = true;
    }

    if (!dirty) return;
    if (targetChanged && !sizeChanged) startAnim();
    else stopAnim();
    setView(next);
  }, [
    size.w,
    size.h,
    fitKey,
    fitTargetKey,
    fitTarget.x,
    fitTarget.y,
    fitTarget.w,
    fitTarget.h,
    fitMinScale,
    contentWidth,
    contentHeight,
    stopAnim,
    startAnim,
  ]);

  // Wheel / trackpad: zoom around the pointer (plain wheel or pinch).
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      stopAnim();
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rect.height : 1;
      const delta = e.deltaY * unit;
      const k = e.ctrlKey || e.metaKey ? 0.01 : 0.0018;
      const factor = clamp(Math.exp(-delta * k), 0.72, 1.4);
      userAdjustedRef.current = true;
      setView((v) => {
        if (!v) return v;
        const nextScale = clamp(v.scale * factor, MIN_ZOOM_SCALE, MAX_ZOOM_SCALE);
        if (nextScale === v.scale) return v;
        const wx = (px - v.x) / v.scale;
        const wy = (py - v.y) / v.scale;
        return { scale: nextScale, x: px - wx * nextScale, y: py - wy * nextScale };
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [stopAnim]);

  const zoomAtCenter = useCallback(
    (factor: number) => {
      const el = viewportRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const cx = rect.width / 2;
      const cy = rect.height / 2;
      userAdjustedRef.current = true;
      startAnim();
      setView((prev) => {
        if (!prev) return prev;
        const nextScale = clamp(prev.scale * factor, MIN_ZOOM_SCALE, MAX_ZOOM_SCALE);
        if (nextScale === prev.scale) return prev;
        const wx = (cx - prev.x) / prev.scale;
        const wy = (cy - prev.y) / prev.scale;
        return { scale: nextScale, x: cx - wx * nextScale, y: cy - wy * nextScale };
      });
    },
    [startAnim],
  );

  const fitView = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const next = computeFitTransform(rect.width, rect.height, fitTarget, fitMinScale);
    userAdjustedRef.current = false;
    lastFitScaleRef.current = next.scale;
    startAnim();
    setView(next);
  }, [fitTarget, fitMinScale, startAnim]);

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (isInteractiveTarget(e.target)) return;
    const current = viewRef.current;
    if (!current) return;
    stopAnim();
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: current.x,
      originY: current.y,
      moved: false,
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Pointer capture can fail if the pointer is already gone; dragging still works.
    }
    setDragging(true);
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < 3) return;
      drag.moved = true;
      userAdjustedRef.current = true;
    }
    setView((prev) => (prev ? { ...prev, x: drag.originX + dx, y: drag.originY + dy } : prev));
  };

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    setDragging(false);
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "+" || e.key === "=") {
      e.preventDefault();
      zoomAtCenter(ZOOM_STEP);
    } else if (e.key === "-" || e.key === "_") {
      e.preventDefault();
      zoomAtCenter(1 / ZOOM_STEP);
    } else if (e.key === "0") {
      e.preventDefault();
      fitView();
    }
  };

  const handleDoubleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (isInteractiveTarget(e.target)) return;
    fitView();
  };

  const scale = view?.scale ?? 1;
  const viewportStyle: CSSProperties = {
    backgroundSize: `${DOT_PITCH * scale}px ${DOT_PITCH * scale}px`,
    backgroundPosition: `${view?.x ?? 0}px ${view?.y ?? 0}px`,
  };
  const stageStyle: CSSProperties | undefined = view
    ? {
        width: contentWidth,
        height: contentHeight,
        transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
      }
    : undefined;
  const atMin = !view || view.scale <= MIN_ZOOM_SCALE + 0.0001;
  const atMax = !view || view.scale >= MAX_ZOOM_SCALE - 0.0001;

  return (
    <div
      ref={viewportRef}
      className={`flow-graph-viewport${dragging ? " is-dragging" : ""}`}
      style={viewportStyle}
      tabIndex={0}
      role="application"
      aria-label={ariaLabel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onKeyDown={handleKeyDown}
      onDoubleClick={handleDoubleClick}
    >
      {view ? (
        <div
          className="flow-graph-stage"
          style={stageStyle}
          data-animating={animating ? "true" : undefined}
        >
          {children}
        </div>
      ) : null}

      <div
        className="flow-vp-controls"
        data-flow-no-pan
        onPointerDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className="flow-vp-btn"
          onClick={() => zoomAtCenter(1 / ZOOM_STEP)}
          disabled={atMin}
          title={t("Zoom out (−)")}
          aria-label={t("Zoom out")}
        >
          <ZoomOut size={14} aria-hidden="true" />
        </button>
        <span className="flow-vp-zoom" aria-hidden="true">
          {Math.round(scale * 100)}%
        </span>
        <button
          type="button"
          className="flow-vp-btn"
          onClick={() => zoomAtCenter(ZOOM_STEP)}
          disabled={atMax}
          title={t("Zoom in (+)")}
          aria-label={t("Zoom in")}
        >
          <ZoomIn size={14} aria-hidden="true" />
        </button>
        <span className="flow-vp-sep" aria-hidden="true" />
        <button
          type="button"
          className="flow-vp-btn"
          onClick={fitView}
          title={t("Fit to view (0)")}
          aria-label={t("Fit to view")}
        >
          <Maximize2 size={13} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
