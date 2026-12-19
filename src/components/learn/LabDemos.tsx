import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Play, RotateCcw } from "lucide-react";
import {
  LAB_DEMO_CALLS,
  LAB_DEMO_EDGES,
  LAB_DEMO_NODES,
  demoCallers,
  demoEdgeD,
  demoHubRanking,
  demoReachableLayers,
  demoShortestPathInfo,
} from "../../lib/learnDemos";
import { useI18n } from "../../i18n";
import { DemoEdge, DemoMarkers, DemoNodeBox } from "./demoKit";
import { useReducedMotion } from "./useReducedMotion";

function LabGraphFrame({
  prefix,
  children,
  viewBox = "0 0 560 236",
}: {
  prefix: string;
  children: ReactNode;
  viewBox?: string;
}) {
  const { t } = useI18n();
  return (
    <svg
      viewBox={viewBox}
      className="learn-demo-svg learn-demo-svg--lab"
      role="group"
      aria-label={t("Sample call graph")}
    >
      <DemoMarkers prefix={prefix} />
      {children}
    </svg>
  );
}

// ===========================================================================
// Lab 1 — direct-callers: click a node → its callers light up
// ===========================================================================

function DirectCallersDemo() {
  const { t } = useI18n();
  const [selected, setSelected] = useState("save");
  const callers = useMemo(() => demoCallers(LAB_DEMO_CALLS, selected), [selected]);
  const callerSet = useMemo(() => new Set(callers), [callers]);

  return (
    <div className="learn-demo learn-demo--lab">
      <div className="learn-demo-bar">
        <span className="learn-demo-legend">
          <span className="learn-leg">
            <i className="learn-leg-line is-calls" aria-hidden="true" /> {t("calls")}
          </span>
          <span className="learn-leg">
            <i className="learn-leg-line is-other" aria-hidden="true" /> {t("ignored")}
          </span>
        </span>
        <span className="learn-demo-hint">{t("Only calls edges count")}</span>
      </div>
      <LabGraphFrame prefix="lab-dc">
        {LAB_DEMO_EDGES.map((edge, index) => {
          const d = demoEdgeD(edge);
          if (edge.kind !== "calls") {
            return <DemoEdge key={edge.id} d={d} prefix="lab-dc" tone="other" />;
          }
          const active = edge.target === selected && callerSet.has(edge.source);
          const dim = !active;
          return (
            <DemoEdge
              key={edge.id}
              d={d}
              prefix="lab-dc"
              tone={active ? "active" : dim ? "dim" : "idle"}
              flow={active}
              draw
              index={index}
            />
          );
        })}
        {LAB_DEMO_NODES.map((node, index) => {
          const isSelected = node.id === selected;
          const isCaller = callerSet.has(node.id);
          const state = isSelected
            ? "is-selected"
            : isCaller
              ? "is-caller"
              : "is-dim";
          return (
            <DemoNodeBox
              key={node.id}
              node={node}
              index={index}
              delay={isCaller ? callers.indexOf(node.id) : 0}
              state={state}
              ariaLabel={t("Node {name}", { name: node.label })}
              ariaPressed={isSelected}
              onActivate={() => setSelected(node.id)}
            />
          );
        })}
      </LabGraphFrame>
      <div className="learn-demo-caption" aria-live="polite">
        <span>
          {t("Callers of {name}: {list}", {
            name: selected,
            list: callers.length > 0 ? callers.join(", ") : t("none"),
          })}
        </span>
        <span className="learn-demo-hint">{t("Click a node")}</span>
      </div>
    </div>
  );
}

// ===========================================================================
// Lab 2 — reachable-within: pick a start node, step depth 0 / 1 / 2 / 3
// ===========================================================================

