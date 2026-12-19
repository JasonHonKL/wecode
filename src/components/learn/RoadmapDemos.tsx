import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ChevronRight, Pause, Play, RotateCcw } from "lucide-react";
import { getCallFlow } from "../../lib/ipc";
import { dependentsLabel } from "../../lib/entries";
import { formatNumber, kindLabel } from "../../lib/format";
import {
  SAMPLE_HUBS,
  edgePath,
  buildFlowChain,
  buildShapeGraph,
  type DemoHub,
  type DemoNode,
  type ShapeGraphNode,
} from "../../lib/learnDemos";
import { useI18n } from "../../i18n";
import type { CallFlowPayload, EntryHub, GraphStats } from "../../types/wire";
import { DemoEdge, DemoMarkers, DemoNodeBox, keyActivate } from "./demoKit";
import { InlineText } from "./InlineText";
import { useReducedMotion } from "./useReducedMotion";

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1))}…`;
}

// ===========================================================================
// Step 1 — Shape demo: live mini graph with staggered pop-in + node focus
// ===========================================================================

export function ShapeDemo({
  flow,
  onOpenNode,
}: {
  flow: CallFlowPayload | null;
  onOpenNode: (id: string) => void;
}) {
  const { t } = useI18n();
  const graph = useMemo(() => buildShapeGraph(flow), [flow]);
  const nodeById = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph]);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    setSelectedId((prev) => (prev && !nodeById.has(prev) ? null : prev));
  }, [nodeById]);

  const neighbors = useMemo(() => {
    const set = new Set<string>();
    if (!selectedId) return set;
    for (const edge of graph.edges) {
      if (edge.source === selectedId) set.add(edge.target);
      if (edge.target === selectedId) set.add(edge.source);
    }
    return set;
  }, [graph.edges, selectedId]);

  const paths = useMemo(
    () =>
      graph.edges.map((edge, index) => {
        const a = nodeById.get(edge.source);
        const b = nodeById.get(edge.target);
        if (!a || !b) return { edge, d: "", index };
        const dx = b.x - a.x;
        const bend = dx < -8 ? 34 : Math.abs(dx) < 20 ? 26 : 0;
        return { edge, d: edgePath(a, b, bend), index };
      }),
    [graph.edges, nodeById],
  );

  const connectionCount = (id: string) =>
    graph.edges.reduce((count, edge) => count + (edge.source === id || edge.target === id ? 1 : 0), 0);

  const selected = selectedId ? nodeById.get(selectedId) ?? null : null;

  const activate = (node: ShapeGraphNode) => {
    if (selectedId === node.id) {
      if (node.real) onOpenNode(node.id);
      return;
    }
    setSelectedId(node.id);
  };

  return (
    <div className="learn-demo learn-demo--shape">
      <div className="learn-demo-bar">
        <span className="learn-demo-legend">{t("Click a node to see its links.")}</span>
        {graph.isSample ? <span className="learn-demo-tag">{t("Sample")}</span> : null}
      </div>
      <svg
        viewBox="0 0 620 190"
        className="learn-demo-svg learn-demo-svg--roadmap"
        role="group"
        aria-label={t("Project mini graph")}
      >
        <DemoMarkers prefix="shape" />
        {paths.map(({ edge, d, index }) => {
          const touch =
            selectedId !== null && (edge.source === selectedId || edge.target === selectedId);
          const dim = selectedId !== null && !touch;
          return (
            <DemoEdge
              key={edge.id}
              d={d}
              prefix="shape"
              tone={dim ? "dim" : touch ? "active" : "idle"}
              flow={touch}
              draw
              index={index}
            />
          );
        })}
        {graph.nodes.map((node, index) => {
          const isSel = node.id === selectedId;
          const isNb = selectedId !== null && neighbors.has(node.id);
          const dim = selectedId !== null && !isSel && !isNb;
          return (
            <DemoNodeBox
              key={node.id}
              node={node}
              index={index}
              state={isSel ? "is-selected" : isNb ? "is-neighbor" : dim ? "is-dim" : ""}
              ariaLabel={t("Node {name}", { name: node.label })}
              ariaPressed={isSel}
              onActivate={() => activate(node)}
            />
          );
        })}
      </svg>
      <div className="learn-demo-caption" aria-live="polite">
        {selected ? (
          <span>
            <strong>{selected.label}</strong> ·{" "}
            {t("{n} connections", { n: connectionCount(selected.id) })}
            {selected.real ? ` · ${t("click again to open")}` : ""}
          </span>
        ) : (
          <span>{t("Hover or tap a box to highlight its neighbours.")}</span>
        )}
        {selected && selected.real ? (
          <button
            type="button"
            className="learn-demo-link"
            onClick={() => onOpenNode(selected.id)}
          >
            {t("Open {name}", { name: selected.label })} →
          </button>
        ) : null}
      </div>
    </div>
  );
}

// ===========================================================================
// Step 1 stats — count-up chips
// ===========================================================================

function CountUp({ value }: { value: number | null | undefined }) {
  const reduced = useReducedMotion();
  const [display, setDisplay] = useState(0);
  const animatedRef = useRef(false);

  useEffect(() => {
    if (value == null) return;
    if (reduced || animatedRef.current) {
      animatedRef.current = true;
      setDisplay(value);
      return;
    }
    animatedRef.current = true;
    let raf = 0;
    const start = performance.now();
    const duration = 650;
    const tick = (now: number) => {
      const p = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - p, 3);
      setDisplay(Math.round(value * eased));
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value, reduced]);

  if (value == null) return <>—</>;
  return <>{formatNumber(display)}</>;
}

export function StatsChips({
  stats,
  loading,
}: {
  stats: GraphStats | null;
  loading: boolean;
}) {
  const { t } = useI18n();
  if (!stats && !loading) {
    return (
      <p className="learn-quiet-note">{t("Project statistics aren’t available right now.")}</p>
    );
  }
  return (
    <div className="learn-stats" aria-label={t("Project statistics")}>
      <span className="learn-stat">
        <strong>
          <CountUp value={stats?.files ?? null} />
        </strong>{" "}
        {t("files")}
      </span>
      <span className="learn-stat">
        <strong>
          <CountUp value={stats?.nodes ?? null} />
        </strong>{" "}
        {t("symbols")}
      </span>
      <span className="learn-stat">
        <strong>
          <CountUp value={stats?.edges ?? null} />
        </strong>{" "}
        {t("edges")}
      </span>
    </div>
  );
}

// ===========================================================================
// Step 2 — Flow player: Play / Next step / Replay, clickable cards
// ===========================================================================

function FlowLink({
  on,
  current,
  done,
}: {
  on: boolean;
  current: boolean;
  done: boolean;
}) {
  return (
    <span
      className={`learn-flow-link${on ? " is-on" : ""}${current ? " is-current" : ""}${done ? " is-done" : ""}`}
      aria-hidden="true"
    >
      <svg viewBox="0 0 28 16" width="28" height="16">
        <path className="learn-flow-link-line" d="M1 8 H23" />
        <path className="learn-flow-link-head" d="M20 4 L26 8 L20 12 Z" />
        <circle className="learn-flow-link-dot" cx="4" cy="8" r="2.1" />
      </svg>
    </span>
  );
}

export function FlowDemo({
  flow,
  onOpenNode,
}: {
  flow: CallFlowPayload | null;
  onOpenNode: (id: string) => void;
}) {
  const { t } = useI18n();
  const reduced = useReducedMotion();
  const chain = useMemo(() => buildFlowChain(flow), [flow]);
  const steps = chain.steps;
  const [activeIdx, setActiveIdx] = useState(0);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    setActiveIdx(0);
    setPlaying(false);
  }, [chain]);

  useEffect(() => {
    if (!playing) return;
    if (activeIdx >= steps.length - 1) {
      setPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setActiveIdx((i) => Math.min(steps.length - 1, i + 1));
    }, 950);
    return () => window.clearTimeout(timer);
  }, [playing, activeIdx, steps.length]);

  const play = () => {
    if (reduced) {
      setPlaying(false);
      setActiveIdx(steps.length - 1);
      return;
    }
    if (playing) {
      setPlaying(false);
      return;
    }
    if (activeIdx >= steps.length - 1) setActiveIdx(0);
    setPlaying(true);
  };

  const nextStep = () => {
    setPlaying(false);
    setActiveIdx((i) => Math.min(steps.length - 1, i + 1));
  };

  const replay = () => {
    setPlaying(false);
    setActiveIdx(0);
    if (!reduced) setPlaying(true);
  };

  const selectCard = (index: number) => {
    setPlaying(false);
    setActiveIdx(index);
    const step = steps[index];
    if (step?.real) onOpenNode(step.id);
  };

  const active = steps[activeIdx];

  return (
    <div className="learn-demo learn-demo--flow">
      <div className="learn-demo-bar">
        <span className="learn-demo-legend">{t("Follow the calls left → right.")}</span>
        {chain.isSample ? <span className="learn-demo-tag">{t("Sample")}</span> : null}
      </div>
      <div className="learn-flow-demo">
        <div className="learn-flow-track">
          {steps.map((step, index) => (
            <Fragment key={`${step.id}-${index}`}>
              {index > 0 ? (
                <FlowLink
                  on={index <= activeIdx}
                  current={index === activeIdx}
                  done={index < activeIdx}
                />
              ) : null}
              <button
                type="button"
                className={`learn-flow-card${index === activeIdx ? " is-active" : ""}${index < activeIdx ? " is-past" : ""}`}
                onClick={() => selectCard(index)}
                title={step.label}
                aria-label={t("Step {n}: {name}", { n: index + 1, name: step.label })}
              >
                <span className="learn-flow-card-top">
                  <span className="learn-flow-num">{index + 1}</span>
                  <span className="learn-flow-kind">{kindLabel(step.kind)}</span>
                </span>
                <span className="learn-flow-name">{step.label}</span>
              </button>
            </Fragment>
          ))}
        </div>
      </div>
      <div className="learn-demo-caption" aria-live="polite">
        <span>
          {active
            ? t("Step {n} of {total}: {name}", {
                n: activeIdx + 1,
                total: steps.length,
                name: active.label,
              })
            : ""}
          {chain.isSample ? ` · ${t("sample flow")}` : ""}
        </span>
        <span className="learn-demo-controls">
          <button
            type="button"
            className="learn-chip-btn is-primary"
            onClick={play}
            aria-label={playing ? t("Pause") : t("Play")}
          >
            {playing ? <Pause size={11} aria-hidden="true" /> : <Play size={11} aria-hidden="true" />}{" "}
            {playing ? t("Pause") : t("Play")}
          </button>
          <button
            type="button"
            className="learn-chip-btn"
            onClick={nextStep}
            disabled={activeIdx >= steps.length - 1}
          >
            <ChevronRight size={11} aria-hidden="true" /> {t("Next step")}
          </button>
          <button type="button" className="learn-chip-btn" onClick={replay}>
            <RotateCcw size={11} aria-hidden="true" /> {t("Replay")}
          </button>
        </span>
      </div>
    </div>
  );
}

// ===========================================================================
// Step 3 — Hub spotlight: chips swap the centered hub + animated arrows
// ===========================================================================

interface HubCallee {
  id: string;
  name: string;
}

function hubNode(id: string, x: number, y: number, w: number, h: number, label: string): DemoNode {
  return { id, label, x, y, w, h };
}

export function HubDemo({
  hubs,
  onOpenNode,
}: {
  hubs: EntryHub[];
  onOpenNode: (id: string) => void;
}) {
  const { t } = useI18n();
  const demoHubs = useMemo<DemoHub[]>(
    () =>
      hubs.length > 0
        ? hubs.slice(0, 3).map((hub) => ({
            id: hub.node.id,
            name: hub.node.name || hub.node.qualifiedName,
            dependents: hub.dependents,
            real: true,
          }))
        : SAMPLE_HUBS,
    [hubs],
  );

  const [selectedIdx, setSelectedIdx] = useState(0);
  useEffect(() => {
    if (selectedIdx >= demoHubs.length) setSelectedIdx(0);
  }, [demoHubs.length, selectedIdx]);

  const hub = demoHubs[Math.min(selectedIdx, demoHubs.length - 1)] ?? SAMPLE_HUBS[0];
  const [calleeMap, setCalleeMap] = useState<Record<string, HubCallee[]>>({});
  const cacheRef = useRef<Record<string, HubCallee[]>>({});

  useEffect(() => {
    if (!hub.real) return;
    if (cacheRef.current[hub.id]) return;
    let cancelled = false;
    getCallFlow(hub.id, 1)
      .then((flow) => {
        const list: HubCallee[] = (flow?.nodes ?? [])
          .filter((entry) => entry.depth === 1)
          .slice(0, 3)
          .map((entry) => ({
            id: entry.node.id,
            name: entry.node.name || entry.node.qualifiedName,
          }));
        cacheRef.current[hub.id] = list;
        if (!cancelled) setCalleeMap({ ...cacheRef.current });
      })
      .catch(() => {
        cacheRef.current[hub.id] = [];
        if (!cancelled) setCalleeMap({ ...cacheRef.current });
      });
    return () => {
      cancelled = true;
    };
  }, [hub]);

  const callees: HubCallee[] = hub.real ? calleeMap[hub.id] ?? [] : hub.sampleCallees ?? [];

  const callerYs = [32, 86, 140];
  const calleeYs = callees.length === 1 ? [86] : callees.length === 2 ? [56, 116] : [32, 86, 140];

  const centerNode = hubNode(hub.id, 280, 86, 132, 40, truncate(hub.name, 16));

  return (
    <div className="learn-demo learn-demo--hub">
      <div className="learn-demo-bar">
        <span className="learn-demo-legend">{t("Pick a hub to see what depends on it.")}</span>
        {!hub.real ? <span className="learn-demo-tag">{t("Sample")}</span> : null}
      </div>
      <svg
        key={hub.id}
        viewBox="0 0 560 172"
        className="learn-demo-svg learn-demo-svg--roadmap"
        role="group"
        aria-label={t("Hub connections")}
      >
        <DemoMarkers prefix="hub" />
        {callerYs.map((y, i) => (
          <g key={`caller-${i}`}>
            <DemoEdge
              d={`M 108 ${y} C 150 ${y}, 168 86, 212 86`}
              prefix="hub"
              tone="reach"
              flow
              draw
              index={i}
            />
            <DemoNodeBox
              node={hubNode(`caller-${i}`, 62, y, 88, 28, t("caller"))}
              state="is-caller"
              index={i}
              ariaLabel={t("caller")}
            />
          </g>
        ))}
        {callees.map((callee, i) => {
          const y = calleeYs[i] ?? 86;
          const node = hubNode(callee.id || `callee-${i}`, 488, y, 112, 28, truncate(callee.name, 14));
          return (
            <g key={`${callee.id}-${i}`}>
              <DemoEdge
                d={`M 348 86 C 392 86, 404 ${y}, 430 ${y}`}
                prefix="hub"
                tone="active"
                flow
                draw
                index={i + 3}
              />
              <DemoNodeBox
                node={node}
                index={i + 3}
                state="is-neighbor"
                ariaLabel={t("Node {name}", { name: callee.name })}
                onActivate={callee.id ? () => onOpenNode(callee.id) : undefined}
              />
            </g>
          );
        })}
        <DemoNodeBox
          node={centerNode}
          index={2}
          state="is-selected"
          ariaLabel={t("Node {name}", { name: hub.name })}
          title={hub.name}
          onActivate={hub.real ? () => onOpenNode(hub.id) : undefined}
        />
      </svg>
      <div className="learn-hub-chips" role="group" aria-label={t("Top hubs")}>
        {demoHubs.map((item, index) => (
          <button
            key={item.id}
            type="button"
            className={`learn-hub-chip${index === selectedIdx ? " is-active" : ""}`}
            aria-pressed={index === selectedIdx}
            onClick={() => setSelectedIdx(index)}
            title={item.name}
          >
            {item.name}
          </button>
        ))}
      </div>
      <div className="learn-demo-caption" aria-live="polite">
        <span>
          <strong>{hub.name}</strong> · {dependentsLabel(hub.dependents)}
        </span>
        {hub.real ? (
          <button type="button" className="learn-demo-link" onClick={() => onOpenNode(hub.id)}>
            {t("Open {name}", { name: truncate(hub.name, 22) })} →
          </button>
        ) : null}
      </div>
    </div>
  );
}

// ===========================================================================
// Step 4 — Brief anatomy: 5 tabs, one-line samples, sliding underline
// ===========================================================================

const BRIEF_SECTIONS = [
  { key: "Purpose", content: "Loads settings, then applies theme and language." },
  { key: "Inputs", content: "settings.json · theme · language" },
  { key: "Outputs", content: "Applied UI preferences" },
  { key: "Steps", content: "read → merge → apply" },
  { key: "Risks", content: "Missing file falls back to safe defaults" },
];

export function BriefDemo() {
  const { t } = useI18n();
  const [activeIdx, setActiveIdx] = useState(0);
  const section = BRIEF_SECTIONS[activeIdx];

  return (
    <div className="learn-demo learn-demo--brief">
      <div className="learn-demo-bar">
        <span className="learn-demo-legend">
          <code className="learn-demo-code">loadSettings()</code> · {t("sample brief")}
        </span>
        <span className="learn-demo-hint">{t("Click a section")}</span>
      </div>
      <div className="learn-brief-tabs" role="tablist" aria-label={t("Brief sections")}>
        {BRIEF_SECTIONS.map((item, index) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={index === activeIdx}
            className={`learn-brief-tab${index === activeIdx ? " is-active" : ""}`}
            onClick={() => setActiveIdx(index)}
          >
            {t(item.key)}
          </button>
        ))}
      </div>
      <div className="learn-brief-panel" key={activeIdx} role="tabpanel">
        <span className="learn-brief-panel-label">{t(section.key)}</span>
        <p className="learn-brief-panel-text">
          <InlineText text={t(section.content)} />
        </p>
      </div>
      <div className="learn-brief-track" aria-hidden="true">
        {BRIEF_SECTIONS.map((item, index) => (
          <span
            key={item.key}
            className={`learn-brief-seg${index === activeIdx ? " is-active" : ""}`}
          />
        ))}
      </div>
    </div>
  );
}

// ===========================================================================
// Step 5 — Review demo: Before | After diff + modified-node mini graph
// ===========================================================================

export function ReviewDemo() {
  const { t } = useI18n();
  const [mode, setMode] = useState<"before" | "after">("after");
  const after = mode === "after";

  const leftA = hubNode("suggest", 44, 38, 68, 26, "suggest");
  const leftB = hubNode("search", 44, 112, 68, 26, "search");
  const center = hubNode("rankHubs", 166, 75, 92, 32, "rankHubs");

  return (
    <div className="learn-demo learn-demo--review">
      <div className="learn-demo-bar">
        <div className="learn-mini-seg" role="group" aria-label={t("Diff view")}>
          <button
            type="button"
            className={!after ? "is-active" : ""}
            aria-pressed={!after}
            onClick={() => setMode("before")}
          >
            {t("Before")}
          </button>
          <button
            type="button"
            className={after ? "is-active" : ""}
            aria-pressed={after}
            onClick={() => setMode("after")}
          >
            {t("After")}
          </button>
        </div>
        <span className="learn-demo-legend">{t("One symbol changed.")}</span>
      </div>
      <div className="learn-review-body">
        <div className={`learn-diff${after ? " is-after" : ""}`} key={mode} aria-live="polite">
          {!after ? (
            <div className="learn-diff-line is-ctx">
              <span className="learn-diff-gutter" aria-hidden="true">
                {" "}
              </span>
              <code>return edges.length;</code>
            </div>
          ) : (
            <>
              <div className="learn-diff-line is-del">
                <span className="learn-diff-gutter" aria-hidden="true">
                  −
                </span>
                <code>return edges.length;</code>
              </div>
              <div className="learn-diff-line is-add" style={{ "--i": 0 } as CSSProperties}>
                <span className="learn-diff-gutter" aria-hidden="true">
                  +
                </span>
                <code>if (limit &lt;= 0) return [];</code>
              </div>
              <div className="learn-diff-line is-add" style={{ "--i": 1 } as CSSProperties}>
                <span className="learn-diff-gutter" aria-hidden="true">
                  +
                </span>
                <code>return edges.slice(0, limit);</code>
              </div>
            </>
          )}
        </div>
        <svg viewBox="0 0 250 150" className="learn-review-graph" aria-hidden="true">
          <DemoMarkers prefix="review" />
          <DemoEdge
            key={`a-${mode}`}
            d={edgePath(leftA, center, 0)}
            prefix="review"
            tone={after ? "active" : "idle"}
            flow={after}
            draw={after}
            index={0}
          />
          <DemoEdge
            key={`b-${mode}`}
            d={edgePath(leftB, center, 0)}
            prefix="review"
            tone={after ? "active" : "idle"}
            flow={after}
            draw={after}
            index={1}
          />
          <DemoNodeBox node={leftA} index={0} ariaLabel="suggest" />
          <DemoNodeBox node={leftB} index={1} ariaLabel="search" />
          <DemoNodeBox
            node={center}
            index={2}
            state={after ? "is-modified" : ""}
            ariaLabel="rankHubs"
          />
        </svg>
      </div>
      <div className="learn-demo-caption" aria-live="polite">
        <span>
          {after ? t("rankHubs updated · callers stay connected.") : t("Before the change.")}
        </span>
        <span className="learn-demo-tag learn-demo-tag--warn">~ {t("Modified")}</span>
      </div>
    </div>
  );
}

// ===========================================================================
// Step 6 — Agents demo: You → Manager → workers, click a worker to toggle
// ===========================================================================

const AGENT_WORKERS = [
  { id: "tests", name: "tests" },
  { id: "docs", name: "docs" },
  { id: "fix", name: "fix" },
];

export function AgentsDemo() {
  const { t } = useI18n();
  const [done, setDone] = useState<Record<string, boolean>>({
    tests: true,
    docs: false,
    fix: false,
  });

  const youNode = hubNode("you", 48, 88, 64, 36, t("You"));
  const managerNode = hubNode("manager", 166, 88, 96, 36, t("Manager"));
  const workerYs = [30, 88, 146];

  const toggleWorker = (id: string) => {
    setDone((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <div className="learn-demo learn-demo--agents">
      <div className="learn-demo-bar">
        <span className="learn-demo-legend">{t("Click a worker to toggle working / done.")}</span>
        <span className="learn-demo-hint">{t("Work happens in worktrees.")}</span>
      </div>
      <svg
        viewBox="0 0 560 176"
        className="learn-demo-svg learn-demo-svg--roadmap"
        role="group"
        aria-label={t("Agent team diagram")}
      >
        <DemoMarkers prefix="agents" />
        <DemoEdge
          d="M 80 88 C 94 88, 102 88, 116 88"
          prefix="agents"
          tone="active"
          flow
          draw
          index={0}
        />
        <DemoNodeBox node={youNode} index={0} ariaLabel={t("You")} />
        <DemoNodeBox node={managerNode} index={1} state="is-selected" ariaLabel={t("Manager")} />
        {AGENT_WORKERS.map((worker, index) => {
          const y = workerYs[index];
          const isDone = Boolean(done[worker.id]);
          const w = 164;
          const h = 38;
          const cx = 460;
          const statusText = isDone ? `${t("done")} ✓` : `${t("working")}…`;
          return (
            <g key={worker.id}>
              <DemoEdge
                d={`M 214 88 C 264 88, 296 ${y}, 376 ${y}`}
                prefix="agents"
                tone={isDone ? "done" : "active"}
                flow={!isDone}
                draw
                index={index + 1}
              />
              <g transform={`translate(${cx}, ${y})`}>
                <g
                  className={`learn-gnode learn-agent-worker${isDone ? " is-done" : " is-working"}`}
                  style={{ "--i": index + 2, "--delay": index } as CSSProperties}
                  role="button"
                  tabIndex={0}
                  aria-label={t("{name} — {status}. Click to toggle.", {
                    name: worker.name,
                    status: isDone ? t("done") : t("working"),
                  })}
                  aria-pressed={isDone}
                  onClick={() => toggleWorker(worker.id)}
                  onKeyDown={keyActivate(() => toggleWorker(worker.id))}
                >
                  <rect x={-w / 2} y={-h / 2} width={w} height={h} rx={6} />
                  <circle
                    className={`learn-agent-dot${isDone ? " is-done" : " is-working"}`}
                    cx={-w / 2 + 16}
                    cy={0}
                    r={4}
                  />
                  <text className="learn-agent-name" x={-w / 2 + 28} y={-3}>
                    {worker.name}
                  </text>
                  <text className="learn-agent-status" x={-w / 2 + 28} y={11}>
                    {statusText}
                  </text>
                </g>
              </g>
            </g>
          );
        })}
      </svg>
      <div className="learn-demo-caption">
        <span>
          {t("You → Manager → workers · {n} of {total} done", {
            n: AGENT_WORKERS.filter((w) => done[w.id]).length,
            total: AGENT_WORKERS.length,
          })}
        </span>
      </div>
    </div>
  );
}
