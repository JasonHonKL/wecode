import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ChevronRight, LoaderCircle, Pause, Play, RotateCcw, Sparkles } from "lucide-react";
import { cancelExplain, detectAgents, explainTarget, getAnnotation, getNode } from "../../lib/ipc";
import { getModelForAgent, getSettingsSnapshot } from "../../lib/appSettings";
import { dependentsLabel } from "../../lib/entries";
import { errMsg, formatNumber, kindLabel, shortenPath } from "../../lib/format";
import {
  buildFlowChain,
  buildShapeGraph,
  edgePath,
  type FlowStep,
  type ShapeGraphNode,
} from "../../lib/learnDemos";
import { useI18n } from "../../i18n";
import type {
  AnnotationRecord,
  CallFlowPayload,
  EntryHub,
  GraphStats,
  LearnGraphPayload,
  NodeRef,
  ReviewOverviewPayload,
} from "../../types/wire";
import { DemoEdge, DemoMarkers, DemoNodeBox, keyActivate } from "./demoKit";
import { InlineText } from "./InlineText";
import { useReducedMotion } from "./useReducedMotion";

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1))}…`;
}

function textUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    units += /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch) ? 1.85 : 1;
  }
  return units;
}

function labelWidth(text: string, min: number, max: number): number {
  return Math.min(max, Math.max(min, 22 + textUnits(text) * 7.4));
}

function DemoEmpty({
  title,
  hint,
  loading = false,
}: {
  title: string;
  hint?: string;
  loading?: boolean;
}) {
  return (
    <div className="learn-demo learn-demo--empty" role="status">
      {loading ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : null}
      <div className="learn-demo-empty-copy">
        <strong>{title}</strong>
        {hint ? <span>{hint}</span> : null}
      </div>
    </div>
  );
}

// ===========================================================================
// Step 1 — Shape demo: live mini graph with staggered pop-in + node focus
// ===========================================================================

export function ShapeDemo({
  flow,
  live,
  projectName,
  loading,
  onOpenNode,
}: {
  flow: CallFlowPayload | null;
  live: LearnGraphPayload | null;
  projectName: string;
  loading: boolean;
  onOpenNode: (id: string) => void;
}) {
  const { t } = useI18n();
  const graph = useMemo(() => buildShapeGraph(flow, live), [flow, live]);
  const nodeById = useMemo(
    () => new Map((graph?.nodes ?? []).map((n) => [n.id, n])),
    [graph],
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    setSelectedId((prev) => (prev && !nodeById.has(prev) ? null : prev));
  }, [nodeById]);

  const neighbors = useMemo(() => {
    const set = new Set<string>();
    if (!selectedId || !graph) return set;
    for (const edge of graph.edges) {
      if (edge.source === selectedId) set.add(edge.target);
      if (edge.target === selectedId) set.add(edge.source);
    }
    return set;
  }, [graph, selectedId]);

  const paths = useMemo(() => {
    if (!graph) return [];
    return graph.edges
      .map((edge, index) => {
        const a = nodeById.get(edge.source);
        const b = nodeById.get(edge.target);
        if (!a || !b) return { edge, d: "", index };
        const dx = b.x - a.x;
        const bend = dx < -8 ? 34 : Math.abs(dx) < 20 ? 26 : 0;
        return { edge, d: edgePath(a, b, bend), index };
      })
      .filter((item) => item.d.length > 0);
  }, [graph, nodeById]);

  if (!graph) {
    return loading ? (
      <DemoEmpty title={t("Loading project data…")} loading />
    ) : (
      <DemoEmpty
        title={t("No call graph to show yet")}
        hint={t("Index this project with functions and calls to see its real shape.")}
      />
    );
  }

  const connectionCount = (id: string) =>
    graph.edges.reduce(
      (count, edge) => count + (edge.source === id || edge.target === id ? 1 : 0),
      0,
    );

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
        <span className="learn-demo-tag">{projectName}</span>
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
// Step 2 — Flow player: Play / Next step / Replay, clickable real cards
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
  live,
  projectName,
  loading,
  onOpenNode,
}: {
  flow: CallFlowPayload | null;
  live: LearnGraphPayload | null;
  projectName: string;
  loading: boolean;
  onOpenNode: (id: string) => void;
}) {
  const { t } = useI18n();
  const reduced = useReducedMotion();
  const chain = useMemo(() => buildFlowChain(flow, live), [flow, live]);
  const steps: FlowStep[] = chain?.steps ?? [];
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

  if (!chain || steps.length === 0) {
    return loading ? (
      <DemoEmpty title={t("Loading project data…")} loading />
    ) : (
      <DemoEmpty
        title={t("No call chain from an entry yet")}
        hint={t("Index this project with functions that call each other to follow a real flow.")}
      />
    );
  }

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
        <span className="learn-demo-tag">{projectName}</span>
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
// Step 3 — Hub spotlight: real hubs, real callers and callees from getNode
// ===========================================================================

interface HubNeighbor {
  id: string;
  name: string;
}

interface HubDetailState {
  loading: boolean;
  callers: HubNeighbor[];
  callees: HubNeighbor[];
}

function hubNode(id: string, x: number, y: number, w: number, h: number, label: string) {
  return { id, label, x, y, w, h };
}

function neighborYs(count: number): number[] {
  if (count <= 1) return [86];
  if (count === 2) return [52, 120];
  return [30, 86, 142];
}

function uniqueCalls(
  items: { edge: { kind: string; source: string; target: string }; node: NodeRef }[],
  hubId: string,
  direction: "in" | "out",
): HubNeighbor[] {
  const seen = new Set<string>();
  const list: HubNeighbor[] = [];
  for (const item of items) {
    if (item.edge.kind !== "calls") continue;
    const other = direction === "in" ? item.edge.source : item.edge.target;
    if (other === hubId || item.node.id === hubId || seen.has(item.node.id)) continue;
    seen.add(item.node.id);
    list.push({ id: item.node.id, name: item.node.name || item.node.qualifiedName });
    if (list.length >= 3) break;
  }
  return list;
}

export function HubDemo({
  hubs,
  loading,
  projectName,
  onOpenNode,
}: {
  hubs: EntryHub[];
  loading: boolean;
  projectName: string;
  onOpenNode: (id: string) => void;
}) {
  const { t } = useI18n();
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [details, setDetails] = useState<Record<string, HubDetailState>>({});
  const cacheRef = useRef<Record<string, { callers: HubNeighbor[]; callees: HubNeighbor[] }>>({});

  const demoHubs = useMemo(
    () =>
      hubs.slice(0, 3).map((hub) => ({
        id: hub.node.id,
        name: hub.node.name || hub.node.qualifiedName,
        dependents: hub.dependents,
      })),
    [hubs],
  );

  useEffect(() => {
    if (selectedIdx >= demoHubs.length) setSelectedIdx(0);
  }, [demoHubs.length, selectedIdx]);

  const hub = demoHubs[Math.min(selectedIdx, demoHubs.length - 1)];

  useEffect(() => {
    if (!hub) return;
    if (cacheRef.current[hub.id]) return;
    let cancelled = false;
    getNode(hub.id)
      .then((detail) => {
        const next = {
          callers: uniqueCalls(detail.incoming ?? [], hub.id, "in"),
          callees: uniqueCalls(detail.outgoing ?? [], hub.id, "out"),
        };
        cacheRef.current[hub.id] = next;
        if (!cancelled) setDetails((prev) => ({ ...prev, [hub.id]: { loading: false, ...next } }));
      })
      .catch(() => {
        const empty = { callers: [], callees: [] };
        cacheRef.current[hub.id] = empty;
        if (!cancelled) setDetails((prev) => ({ ...prev, [hub.id]: { loading: false, ...empty } }));
      });
    return () => {
      cancelled = true;
    };
  }, [hub]);

  if (demoHubs.length === 0 || !hub) {
    return loading ? (
      <DemoEmpty title={t("Loading project data…")} loading />
    ) : (
      <DemoEmpty
        title={t("No hubs with callers yet")}
        hint={t("Once symbols call each other, the most depended-on ones appear here.")}
      />
    );
  }

  const detail = details[hub.id];
  const callers = cacheRef.current[hub.id]?.callers ?? detail?.callers ?? [];
  const callees = cacheRef.current[hub.id]?.callees ?? detail?.callees ?? [];
  const detailLoading = !detail && !cacheRef.current[hub.id];

  const centerLabel = truncate(hub.name, 16);
  const centerW = labelWidth(centerLabel, 80, 150);
  const callerYs = neighborYs(callers.length);
  const calleeYs = neighborYs(callees.length);
  const centerLeft = 280 - centerW / 2;
  const centerRight = 280 + centerW / 2;
  const leftAnchor = 120;
  const rightAnchor = 440;

  return (
    <div className="learn-demo learn-demo--hub">
      <div className="learn-demo-bar">
        <span className="learn-demo-legend">{t("Pick a hub to see what depends on it.")}</span>
        <span className="learn-demo-tag">{projectName}</span>
      </div>
      <svg
        key={hub.id}
        viewBox="0 0 560 172"
        className="learn-demo-svg learn-demo-svg--roadmap"
        role="group"
        aria-label={t("Hub connections")}
      >
        <DemoMarkers prefix="hub" />
        {callers.map((caller, i) => {
          const y = callerYs[i] ?? 86;
          const label = truncate(caller.name, 13);
          const w = labelWidth(label, 52, 116);
          const node = hubNode(caller.id, leftAnchor - w / 2, y, w, 28, label);
          return (
            <g key={`caller-${caller.id}`}>
              <DemoEdge
                d={`M ${leftAnchor + 2} ${y} C 150 ${y}, 168 86, ${centerLeft - 4} 86`}
                prefix="hub"
                tone="reach"
                flow
                draw
                index={i}
              />
              <DemoNodeBox
                node={node}
                state="is-caller"
                index={i}
                ariaLabel={t("Node {name}", { name: caller.name })}
                title={caller.name}
                onActivate={() => onOpenNode(caller.id)}
              />
            </g>
          );
        })}
        {callees.map((callee, i) => {
          const y = calleeYs[i] ?? 86;
          const label = truncate(callee.name, 13);
          const w = labelWidth(label, 52, 120);
          const node = hubNode(callee.id, rightAnchor + w / 2, y, w, 28, label);
          return (
            <g key={`callee-${callee.id}`}>
              <DemoEdge
                d={`M ${centerRight + 4} 86 C 388 86, 404 ${y}, ${rightAnchor - 2} ${y}`}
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
                title={callee.name}
                onActivate={() => onOpenNode(callee.id)}
              />
            </g>
          );
        })}
        <DemoNodeBox
          node={hubNode(hub.id, 280, 86, centerW, 40, centerLabel)}
          index={2}
          state="is-selected"
          ariaLabel={t("Node {name}", { name: hub.name })}
          title={hub.name}
          onActivate={() => onOpenNode(hub.id)}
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
          {detailLoading
            ? ` · ${t("loading callers…")}`
            : !detailLoading && callers.length === 0 && callees.length === 0
              ? ` · ${t("no direct call edges found")}`
              : ""}
        </span>
        <button type="button" className="learn-demo-link" onClick={() => onOpenNode(hub.id)}>
          {t("Open {name}", { name: truncate(hub.name, 22) })} →
        </button>
      </div>
    </div>
  );
}

// ===========================================================================
// Step 4 — Brief anatomy: the real five-part brief for a real project symbol
// ===========================================================================

export function BriefDemo({
  symbol,
  loading,
  anyAgent,
  projectName,
  onOpenNode,
}: {
  symbol: NodeRef | null;
  loading: boolean;
  anyAgent: boolean;
  projectName: string;
  onOpenNode: (id: string) => void;
}) {
  const { t, lang } = useI18n();
  const [record, setRecord] = useState<AnnotationRecord | null>(null);
  const [recordLoading, setRecordLoading] = useState(false);
  const [explaining, setExplaining] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sectionIdx, setSectionIdx] = useState(0);
  const requestRef = useRef<string | null>(null);
  const targetId = symbol?.id ?? null;

  useEffect(() => {
    let cancelled = false;
    setRecord(null);
    setError(null);
    setSectionIdx(0);
    if (!targetId) return;
    setRecordLoading(true);
    getAnnotation("node", targetId, lang)
      .then((res) => {
        if (!cancelled) setRecord(res);
      })
      .catch((e) => {
        if (!cancelled) setError(errMsg(e));
      })
      .finally(() => {
        if (!cancelled) setRecordLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [targetId, lang]);

  useEffect(
    () => () => {
      if (requestRef.current) {
        void cancelExplain(requestRef.current);
        requestRef.current = null;
      }
    },
    [],
  );

  const sections = useMemo(() => {
    if (!record) return [];
    const payload = record.payload;
    const dash = t("Not recorded");
    const inputs = (payload.inputs ?? [])
      .map((input) => (input.meaning ? `${input.name}: ${input.meaning}` : input.name))
      .join(" · ");
    const outputs = [
      payload.outputs,
      ...(payload.sideEffects?.length
        ? [`${t("Side effects")}: ${payload.sideEffects.join(" · ")}`]
        : []),
    ]
      .filter(Boolean)
      .join(" · ");
    return [
      { key: "Purpose", content: payload.purpose?.trim() || dash },
      { key: "Inputs", content: inputs || dash },
      { key: "Outputs", content: outputs || dash },
      { key: "Steps", content: (payload.steps ?? []).join(" → ") || dash },
      { key: "Risks", content: (payload.caveats ?? []).join(" · ") || dash },
    ];
  }, [record, t]);

  if (!symbol) {
    return loading ? (
      <DemoEmpty title={t("Loading project data…")} loading />
    ) : (
      <DemoEmpty
        title={t("No symbol to explain yet")}
        hint={t("Index this project so Learn can pick a real symbol from it.")}
      />
    );
  }

  const explain = async () => {
    if (explaining || !symbol) return;
    setExplaining(true);
    setError(null);
    let requestId: string | null = null;
    try {
      const installed = await detectAgents();
      const settings = getSettingsSnapshot();
      const preferred =
        installed.find((agent) => agent.id === settings.defaultAgent && agent.installed) ??
        installed.find((agent) => agent.installed);
      if (!preferred) {
        throw new Error(t("No coding-agent CLI found — install Claude Code, Codex, or opencode."));
      }
      requestId = `learn-brief-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      requestRef.current = requestId;
      const next = await explainTarget({
        requestId,
        targetKind: "node",
        targetId: symbol.id,
        agent: preferred.id,
        model: getModelForAgent(preferred.id),
        language: lang,
      });
      if (requestRef.current !== requestId) return;
      requestRef.current = null;
      setExplaining(false);
      setRecord(next);
      setSectionIdx(0);
    } catch (e) {
      if (requestId === null || requestRef.current === requestId) {
        requestRef.current = null;
        setExplaining(false);
        setError(errMsg(e));
      }
    }
  };

  const cancel = () => {
    if (!requestRef.current) return;
    void cancelExplain(requestRef.current);
    requestRef.current = null;
    setExplaining(false);
    setError(t("Explanation cancelled."));
  };

  const activeSection = sections[Math.min(sectionIdx, sections.length - 1)] ?? sections[0];

  return (
    <div className="learn-demo learn-demo--brief">
      <div className="learn-demo-bar">
        <span className="learn-demo-legend">
          <code className="learn-demo-code">{symbol.name}</code> · {t("live brief")}
        </span>
        <span className="learn-demo-hint">
          {record ? t("Click a section") : projectName}
        </span>
      </div>

      {record && activeSection ? (
        <>
          <div className="learn-brief-tabs" role="tablist" aria-label={t("Brief sections")}>
            {sections.map((item, index) => (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={index === sectionIdx}
                className={`learn-brief-tab${index === sectionIdx ? " is-active" : ""}`}
                onClick={() => setSectionIdx(index)}
              >
                {t(item.key)}
              </button>
            ))}
          </div>
          <div
            className="learn-brief-panel"
            key={`${symbol.id}-${sectionIdx}-${record.id}`}
            role="tabpanel"
          >
            <span className="learn-brief-panel-label">{t(activeSection.key)}</span>
            <p className="learn-brief-panel-text">
              <InlineText text={activeSection.content} />
            </p>
          </div>
          <div className="learn-brief-track" aria-hidden="true">
            {sections.map((item, index) => (
              <span
                key={item.key}
                className={`learn-brief-seg${index === sectionIdx ? " is-active" : ""}`}
              />
            ))}
          </div>
          <div className="learn-demo-caption">
            <span>
              {record.fresh
                ? t("Generated by {agent}", { agent: record.agent || t("local agent") })
                : t("Stale — the code changed since this brief was generated.")}
            </span>
            <button
              type="button"
              className="learn-demo-link"
              onClick={() => onOpenNode(symbol.id)}
            >
              {t("Open {name}", { name: truncate(symbol.name, 22) })} →
            </button>
          </div>
        </>
      ) : (
        <div className="learn-brief-empty">
          <div className="learn-brief-symbol">
            <span className="learn-demo-tag">{kindLabel(symbol.kind)}</span>
            <code className="learn-brief-symbol-loc">
              {shortenPath(symbol.filePath, 38)}:{symbol.startLine}
            </code>
          </div>
          {symbol.signature ? (
            <code className="learn-brief-signature">{symbol.signature}</code>
          ) : null}
          {recordLoading ? (
            <span className="learn-brief-status">
              <LoaderCircle size={13} className="spin" aria-hidden="true" />{" "}
              {t("Loading saved brief…")}
            </span>
          ) : explaining ? (
            <span className="learn-brief-status">
              <LoaderCircle size={13} className="spin" aria-hidden="true" />{" "}
              {t("Asking your local agent…")}{" "}
              <button type="button" className="learn-demo-link" onClick={cancel}>
                {t("Cancel")}
              </button>
            </span>
          ) : (
            <>
              <p className="learn-brief-empty-text">
                {t(
                  "No brief yet for {name} — generate one with your local agent to see purpose, inputs, outputs, steps and risks.",
                  { name: symbol.name },
                )}
              </p>
              {error ? (
                <span className="learn-brief-error" role="alert">
                  {error}{" "}
                  {anyAgent ? (
                    <button
                      type="button"
                      className="learn-demo-link"
                      onClick={() => void explain()}
                    >
                      {t("Retry")}
                    </button>
                  ) : null}
                </span>
              ) : null}
              <div className="learn-brief-actions">
                {anyAgent ? (
                  <button
                    type="button"
                    className="learn-chip-btn is-primary"
                    onClick={() => void explain()}
                  >
                    <Sparkles size={11} aria-hidden="true" />{" "}
                    {t("Explain {name}", { name: symbol.name })}
                  </button>
                ) : (
                  <span className="learn-demo-hint">
                    {t("Explanations need an agent CLI — exploring works without one.")}
                  </span>
                )}
                <button
                  type="button"
                  className="learn-demo-link"
                  onClick={() => onOpenNode(symbol.id)}
                >
                  {t("Open {name}", { name: truncate(symbol.name, 22) })} →
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ===========================================================================
// Step 5 — Review demo: a real worktree's branch, changed symbols and diffs
// ===========================================================================

export interface LiveReview {
  base: string;
  branch: string;
  worktreePath: string;
  overview: ReviewOverviewPayload;
}

export interface ReviewDemoState {
  loading: boolean;
  error: string | null;
  live: LiveReview | null;
}

function changeKindKey(change: string): string {
  if (change === "added") return "Added";
  if (change === "deleted") return "Deleted";
  return "Modified";
}

export function ReviewDemo({
  state,
  projectName,
}: {
  state: ReviewDemoState;
  projectName: string;
}) {
  const { t } = useI18n();
  const live = state.live;
  const symbols = live?.overview.symbols ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    if (!live) {
      setSelectedId(null);
      return;
    }
    const list = live.overview.symbols;
    setSelectedId((prev) =>
      prev && list.some((symbol) => symbol.node.id === prev) ? prev : list[0]?.node.id ?? null,
    );
  }, [live]);

  if (state.loading) {
    return <DemoEmpty title={t("Loading project data…")} loading />;
  }
  if (state.error) {
    return (
      <DemoEmpty
        title={t("Could not load branch changes")}
        hint={errMsg(state.error)}
      />
    );
  }
  if (!live) {
    return (
      <DemoEmpty
        title={t("No active branch changes")}
        hint={t(
          "Open Review to pick or create a worktree — its real branch and diffs will appear here.",
        )}
      />
    );
  }

  const selected = symbols.find((symbol) => symbol.node.id === selectedId) ?? symbols[0] ?? null;
  const diffLines = (selected?.diff ?? []).slice(0, 9);

  return (
    <div className="learn-demo learn-demo--review">
      <div className="learn-demo-bar">
        <span className="learn-review-branch" title={t("Branch comparison")}>
          <code>{live.base}</code>
          <span aria-hidden="true">←</span>
          <code>{live.branch}</code>
        </span>
        <span className="learn-demo-hint">
          {t("{files} files · {symbols} changed symbols", {
            files: live.overview.files.length,
            symbols: symbols.length,
          })}
        </span>
      </div>

      {selected ? (
        <>
          <div className="learn-review-body">
            <div className={`learn-diff${selected.change === "deleted" ? "" : " is-after"}`}>
              {diffLines.length > 0 ? (
                diffLines.map((line, index) => (
                  <div
                    key={`${selected.node.id}-${index}`}
                    className={`learn-diff-line is-${line.kind === "add" ? "add" : line.kind === "del" ? "del" : "ctx"}`}
                    style={{ "--i": index } as CSSProperties}
                  >
                    <span className="learn-diff-gutter" aria-hidden="true">
                      {line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}
                    </span>
                    <code>{line.text}</code>
                  </div>
                ))
              ) : (
                <div className="learn-review-nodiff">
                  {t("No textual diff for this symbol.")}
                </div>
              )}
            </div>
            <div className="learn-review-symbols" role="listbox" aria-label={t("Changed symbols")}>
              {symbols.slice(0, 5).map((symbol) => {
                const active = symbol.node.id === selected.node.id;
                return (
                  <button
                    key={symbol.node.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`learn-review-symbol${active ? " is-active" : ""}`}
                    onClick={() => setSelectedId(symbol.node.id)}
                    title={`${symbol.node.name} · ${symbol.node.filePath}`}
                  >
                    <span className="learn-review-symbol-name">{symbol.node.name}</span>
                    <span className="learn-review-symbol-meta">
                      <span className={`learn-review-change is-${symbol.change}`}>
                        {t(changeKindKey(symbol.change))}
                      </span>
                      <span className="learn-review-delta">
                        +{symbol.additions} −{symbol.deletions}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
          <div className="learn-demo-caption" aria-live="polite">
            <span>
              <strong>{selected.node.name}</strong> ·{" "}
              {shortenPath(selected.node.filePath, 34)}:{selected.node.startLine}
            </span>
            <span className="learn-demo-tag learn-demo-tag--warn">
              {t(changeKindKey(selected.change))}
            </span>
          </div>
        </>
      ) : (
        <div className="learn-review-empty">
          <span className="learn-demo-hint">
            {t("This branch changes files but no symbols were matched in the graph.")}
          </span>
          <ul className="learn-review-files">
            {live.overview.files.slice(0, 5).map((file) => (
              <li key={file.path}>
                <code>{shortenPath(file.path, 42)}</code>
                <span className="learn-review-delta">
                  +{file.additions} −{file.deletions}
                </span>
              </li>
            ))}
          </ul>
          <span className="learn-demo-hint">{projectName}</span>
        </div>
      )}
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
