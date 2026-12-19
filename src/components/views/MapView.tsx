import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  AlertTriangle,
  FolderSearch,
  LoaderCircle,
  Maximize2,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import { clamp, formatNumber } from "../../lib/format";
import {
  MAP_LABEL_X,
  MAP_LABEL_Y,
  MAP_META_X,
  MAP_META_Y,
  MAP_MIN_POS,
  clearMapPositions,
  findFreeMapY,
  layoutMap,
  mapEdgeTitle,
  mapLayoutSignature,
  readMapPositions,
  resolveMapPositions,
  writeMapPositions,
  type MapBox,
  type MapEdge,
  type MapLayout,
  type MapPosition,
} from "../../lib/mapLayout";
import { normalizeFolderPath } from "../../lib/tree";
import { useElementSize } from "../../hooks/useElementSize";
import { tCount, useI18n } from "../../i18n";
import type { MapPayload } from "../../types/wire";
import type { Selection } from "../../types/ui";

interface MapViewProps {
  map: MapPayload | null;
  loading: boolean;
  error: string | null;
  depth: number;
  onDepthChange: (depth: number) => void;
  onRetry: () => void;
  selection: Selection | null;
  onSelectFolder: (path: string) => void;
  projectName: string;
}

interface Transform {
  x: number;
  y: number;
  k: number;
}

interface DragSession {
  id: string;
  path: string;
  pointerId: number;
  startX: number;
  startY: number;
  originX: number;
  originY: number;
  x: number;
  y: number;
  moved: boolean;
}

const MIN_ZOOM = 0.18;
const MAX_ZOOM = 3;
const DRAG_THRESHOLD = 4;
/** Above this many edges the map is "dense": count labels only show on hover. */
const DENSE_EDGE_COUNT = 12;