function ReachableDemo() {
  const { t } = useI18n();
  const [start, setStart] = useState("ui");
  const [depth, setDepth] = useState(1);
  const layers = useMemo(
    () => demoReachableLayers(LAB_DEMO_CALLS, start, depth),
    [start, depth],
  );
  const reached = useMemo(() => Object.keys(layers).sort(), [layers]);

  const distOf = (id: string): number | undefined => (id === start ? 0 : layers[id]);

  return (
    <div className="learn-demo learn-demo--lab">
      <div className="learn-demo-bar">
        <span className="learn-demo-legend">{t("Click a start node")}</span>
        <span className="learn-demo-controls">
          <span className="learn-demo-hint">{t("Hops")}</span>
          <div className="learn-mini-seg" role="group" aria-label={t("Hops")}>
            {[0, 1, 2, 3].map((n) => (
              <button
                key={n}
                type="button"
                className={depth === n ? "is-active" : ""}
                aria-pressed={depth === n}
                onClick={() => setDepth(n)}
              >
                {n}
              </button>
            ))}
          </div>
        </span>
      </div>
      <LabGraphFrame prefix="lab-rw">
        {LAB_DEMO_EDGES.map((edge, index) => {
          const d = demoEdgeD(edge);
          if (edge.kind !== "calls") {
            return <DemoEdge key={edge.id} d={d} prefix="lab-rw" tone="other" />;
          }
          const ds = distOf(edge.source);
          const dt = distOf(edge.target);
          const active =
            ds !== undefined && dt !== undefined && dt <= depth && dt === ds + 1;
          return (
            <DemoEdge
              key={edge.id}
              d={d}
              prefix="lab-rw"
              tone={active ? "reach" : "dim"}
              flow={active}
              draw
              index={index}
            />
          );
        })}
        {LAB_DEMO_NODES.map((node, index) => {
          const layer = layers[node.id];
          const isStart = node.id === start;
          const state = isStart
            ? "is-start"
            : layer !== undefined
              ? "is-layer"
              : "is-dim";
          return (
            <DemoNodeBox
              key={node.id}
              node={node}
              index={index}
              delay={layer ?? 0}
              state={state}
              ariaLabel={t("Start from {name}", { name: node.label })}
              ariaPressed={isStart}
              onActivate={() => setStart(node.id)}
              tag={isStart ? t("start") : undefined}
            />
          );
        })}
      </LabGraphFrame>
      <div className="learn-demo-caption" aria-live="polite">
        <span>
          {t("Within {n} hops of {start}: {list}", {
            n: depth,
            start,
            list: reached.length > 0 ? reached.join(", ") : t("none"),
          })}
        </span>
      </div>
    </div>
  );
}

// ===========================================================================
// Lab 3 — shortest-path: click From → To, or Play to watch BFS + reveal path
// ===========================================================================

function ShortestPathDemo() {
  const { t } = useI18n();
  const reduced = useReducedMotion();
  const [fromId, setFromId] = useState<string | null>("ui");
  const [toId, setToId] = useState<string | null>("save");
  const [playing, setPlaying] = useState(false);
  const [explored, setExplored] = useState<string[]>([]);
  const timersRef = useRef<number[]>([]);

  const clearTimers = () => {
    for (const id of timersRef.current) window.clearTimeout(id);
    timersRef.current = [];
  };

  useEffect(() => () => clearTimers(), []);

  const info = useMemo(
    () => (fromId && toId ? demoShortestPathInfo(LAB_DEMO_CALLS, fromId, toId) : null),
    [fromId, toId],
  );

  const path = !playing && info?.path ? info.path : null;
  const pathSet = useMemo(() => new Set(path ?? []), [path]);
  const pathEdges = useMemo(() => {
    const set = new Set<string>();
    if (!path) return set;
    for (let i = 0; i < path.length - 1; i++) set.add(`${path[i]}->${path[i + 1]}`);
    return set;
  }, [path]);
  const exploredSet = useMemo(() => new Set(playing ? explored : []), [playing, explored]);

  const play = () => {
    clearTimers();
    let f = fromId;
    let to = toId;
    if (!f || !to) {
      f = f ?? "ui";
      to = f === "save" ? "validate" : "save";
      setFromId(f);
      setToId(to);
    }
    const data = demoShortestPathInfo(LAB_DEMO_CALLS, f, to);
    if (reduced) {
      setExplored([]);
      setPlaying(false);
      return;
    }
    setPlaying(true);
    setExplored([]);
    data.exploredOrder.forEach((_id, index) => {
      const timer = window.setTimeout(
        () => {
          setExplored(data.exploredOrder.slice(0, index + 1));
          if (index === data.exploredOrder.length - 1) {
            timersRef.current = [];
            window.setTimeout(() => setPlaying(false), 260);
          }
        },
        40 + index * 320,
      );
      timersRef.current.push(timer);
    });
  };

  const reset = () => {
    clearTimers();
    setPlaying(false);
    setExplored([]);
    setFromId(null);
    setToId(null);
  };

  const selectNode = (id: string) => {
    clearTimers();
    setPlaying(false);
    setExplored([]);
    if (!fromId || (fromId && toId)) {
      setFromId(id);
      setToId(null);
    } else if (id === fromId) {
      setFromId(null);
      setToId(null);
    } else {
      setToId(id);
    }
  };

  let caption: string;
  if (playing) {
    caption = t("BFS is exploring…");
  } else if (!fromId) {
    caption = t("Click a start node, then a target.");
  } else if (!toId) {
    caption = t("From {name} — now click a target.", { name: fromId });
  } else if (!info?.path) {
    caption = t("No route from {from} to {to} → null", { from: fromId, to: toId });
  } else {
    const hops = info.path.length - 1;
    caption = `${t("Shortest ({hops} hops): {path}", { hops, path: info.path.join(" → ") })}${
      info.tie ? ` · ${t("tie broken A → Z")}` : ""
    }`;
  }

  return (
    <div className="learn-demo learn-demo--lab">
      <div className="learn-demo-bar">
        <span className="learn-demo-legend">{t("Click From, then To")}</span>
        <span className="learn-demo-controls">
          <button
            type="button"
            className="learn-chip-btn is-primary"
            onClick={play}
            disabled={playing}
          >
            <Play size={11} aria-hidden="true" /> {t("Play")}
          </button>
          <button type="button" className="learn-chip-btn" onClick={reset}>
            <RotateCcw size={11} aria-hidden="true" /> {t("Reset")}
          </button>
        </span>
      </div>
      <LabGraphFrame prefix="lab-sp">
        {LAB_DEMO_EDGES.map((edge, index) => {
          const d = demoEdgeD(edge);
          if (edge.kind !== "calls") {
            return <DemoEdge key={edge.id} d={d} prefix="lab-sp" tone="other" />;
          }
          const inPath = !playing && pathEdges.has(`${edge.source}->${edge.target}`);
          const tone =
            playing || (!fromId && !toId)
              ? fromId || playing
                ? "dim"
                : "idle"
              : inPath
                ? "active"
                : "dim";
          return (
            <DemoEdge
              key={edge.id}
              d={d}
              prefix="lab-sp"
              tone={tone}
              flow={inPath}
              draw
              index={index}
            />
          );
        })}
        {LAB_DEMO_NODES.map((node, index) => {
          const isFrom = node.id === fromId;
          const isTo = node.id === toId;
          let state = "is-dim";
          if (playing) {
            if (isFrom) state = "is-from";
            else if (exploredSet.has(node.id)) state = "is-explored";
            else state = "is-dim";
          } else if (!fromId) {
            state = "";
          } else if (!toId) {
            state = isFrom ? "is-from" : "";
          } else if (pathSet.has(node.id)) {
            state = "is-path";
          } else if (info?.path) {
            state = "is-dim";
          } else {
            state = isFrom ? "is-from" : isTo ? "is-to" : "is-dim";
          }
          const tag = !playing && isFrom ? t("from") : !playing && isTo ? t("to") : undefined;
          return (
            <DemoNodeBox
              key={node.id}
              node={node}
              index={index}
              delay={pathSet.has(node.id) ? pathSet.size : 0}
              state={state}
              tag={tag}
              ariaLabel={t("Node {name}", { name: node.label })}
              ariaPressed={isFrom || isTo}
              onActivate={() => selectNode(node.id)}
            />
          );
        })}
      </LabGraphFrame>
      <div className="learn-demo-caption" aria-live="polite">
        <span>{caption}</span>
      </div>
    </div>
  );
}

