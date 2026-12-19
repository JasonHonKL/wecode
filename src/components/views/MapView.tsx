import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  AlertTriangle,
  FolderSearch,
  LoaderCircle,
  Maximize2,
  Minus,
  Plus,
  RefreshCw,
} from "lucide-react";
import { clamp, formatNumber, truncate } from "../../lib/format";
import { layoutMap, mapEdgeTitle } from "../../lib/mapLayout";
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

const MIN_ZOOM = 0.18;
const MAX_ZOOM = 3;

/** Layered module dependency map rendered as SVG with pan/zoom. */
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
  const layout = useMemo(() => layoutMap(map), [map, lang]);
  const [containerRef, size] = useElementSize<HTMLDivElement>();
  const [transform, setTransform] = useState<Transform>({ x: 0, y: 0, k: 1 });
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const fittedRef = useRef("");
  const hadSizeRef = useRef(false);
  const lastSizeRef = useRef("");
  const userAdjustedRef = useRef(false);

  const layoutKey = `${map?.depth ?? 0}|${layout.boxes.length}|${layout.edges.length}|${Math.round(layout.width)}|${Math.round(layout.height)}`;

  const fit = useCallback(() => {
    if (layout.width <= 0 || layout.height <= 0 || size.width <= 0 || size.height <= 0) return;
    const padX = 36;
    const padY = 28;
    const reservedTop = 58;
    const availW = Math.max(80, size.width - padX * 2);
    const availH = Math.max(80, size.height - padY * 2 - reservedTop);
    const k = clamp(Math.min(availW / layout.width, availH / layout.height), MIN_ZOOM, 1.1);
    const x = (size.width - layout.width * k) / 2;
    const y = Math.max(reservedTop, reservedTop + (availH - layout.height * k) / 2);
    setTransform({ x, y, k });
  }, [layout, size.width, size.height]);

  useEffect(() => {
    if (size.width <= 0 || size.height <= 0) return;
    const firstSize = !hadSizeRef.current;
    const layoutChanged = fittedRef.current !== layoutKey;
    const sizeKey = `${Math.round(size.width)}x${Math.round(size.height)}`;
    const sizeChanged = lastSizeRef.current !== sizeKey;
    // Refit on new layout, first measure, or container resize (unless the user zoomed/panned).
    if (!layoutChanged && !firstSize && !(sizeChanged && !userAdjustedRef.current)) return;
    hadSizeRef.current = true;
    fittedRef.current = layoutKey;
    lastSizeRef.current = sizeKey;
    userAdjustedRef.current = false;
    fit();
  }, [layoutKey, size.width, size.height, fit]);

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

  const onPointerDown = (ev: ReactPointerEvent<SVGSVGElement>) => {
    if (ev.button !== 0) return;
    const target = ev.target as Element;
    if (target.closest("[data-map-module]")) return;
    dragRef.current = { pointerId: ev.pointerId, x: ev.clientX, y: ev.clientY };
    try {
      ev.currentTarget.setPointerCapture(ev.pointerId);
    } catch {
      // ignore
    }
    setDragging(true);
  };

  const onPointerMove = (ev: ReactPointerEvent<SVGSVGElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== ev.pointerId) return;
    const dx = ev.clientX - d.x;
    const dy = ev.clientY - d.y;
    d.x = ev.clientX;
    d.y = ev.clientY;
    userAdjustedRef.current = true;
    setTransform((prev) => ({ ...prev, x: prev.x + dx, y: prev.y + dy }));
  };

  const endDrag = (ev: ReactPointerEvent<SVGSVGElement>) => {
    const d = dragRef.current;
    if (!d) return;
    dragRef.current = null;
    setDragging(false);
    try {
      ev.currentTarget.releasePointerCapture(d.pointerId);
    } catch {
      // ignore
    }
  };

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

  const modules = map?.modules ?? [];
  const showEmpty = !!map && modules.length === 0;

  return (
    <div className="map-view">
      <div className="map-canvas" ref={containerRef}>
        <div className="map-toolbar">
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
            className={`map-svg${dragging ? " is-dragging" : ""}`}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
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
              {layout.edges.map((e) => (
                <g key={e.key} className={`map-edge-group${e.back ? " is-back" : ""}`}>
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
                    markerEnd={`url(#${markerIds.get(e.color) ?? "map-arrow-1"})`}
                  />
                  <text className="map-edge-count" x={e.labelX} y={e.labelY} textAnchor="middle">
                    {e.link.count}
                  </text>
                  <title>{mapEdgeTitle(e)}</title>
                </g>
              ))}
              {layout.boxes.map((box) => {
                const selected =
                  selectedPath !== null && normalizeFolderPath(box.module.path) === selectedPath;
                const label =
                  box.label.length > Math.floor((box.w - 44) / 7.6)
                    ? truncate(box.label, Math.max(4, Math.floor((box.w - 44) / 7.6)))
                    : box.label;
                return (
                  <g
                    key={box.module.id}
                    data-map-module
                    className={`map-box-group${selected ? " is-selected" : ""}`}
                    transform={`translate(${box.x} ${box.y})`}
                    role="button"
                    tabIndex={0}
                    aria-label={t("Module {label}", { label: box.label })}
                    onClick={() => onSelectFolder(box.module.path)}
                    onPointerDown={(ev) => ev.stopPropagation()}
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
                    <rect className="map-box" width={box.w} height={box.h} rx={3} />
                    <rect className="map-box-spine" width={3} height={box.h} rx={1.5} />
                    <g transform="translate(15 13)" className="map-folder-icon" aria-hidden="true">
                      <path d="M0 2.4 C0 1.6 0.6 1 1.4 1 H4.1 L5.7 2.8 H10.6 C11.4 2.8 12 3.4 12 4.2 V10 C12 10.8 11.4 11.4 10.6 11.4 H1.4 C0.6 11.4 0 10.8 0 10 Z" />
                    </g>
                    <text className="map-box-label" x={32} y={24}>
                      {label}
                    </text>
                    <text className="map-box-meta" x={15} y={43}>
                      {box.meta}
                    </text>
                  </g>
                );
              })}
            </g>
          </svg>
        ) : null}

        {layout.boxes.length > 0 ? (
          <>
            <div className="map-footnote">
              {t("Entries at top · dependencies flow downward · curves are back-edges · click a module for its folder brief")}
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
                  fit();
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