/** Layered module dependency map rendered as SVG with pan/zoom, node dragging and obstacle-routed edges. */
export function MapView({
  map,
  loading,
  error,
  depth,
  onDepthChange,
  onRetry,
  selection,
  onSelectFolder,
  projectName,
}: MapViewProps) {
  const { t, lang } = useI18n();
  const baseLayout = useMemo(() => layoutMap(map), [map, lang]);
  const signature = useMemo(() => mapLayoutSignature(map), [map]);
  // Changes whenever the computed layout changes (map, depth, language-driven widths).
  const baseKey = `${signature}|${lang}|${Math.round(baseLayout.width * 10)}|${baseLayout.boxes.length}`;

  const [containerRef, size] = useElementSize<HTMLDivElement>();
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const [reservedTop, setReservedTop] = useState(84);
  const [transform, setTransform] = useState<Transform>({ x: 0, y: 0, k: 1 });
  const [panning, setPanning] = useState(false);
  const panRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const fittedRef = useRef("");
  const hadSizeRef = useRef(false);
  const lastSizeRef = useRef("");
  const lastTopRef = useRef("");
  const userAdjustedRef = useRef(false);

  // Custom (dragged) positions are keyed by a stable layout signature and persisted.
  const [positionsState, setPositionsState] = useState<{
    sig: string;
    baseKey: string;
    custom: Record<string, MapPosition>;
  }>(() => ({
    sig: signature,
    baseKey,
    custom: resolveMapPositions(baseLayout.boxes, readMapPositions(signature)),
  }));
  const [livePos, setLivePos] = useState<{ id: string; x: number; y: number } | null>(null);
  if (positionsState.baseKey !== baseKey) {
    // A new map/depth reloads saved positions; a same-map width change (language switch)
    // re-validates the current positions against the new box geometry so nothing overlaps.
    const source = positionsState.sig === signature ? positionsState.custom : readMapPositions(signature);
    setPositionsState({
      sig: signature,
      baseKey,
      custom: resolveMapPositions(baseLayout.boxes, source),
    });
    setLivePos(null);
  }
  const customPositions = positionsState.custom;
  const hasCustom = Object.keys(customPositions).length > 0;

  const effectivePositions = useMemo(() => {
    if (!livePos) return customPositions;
    return { ...customPositions, [livePos.id]: { x: livePos.x, y: livePos.y } };
  }, [customPositions, livePos]);
  const hasPositions = Object.keys(effectivePositions).length > 0;
  const layout = useMemo(
    () => (hasPositions ? layoutMap(map, { positions: effectivePositions }) : baseLayout),
    [map, lang, hasPositions, effectivePositions, baseLayout],
  );

  // Drag / hover state.
  const dragRef = useRef<DragSession | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [hoverModule, setHoverModule] = useState<string | null>(null);
  const rafRef = useRef<number | null>(null);
  const pendingPosRef = useRef<{ id: string; x: number; y: number } | null>(null);

  // Always-fresh values for event handlers and fit calls.
  const transformRef = useRef(transform);
  transformRef.current = transform;
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const latestRef = useRef({ signature, baseKey, custom: customPositions, boxPath: onSelectFolder });
  latestRef.current = { signature, baseKey, custom: customPositions, boxPath: onSelectFolder };

  useEffect(
    () => () => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
    },
    [],
  );

  // Keep the fit target fresh without re-fitting on drag updates.
  const fitLayoutRef = useRef(layout);
  fitLayoutRef.current = layout;
  const layoutSourceKey = `${map?.depth ?? 0}|${signature}`;

  // Keep the fitted graph clear of the floating toolbar (its height varies with wrapping / copy).
  useEffect(() => {
    const el = toolbarRef.current;
    if (!el) return;
    const update = () => {
      const next = Math.round(el.offsetTop + el.offsetHeight + 10);
      setReservedTop((prev) => (Math.abs(prev - next) > 1 ? next : prev));
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const applyFit = useCallback(
    (lay: MapLayout) => {
      if (lay.width <= 0 || lay.height <= 0 || size.width <= 0 || size.height <= 0) return;
      const padX = 36;
      const padY = 24;
      const top = reservedTop;
      const availW = Math.max(80, size.width - padX * 2);
      const availH = Math.max(80, size.height - padY * 2 - top);
      const k = clamp(Math.min(availW / lay.width, availH / lay.height), MIN_ZOOM, 1.1);
      const x = (size.width - lay.width * k) / 2;
      const y = Math.max(top, top + (availH - lay.height * k) / 2);
      setTransform({ x, y, k });
    },
    [size.width, size.height, reservedTop],
  );

  useEffect(() => {
    if (size.width <= 0 || size.height <= 0) return;
    const firstSize = !hadSizeRef.current;
    const layoutChanged = fittedRef.current !== layoutSourceKey;
    const sizeKey = `${Math.round(size.width)}x${Math.round(size.height)}`;
    const sizeChanged = lastSizeRef.current !== sizeKey;
    const topKey = String(reservedTop);
    const topChanged = hadSizeRef.current && lastTopRef.current !== topKey;
    // Refit on a new map/depth or first measure; on container/toolbar resize only when the
    // user hasn't zoomed or panned.
    const needsRefit =
      layoutChanged || firstSize || ((sizeChanged || topChanged) && !userAdjustedRef.current);
    if (!needsRefit) return;
    hadSizeRef.current = true;
    fittedRef.current = layoutSourceKey;
    lastSizeRef.current = sizeKey;
    lastTopRef.current = topKey;
    userAdjustedRef.current = false;
    applyFit(fitLayoutRef.current);
  }, [layoutSourceKey, size.width, size.height, reservedTop, applyFit]);

  // Native wheel listener so we can preventDefault and zoom toward the cursor.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      userAdjustedRef.current = true;
      const rect = el.getBoundingClientRect();
      const px = ev.clientX - rect.left;
      const py = ev.clientY - rect.top;
      const factor = Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0016));
      setTransform((prev) => {
        const k = clamp(prev.k * factor, MIN_ZOOM, MAX_ZOOM);
        const ratio = k / prev.k;
        return { k, x: px - (px - prev.x) * ratio, y: py - (py - prev.y) * ratio };
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [containerRef]);

  const zoomBy = (factor: number) => {
    userAdjustedRef.current = true;
    setTransform((prev) => {
      const k = clamp(prev.k * factor, MIN_ZOOM, MAX_ZOOM);
      const ratio = k / prev.k;
      const cx = size.width / 2;
      const cy = size.height / 2;
      return { k, x: cx - (cx - prev.x) * ratio, y: cy - (cy - prev.y) * ratio };
    });
  };

  // ---- Background pan (only when the gesture starts on empty canvas) ----

  const onCanvasPointerDown = (ev: ReactPointerEvent<SVGSVGElement>) => {
    if (ev.button !== 0) return;
    const target = ev.target as Element;
    if (target.closest("[data-map-module]")) return;
    panRef.current = { pointerId: ev.pointerId, x: ev.clientX, y: ev.clientY };
    try {
      ev.currentTarget.setPointerCapture(ev.pointerId);
    } catch {
      // ignore
    }
    setPanning(true);
  };

  const onCanvasPointerMove = (ev: ReactPointerEvent<SVGSVGElement>) => {
    const d = panRef.current;
    if (!d || d.pointerId !== ev.pointerId) return;
    const dx = ev.clientX - d.x;
    const dy = ev.clientY - d.y;
    d.x = ev.clientX;
    d.y = ev.clientY;
    userAdjustedRef.current = true;
    setTransform((prev) => ({ ...prev, x: prev.x + dx, y: prev.y + dy }));
  };

  const endCanvasPan = (ev: ReactPointerEvent<SVGSVGElement>) => {
    const d = panRef.current;
    if (!d) return;
    panRef.current = null;
    setPanning(false);
    try {
      ev.currentTarget.releasePointerCapture(d.pointerId);
    } catch {
      // ignore
    }
  };

  // ---- Node dragging (pointer capture on the module group) ----

  const scheduleLivePos = (next: { id: string; x: number; y: number }) => {
    pendingPosRef.current = next;
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      const pending = pendingPosRef.current;
      pendingPosRef.current = null;
      if (pending) setLivePos(pending);
    });
  };

  const handleBoxPointerDown = (ev: ReactPointerEvent<SVGGElement>, box: MapBox) => {
    if (ev.button !== 0) return;
    ev.stopPropagation();
    dragRef.current = {
      id: box.module.id,
      path: box.module.path,
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      originX: box.x,
      originY: box.y,
      x: box.x,
      y: box.y,
      moved: false,
    };
    try {
      ev.currentTarget.setPointerCapture(ev.pointerId);
    } catch {
      // ignore
    }
  };

  const handleBoxPointerMove = (ev: ReactPointerEvent<SVGGElement>) => {
    const s = dragRef.current;
    if (!s || s.pointerId !== ev.pointerId) return;
    const dxPx = ev.clientX - s.startX;
    const dyPx = ev.clientY - s.startY;
    if (!s.moved) {
      if (Math.hypot(dxPx, dyPx) < DRAG_THRESHOLD) return;
      s.moved = true;
      setDragId(s.id);
      setHoverModule(null);
    }
    const k = transformRef.current.k || 1;
    s.x = Math.round(Math.max(MAP_MIN_POS, s.originX + dxPx / k) * 10) / 10;
    s.y = Math.round(Math.max(MAP_MIN_POS, s.originY + dyPx / k) * 10) / 10;
    scheduleLivePos({ id: s.id, x: s.x, y: s.y });
  };

  const finishBoxDrag = (ev: ReactPointerEvent<SVGGElement>, commit: boolean) => {
    const s = dragRef.current;
    if (!s || s.pointerId !== ev.pointerId) return;
    dragRef.current = null;
    try {
      ev.currentTarget.releasePointerCapture(ev.pointerId);
    } catch {
      // ignore
    }
    if (!s.moved) {
      // Plain click (no drag): select the module and open its folder brief.
      if (commit) latestRef.current.boxPath(s.path);
      return;
    }
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    pendingPosRef.current = null;
    setDragId(null);

    if (!commit) {
      setLivePos(null);
      return;
    }

    // Drop: keep x, nudge y to the nearest free slot so no boxes overlap, then persist.
    const current = layoutRef.current;
    const dragged = current.boxes.find((b) => b.module.id === s.id);
    const obstacles = current.boxes
      .filter((b) => b.module.id !== s.id)
      .map((b) => ({ x: b.x, y: b.y, w: b.w, h: b.h }));
    const resolvedY = dragged
      ? findFreeMapY({ x: s.x, y: s.y, w: dragged.w, h: dragged.h }, obstacles, undefined, MAP_MIN_POS)
      : s.y;
    const nextCustom = {
      ...latestRef.current.custom,
      [s.id]: {
        x: Math.round(s.x * 10) / 10,
        y: Math.round(resolvedY * 10) / 10,
      },
    };
    writeMapPositions(latestRef.current.signature, nextCustom);
    setPositionsState({ sig: latestRef.current.signature, baseKey: latestRef.current.baseKey, custom: nextCustom });
    setLivePos(null);
  };

  const resetLayout = () => {
    if (!map) return;
    dragRef.current = null;
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    pendingPosRef.current = null;
    clearMapPositions(signature);
    setPositionsState({ sig: signature, baseKey, custom: {} });
    setLivePos(null);
    setDragId(null);
    setHoverModule(null);
    userAdjustedRef.current = false;
    applyFit(baseLayout);
  };

  // ---- Rendering helpers ----

  const markerColors = useMemo(
    () => Array.from(new Set(layout.edges.map((e) => e.color))),
    [layout],
  );
  // SVG ids cannot be CSS var() strings; map each edge color (a var()) to a stable id.
  const markerIds = useMemo(
    () => new Map(markerColors.map((color, i) => [color, `map-arrow-${i + 1}`])),
    [markerColors],
  );
  const selectedPath = selection?.kind === "folder" ? normalizeFolderPath(selection.path) : null;
  const selectedModuleId = useMemo(() => {
    if (!selectedPath) return null;
    return layout.boxes.find((b) => normalizeFolderPath(b.module.path) === selectedPath)?.module.id ?? null;
  }, [selectedPath, layout]);
  const hotModuleId = dragId ?? hoverModule ?? selectedModuleId;

  const edgeClass = (e: MapEdge): string => {
    let cls = "map-edge-group";
    if (e.back) cls += " is-back";
    if (hotModuleId) {
      if (e.from.module.id === hotModuleId || e.to.module.id === hotModuleId) cls += " is-hot";
      else cls += " is-dim";
    }
    return cls;
  };

  const svgClass = [
    "map-svg",
    panning ? "is-dragging" : "",
    dragId ? "is-node-drag" : "",
    layout.edges.length > DENSE_EDGE_COUNT ? "is-dense" : "",
    hasCustom || livePos ? "has-custom" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const modules = map?.modules ?? [];
  const showEmpty = !!map && modules.length === 0;

  return (
    <div className="map-view">
      <div className="map-canvas" ref={containerRef}>
        <div className="map-toolbar" ref={toolbarRef}>
          <div className="map-toolbar-row">
            <span className="map-toolbar-title">{t("Module map")}</span>
            <div className="seg" role="group" aria-label={t("Module depth")}>
              {[1, 2, 3].map((d) => (
                <button
                  key={d}
                  type="button"
                  className={`seg-btn${depth === d ? " is-active" : ""}`}
                  onClick={() => onDepthChange(d)}
                  aria-pressed={depth === d}
                  title={t("Folder depth {n}", { n: d })}
                >
                  d{d}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="map-reset-btn"
              onClick={resetLayout}
              disabled={!hasCustom}
              title={t("Restore the automatic module layout")}
              aria-label={t("Reset layout")}
            >
              <RotateCcw size={12} aria-hidden="true" />
              <span>{t("Reset layout")}</span>
            </button>
            {loading ? (
              <span className="map-toolbar-status">
                <LoaderCircle size={12} className="spin" /> {t("Loading…")}
              </span>
            ) : null}
            {error && map ? (
              <span className="map-toolbar-status is-error">
                <AlertTriangle size={12} /> {error}
                <button type="button" className="link-btn" onClick={onRetry}>
                  {t("Retry")}
                </button>
              </span>
            ) : null}
          </div>
          {map ? (
            <div className="map-toolbar-sub">
              {tCount(layout.boxes.length, "{n} module", "{n} modules")} ·{" "}
              {tCount(layout.linkCount, "{n} link", "{n} links")} ·{" "}
              {tCount(map.totalFiles, "{n} file", "{n} files")}
              {map.excludedUncertain > 0
                ? ` · ${t("{n} uncertain excluded", {
                    n: formatNumber(map.excludedUncertain),
                  })}`
                : ""}
            </div>
          ) : null}
        </div>

        {!map && loading ? (
          <div className="view-state">
            <LoaderCircle size={18} className="spin" />
            <div className="view-state-title">{t("Building module map…")}</div>
          </div>
        ) : null}

        {!map && error && !loading ? (
          <div className="view-state">
            <AlertTriangle size={20} className="view-state-icon view-state-icon--error" />
            <div className="view-state-title">{t("Couldn’t load the module map")}</div>
            <div className="view-state-text">{error}</div>
            <button type="button" className="btn btn-ghost" onClick={onRetry}>
              <RefreshCw size={13} /> {t("Retry")}
            </button>
          </div>
        ) : null}

        {showEmpty ? (
          <div className="view-state">
            <FolderSearch size={22} className="view-state-icon" />
            <div className="view-state-title">
              {t("No modules at depth {depth}", { depth })}
            </div>
            <div className="view-state-text">
              {t("Try another folder depth, or reindex the project if files were added recently.")}
            </div>
          </div>
        ) : null}

        {layout.boxes.length > 0 ? (
          <svg
            className={svgClass}
            onPointerDown={onCanvasPointerDown}
            onPointerMove={onCanvasPointerMove}
            onPointerUp={endCanvasPan}
            onPointerCancel={endCanvasPan}
            role="application"
            aria-label={t("Module map for {name}", { name: projectName })}
          >
            <defs>
              {markerColors.map((color, i) => (
                <marker
                  key={color}
                  id={`map-arrow-${i + 1}`}
                  viewBox="0 0 8 8"
                  refX="7"
                  refY="4"
                  markerWidth="6.5"
                  markerHeight="6.5"
                  orient="auto"
                >
                  <path d="M0,0.7 L7.5,4 L0,7.3 Z" style={{ fill: color }} />
                </marker>
              ))}
            </defs>
            <rect className="map-bg" x="0" y="0" width="100%" height="100%" fill="transparent" />
            <g transform={`translate(${transform.x} ${transform.y}) scale(${transform.k})`}>
              {/* Edges paint first so opaque node boxes always sit above them. */}
              <g className="map-edge-layer">
                {layout.edges.map((e) => (
                  <g key={e.key} className={edgeClass(e)}>
                    <path
                      className="map-edge-hit"
                      d={e.path}
                      fill="none"
                      stroke="transparent"
                      strokeWidth={Math.max(16, e.width + 12)}
                      pointerEvents="stroke"
                    />
                    <path
                      className="map-edge"
                      d={e.path}
                      fill="none"
                      style={{ stroke: e.color }}
                      strokeWidth={e.width}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      markerEnd={`url(#${markerIds.get(e.color) ?? "map-arrow-1"})`}
                    />
                    <text className="map-edge-count" x={e.labelX} y={e.labelY} textAnchor="middle">
                      {e.link.count}
                    </text>
                    <title>{mapEdgeTitle(e)}</title>
                  </g>
                ))}
              </g>
              <g className="map-node-layer">
                {layout.boxes.map((box) => {
                  const selected = selectedModuleId === box.module.id;
                  const isDragging = dragId === box.module.id;
                  const cls = `map-box-group${selected ? " is-selected" : ""}${
                    isDragging ? " is-dragging" : ""
                  }`;
                  return (
                    <g
                      key={box.module.id}
                      data-map-module
                      data-module-id={box.module.id}
                      className={cls}
                      transform={`translate(${box.x} ${box.y})`}
                      role="button"
                      tabIndex={0}
                      aria-label={t("Module {label}", { label: box.label })}
                      onPointerDown={(ev) => handleBoxPointerDown(ev, box)}
                      onPointerMove={handleBoxPointerMove}
                      onPointerUp={(ev) => finishBoxDrag(ev, true)}
                      onPointerCancel={(ev) => finishBoxDrag(ev, false)}
                      onPointerEnter={() => {
                        if (!dragRef.current) setHoverModule(box.module.id);
                      }}
                      onPointerLeave={() => {
                        setHoverModule((prev) => (prev === box.module.id ? null : prev));
                      }}
                      onKeyDown={(ev) => {
                        if (ev.key === "Enter" || ev.key === " ") {
                          ev.preventDefault();
                          onSelectFolder(box.module.path);
                        }
                      }}
                    >
                      <title>
                        {t(
                          "{path}\n{files} · {symbols} · {dependents}\nClick to select this folder and open its brief",
                          {
                            path: box.module.path,
                            files: tCount(box.module.fileCount, "{n} file", "{n} files"),
                            symbols: tCount(box.module.symbolCount, "{n} symbol", "{n} symbols"),
                            dependents: tCount(
                              box.module.dependents,
                              "{n} dependent",
                              "{n} dependents",
                            ),
                          },
                        )}
                      </title>
                      <rect className="map-box" width={box.w} height={box.h} rx={4} />
                      <rect className="map-box-spine" width={3} height={box.h} rx={1.5} />
                      <g
                        transform={`translate(${MAP_LABEL_X - 17} ${MAP_LABEL_Y - 10})`}
                        className="map-folder-icon"
                        aria-hidden="true"
                      >
                        <path d="M0 2.4 C0 1.6 0.6 1 1.4 1 H4.1 L5.7 2.8 H10.6 C11.4 2.8 12 3.4 12 4.2 V10 C12 10.8 11.4 11.4 10.6 11.4 H1.4 C0.6 11.4 0 10.8 0 10 Z" />
                      </g>
                      <text className="map-box-label" x={MAP_LABEL_X} y={MAP_LABEL_Y}>
                        {box.labelText}
                      </text>
                      <text className="map-box-meta" x={MAP_META_X} y={MAP_META_Y}>
                        {box.metaText}
                      </text>
                    </g>
                  );
                })}
              </g>
            </g>
          </svg>
        ) : null}

        {layout.boxes.length > 0 ? (
          <>
            <div className="map-footnote">
              {t("Drag modules to rearrange · click to open · scroll to zoom · dashed edges are back-edges")}
            </div>
            <div className="map-zoom">
              <button
                type="button"
                className="map-zoom-btn"
                onClick={() => zoomBy(1.25)}
                title={t("Zoom in")}
                aria-label={t("Zoom in")}
              >
                <Plus size={14} />
              </button>
              <button
                type="button"
                className="map-zoom-btn"
                onClick={() => zoomBy(0.8)}
                title={t("Zoom out")}
                aria-label={t("Zoom out")}
              >
                <Minus size={14} />
              </button>
              <button
                type="button"
                className="map-zoom-btn"
                onClick={() => {
                  userAdjustedRef.current = false;
                  applyFit(layoutRef.current);
                }}
                title={t("Fit to screen")}
                aria-label={t("Fit to screen")}
              >
                <Maximize2 size={13} />
              </button>
              <span className="map-zoom-pct" title={t("Zoom level")}>
                {Math.round(transform.k * 100)}%
              </span>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}