// ===========================================================================
// Lab 4 — top-hubs: Play replays the ranking; click a symbol for its callers
// ===========================================================================

function TopHubsDemo() {
  const { t } = useI18n();
  const ranking = useMemo(() => demoHubRanking(LAB_DEMO_CALLS, 6), []);
  const [selected, setSelected] = useState<string | null>(null);
  const [playKey, setPlayKey] = useState(0);
  const maxCount = Math.max(1, ...ranking.map((row) => row.count));
  const selectedRow = ranking.find((row) => row.id === selected) ?? null;

  return (
    <div className="learn-demo learn-demo--lab learn-demo--hubs">
      <div className="learn-demo-bar">
        <span className="learn-demo-legend">
          {t("Ranked by distinct callers · calls edges only")}
        </span>
        <span className="learn-demo-controls">
          <button
            type="button"
            className="learn-chip-btn is-primary"
            onClick={() => {
              setSelected(null);
              setPlayKey((k) => k + 1);
            }}
          >
            <Play size={11} aria-hidden="true" /> {t("Play")}
          </button>
        </span>
      </div>
      <div className="learn-rank-list" key={playKey}>
        {ranking.map((row, index) => (
          <button
            key={row.id}
            type="button"
            className={`learn-rank-row${selected === row.id ? " is-selected" : ""}`}
            style={{ "--rank": index } as CSSProperties}
            aria-pressed={selected === row.id}
            aria-label={t("{name}: {n} callers", { name: row.id, n: row.count })}
            onClick={() => setSelected((prev) => (prev === row.id ? null : row.id))}
          >
            <span className="learn-rank-num" aria-hidden="true">
              {index + 1}
            </span>
            <span className="learn-rank-name">{row.id}</span>
            <span className="learn-rank-track" aria-hidden="true">
              <span
                className="learn-rank-fill"
                style={{
                  width: `${Math.round((row.count / maxCount) * 100)}%`,
                  "--rank": index,
                } as CSSProperties}
              />
            </span>
            <span className="learn-rank-count">{row.count}</span>
          </button>
        ))}
      </div>
      <div className="learn-demo-caption" aria-live="polite">
        {selectedRow ? (
          <span>
            {t("Callers of {name}: {list}", {
              name: selectedRow.id,
              list: selectedRow.callers.join(", "),
            })}
          </span>
        ) : (
          <span>{t("Click a symbol to see its callers.")}</span>
        )}
      </div>
    </div>
  );
}

export function LabDemo({ labId }: { labId: string }) {
  switch (labId) {
    case "direct-callers":
      return <DirectCallersDemo />;
    case "reachable-within":
      return <ReachableDemo />;
    case "shortest-path":
      return <ShortestPathDemo />;
    case "top-hubs":
      return <TopHubsDemo />;
    default:
      return null;
  }
}
