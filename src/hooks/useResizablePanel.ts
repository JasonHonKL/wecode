// Resizable side-panel state + pointer/keyboard handlers.
// Width is clamped, persisted to localStorage and restorable by double-click.
// The handle is rendered by the caller (see components/PanelResizeHandle.tsx).

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEventHandler,
  type PointerEvent as ReactPointerEvent,
} from "react";

export interface ResizablePanelOptions {
  /** localStorage key, e.g. "wecode.sidebarWidth". */
  storageKey: string;
  defaultWidth: number;
  min: number;
  max: number;
  /** Which inner edge of the panel the handle sits on: "right" for a left sidebar, "left" for a right inspector. */
  edge: "left" | "right";
  /** Accessible label for the separator, e.g. "Resize sidebar". */
  label: string;
}

export interface ResizeHandleProps {
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerMove: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerUp: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerCancel: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onLostPointerCapture: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onDoubleClick: MouseEventHandler<HTMLDivElement>;
  onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => void;
  role: "separator";
  tabIndex: number;
  "aria-orientation": "vertical";
  "aria-label": string;
  "aria-valuenow": number;
  "aria-valuemin": number;
  "aria-valuemax": number;
  "aria-valuetext": string;
  title: string;
}

export interface ResizablePanelApi {
  width: number;
  dragging: boolean;
  reset: () => void;
  handleProps: ResizeHandleProps;
}

const clampValue = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

function readStoredWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    if (typeof window !== "undefined") {
      const raw = window.localStorage.getItem(key);
      if (raw != null) {
        const n = Number.parseFloat(raw);
        if (Number.isFinite(n)) return Math.round(clampValue(n, min, max));
      }
    }
  } catch {
    // localStorage can be unavailable — fall back to the default width.
  }
  return Math.round(clampValue(fallback, min, max));
}

interface DragState {
  pointerId: number;
  startX: number;
  startWidth: number;
}

export function useResizablePanel({
  storageKey,
  defaultWidth,
  min,
  max,
  edge,
  label,
}: ResizablePanelOptions): ResizablePanelApi {
  const safeMin = Math.min(min, max);
  const safeMax = Math.max(min, max);
  const defaultClamped = Math.round(clampValue(defaultWidth, safeMin, safeMax));

  const [width, setWidth] = useState<number>(() =>
    readStoredWidth(storageKey, defaultClamped, safeMin, safeMax),
  );
  const [dragging, setDragging] = useState(false);
  const widthRef = useRef(width);
  const dragRef = useRef<DragState | null>(null);

  useEffect(() => {
    widthRef.current = width;
  }, [width]);

  // Persist width (bounded; ignores storage failures).
  useEffect(() => {
    try {
      window.localStorage.setItem(storageKey, String(width));
    } catch {
      // ignore quota/privacy errors
    }
  }, [storageKey, width]);

  // While dragging: force col-resize cursor, disable text selection, block iframes/pointer issues.
  useEffect(() => {
    if (!dragging) return;
    const body = document.body;
    const prevCursor = body.style.cursor;
    const prevUserSelect = body.style.userSelect;
    const prevWebkitUserSelect = body.style.getPropertyValue("-webkit-user-select");
    body.style.cursor = "col-resize";
    body.style.userSelect = "none";
    body.style.setProperty("-webkit-user-select", "none");
    body.classList.add("is-panel-resizing");

    const onBlur = () => {
      dragRef.current = null;
      setDragging(false);
    };
    window.addEventListener("blur", onBlur);

    return () => {
      window.removeEventListener("blur", onBlur);
      body.style.cursor = prevCursor;
      body.style.userSelect = prevUserSelect;
      if (prevWebkitUserSelect) body.style.setProperty("-webkit-user-select", prevWebkitUserSelect);
      else body.style.removeProperty("-webkit-user-select");
      body.classList.remove("is-panel-resizing");
    };
  }, [dragging]);

  const onPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (!e.isPrimary) return;
    e.preventDefault();
    const el = e.currentTarget;
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      // pointer capture is best-effort
    }
    dragRef.current = { pointerId: e.pointerId, startX: e.clientX, startWidth: widthRef.current };
    setDragging(true);
    try {
      el.focus({ preventScroll: true });
    } catch {
      // ignore focus failures
    }
  }, []);

  const onPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      const dx = e.clientX - drag.startX;
      const delta = edge === "right" ? dx : -dx;
      const next = Math.round(clampValue(drag.startWidth + delta, safeMin, safeMax));
      setWidth((prev) => (prev === next ? prev : next));
    },
    [edge, safeMin, safeMax],
  );

  const endDrag = useCallback((e?: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    if (e && e.pointerId !== drag.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    const el = e?.currentTarget;
    if (el) {
      try {
        if (typeof el.hasPointerCapture === "function" && el.hasPointerCapture(drag.pointerId)) {
          el.releasePointerCapture(drag.pointerId);
        }
      } catch {
        // ignore
      }
    }
  }, []);

  const reset = useCallback(() => {
    dragRef.current = null;
    setDragging(false);
    setWidth(defaultClamped);
  }, [defaultClamped]);

  // Settings → "Reset panel widths" clears stored widths and broadcasts this event.
  useEffect(() => {
    const onLayoutReset = () => reset();
    window.addEventListener("wecode:layout-reset", onLayoutReset);
    return () => window.removeEventListener("wecode:layout-reset", onLayoutReset);
  }, [reset]);

  const onKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (e.altKey || e.metaKey || e.ctrlKey) return;
      const step = 16;
      let next: number | null = null;
      if (e.key === "ArrowLeft") {
        next = widthRef.current + (edge === "right" ? -step : step);
      } else if (e.key === "ArrowRight") {
        next = widthRef.current + (edge === "right" ? step : -step);
      } else if (e.key === "Home") {
        next = safeMin;
      } else if (e.key === "End") {
        next = safeMax;
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        reset();
        return;
      } else {
        return;
      }
      e.preventDefault();
      setWidth(Math.round(clampValue(next, safeMin, safeMax)));
    },
    [edge, safeMin, safeMax, reset],
  );

  const handleProps = useMemo<ResizeHandleProps>(
    () => ({
      onPointerDown,
      onPointerMove,
      onPointerUp: endDrag,
      onPointerCancel: endDrag,
      onLostPointerCapture: endDrag,
      onDoubleClick: reset,
      onKeyDown,
      role: "separator",
      tabIndex: 0,
      "aria-orientation": "vertical",
      "aria-label": label,
      "aria-valuenow": width,
      "aria-valuemin": safeMin,
      "aria-valuemax": safeMax,
      "aria-valuetext": `${width} pixels`,
      title: `${label} — drag to resize, double-click to reset`,
    }),
    [onPointerDown, onPointerMove, endDrag, reset, onKeyDown, label, width, safeMin, safeMax],
  );

  return { width, dragging, reset, handleProps };
}
