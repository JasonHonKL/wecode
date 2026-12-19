import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  CornerDownRight,
  Info,
  LoaderCircle,
  LogIn,
  Route,
} from "lucide-react";
import { findPath, getCallFlow, getEntryPaths, getEntryPoints } from "../../lib/ipc";
import { errMsg, kindLabel, shortenPath } from "../../lib/format";
import { edgeColor } from "../../lib/kindMeta";
import { edgeSummary } from "../../lib/citations";
import { getCachedNodeDetail } from "../../lib/caches";
import { fetchNodeDetail } from "../../lib/nodes";
import type {
  CallFlowPayload,
  EntryPath,
  EntryPointsPayload,
  NodeRef,
  PathResult,
} from "../../types/wire";
import type { Selection } from "../../types/ui";
import { EntryPathStrip } from "../EntryStrip";
import { KindGlyph } from "../KindGlyph";
import { CallFlowGraph } from "../flow/CallFlowGraph";
import { FlowStartPicker } from "../flow/FlowStartPicker";
import { SymbolField } from "../flow/SymbolField";

interface FlowViewProps {
  selection: Selection | null;
  onSelectNode: (id: string) => void;
  refreshTick?: number;
}

type FlowMode = "start" | "entries" | "path";
type FlowDepthOption = 2 | 3 | 4;

const FLOW_MODES: Array<{
  id: FlowMode;
  label: string;
  hint: string;
  eyebrow: string;
  title: string;
  sub: string;
}> = [
  {
    id: "start",
    label: "From the start",
    hint: "Follow calls outward from one starting point",
    eyebrow: "Flow from the start",
    title: "Follow a flow from beginning to end",
    sub: "Follow the code from where it starts. Each card is a function or file, and arrows show what it calls.",
  },
  {
    id: "entries",
    label: "Where is this called from?",
    hint: "Trace the callers that lead to one symbol",
    eyebrow: "Entry paths",
    title: "Where is this called from?",
    sub: "See the chains of calls that lead to a symbol. Pick a target below or select one in the graph — each path starts at an entry point and ends at the target.",
  },
  {
    id: "path",
    label: "How does A reach B?",
    hint: "Find the shortest chain between two symbols",
    eyebrow: "Path finder",
    title: "How does A reach B?",
    sub: "Pick a starting symbol and a destination. We’ll show the shortest chain of calls, imports, and references between them — click any card to select it.",
  },
];

const DEPTH_OPTIONS: FlowDepthOption[] = [2, 3, 4];

function initialFrom(selection: Selection | null): NodeRef | null {
  if (selection?.kind !== "node") return null;
  return getCachedNodeDetail(selection.id)?.node ?? null;
}

interface StartState {
  current: NodeRef | null;
  history: NodeRef[];
}

function FlowRunSkeleton({ startName }: { startName: string }) {
  return (
    <div className="flow-loading flow-loading--graph" role="status">
      <div className="flow-loading-head">
        <LoaderCircle size={14} className="spin" /> Following calls from {startName}…
      </div>
      <div className="flow-graph-skel" aria-hidden="true">
        {[0, 1, 2].map((col) => (
          <div className="flow-graph-skel-col" key={col}>
            {(col === 0 ? [0] : [0, 1]).map((row) => (
              <div className="flow-skeleton-card flow-graph-skel-card" key={row}>
                <span className="skel skel-line" style={{ width: "58%" }} />
                <span className="skel skel-line" style={{ width: "36%" }} />
                <span className="skel skel-line" style={{ width: "74%" }} />
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

interface StartFlowResultProps {
  payload: CallFlowPayload;
  start: NodeRef;
  history: NodeRef[];
  depth: FlowDepthOption;
  selection: Selection | null;
  onSelectNode: (id: string) => void;
  onDepthChange: (depth: FlowDepthOption) => void;
  onChangeStart: () => void;
  onBack: () => void;
  onReroot: (node: NodeRef) => void;
  onSeeCallers: () => void;
}

function StartFlowResult({
  payload,
  start,
  history,
  depth,
  selection,
  onSelectNode,
  onDepthChange,
  onChangeStart,
  onBack,
  onReroot,
  onSeeCallers,
}: StartFlowResultProps) {
  const nodeCount = payload.nodes?.length ?? 0;
  const callCount = (payload.edges ?? []).filter((e) => e.source !== e.target).length;
  const isLeaf = nodeCount <= 1 || callCount === 0;
  const prev = history.length > 0 ? history[history.length - 1] : null;
  const payloadDepth = Number.isFinite(payload.depth) ? payload.depth : depth;
  const shallowerDepth = depth > 2 ? Math.max(2, depth - 1) : null;

  return (
    <div className="flow-result flow-result--start">
      <div className="flow-run-head">
        <div className="flow-run-head-main">
          <div className="flow-run-crumb-row">
            <span className="flow-run-eyebrow">Flow from</span>
            {prev ? (
              <button
                type="button"
                className="flow-crumb-back"
                onClick={onBack}
                title={`Back to ${prev.name}`}
              >
                <ArrowLeft size={11} aria-hidden="true" /> Back to <strong>{prev.name}</strong>
              </button>
            ) : null}
          </div>
          <h3 className="flow-run-title">
            <span className="flow-run-title-name">{start.name}</span>
          </h3>
          <div className="flow-run-meta">
            <KindGlyph kind={start.kind} size="xs" />
            <span>{kindLabel(start.kind)}</span>
            <span className="dot-sep" aria-hidden="true">
              ·
            </span>
            <span>
              {shortenPath(start.filePath, 34)}:{start.startLine}
            </span>
          </div>
          <div className="flow-run-stats">
            {nodeCount} symbol{nodeCount === 1 ? "" : "s"} · {callCount} call
            {callCount === 1 ? "" : "s"} · depth {payloadDepth}
          </div>
        </div>

        <div className="flow-run-controls">
          <div className="flow-depth">
            <span className="flow-depth-label" aria-hidden="true">
              Depth
            </span>
            <div className="seg flow-depth-seg" role="group" aria-label="How many calls deep to follow">
              {DEPTH_OPTIONS.map((d) => (
                <button
                  key={d}
                  type="button"
                  className={`seg-btn${depth === d ? " is-active" : ""}`}
                  aria-pressed={depth === d}
                  onClick={() => onDepthChange(d)}
                  title={`Show calls up to ${d} steps from the start`}
                >
                  {d}
                </button>
              ))}
            </div>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onChangeStart}
            title="Pick a different starting point"
          >
            <Route size={13} aria-hidden="true" /> Change start
          </button>
        </div>
      </div>

      {!isLeaf ? (
        <div className="flow-howto">
          <Info size={12} aria-hidden="true" />
          <span>
            Read left to right: each card is a function or file, and arrows show what it calls.
            Click a card to select it, or use “Start here” on a card to follow the flow from there.
          </span>
        </div>
      ) : null}

      {payload.truncated && !isLeaf ? (
        <div className="flow-trunc-note" role="note">
          <Info size={13} aria-hidden="true" />
          <span>
            Showing the first {nodeCount} symbols — deeper calls or more branches exist.{" "}
            {shallowerDepth
              ? `Try depth ${shallowerDepth}, or start from a function inside.`
              : "Start from a function inside to see more."}
          </span>
        </div>
      ) : null}

      {isLeaf ? (
        <div className="flow-leaf">
          <div className="flow-leaf-icon" aria-hidden="true">
            <CornerDownRight size={18} />
          </div>
          <div className="flow-leaf-copy">
            <div className="flow-leaf-title">Nothing else is called from here</div>
            <p className="flow-leaf-text">
              <strong>{start.name}</strong> is a leaf in the resolved call graph — it doesn’t call
              any other resolved symbol yet. Try starting from an entry point, or see where this
              symbol is called from.
            </p>
            <div className="flow-leaf-actions">
              <button type="button" className="btn btn-ghost btn-sm" onClick={onChangeStart}>
                Pick a different start
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={onSeeCallers}>
                <LogIn size={13} aria-hidden="true" /> Where is this called from?
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div
          className="flow-graph-viewport"
          tabIndex={0}
          role="region"
          aria-label={`Call flow diagram from ${start.name}`}
        >
          <CallFlowGraph
            payload={payload}
            selection={selection}
            onSelectNode={onSelectNode}
            onStartHere={onReroot}
          />
        </div>
      )}
    </div>
  );
}

/** Call flows: from a starting point, upstream entries → target, or a path between two symbols. */
export function FlowView({ selection, onSelectNode, refreshTick = 0 }: FlowViewProps) {
  const [mode, setMode] = useState<FlowMode>(() =>
    selection?.kind === "node" ? "entries" : "start",
  );
  const [selectedRef, setSelectedRef] = useState<NodeRef | null>(() => initialFrom(selection));
  const [from, setFrom] = useState<NodeRef | null>(() => initialFrom(selection));
  const [to, setTo] = useState<NodeRef | null>(null);
  const [result, setResult] = useState<PathResult | null>(null);
  const [searched, setSearched] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fromTouchedRef = useRef<boolean>(initialFrom(selection) !== null);
  const seqRef = useRef(0);

  // Entries → target mode state.
  const [entryTarget, setEntryTarget] = useState<NodeRef | null>(() => initialFrom(selection));
  const entryTouchedRef = useRef(false);
  const [epPaths, setEpPaths] = useState<EntryPath[]>([]);
  const [epLoading, setEpLoading] = useState(false);
  const [epError, setEpError] = useState<string | null>(null);
  const [epLoaded, setEpLoaded] = useState(false);
  const [epNonce, setEpNonce] = useState(0);
  const epSeqRef = useRef(0);

  // From the start mode state.
  const [startState, setStartState] = useState<StartState>({ current: null, history: [] });
  const start = startState.current;
  const startHistory = startState.history;
  const [flowDepth, setFlowDepth] = useState<FlowDepthOption>(3);
  const [flow, setFlow] = useState<CallFlowPayload | null>(null);
  const [flowError, setFlowError] = useState<string | null>(null);
  const [flowNonce, setFlowNonce] = useState(0);
  const flowSeqRef = useRef(0);
  const [pts, setPts] = useState<EntryPointsPayload | null>(null);
  const [ptsLoading, setPtsLoading] = useState(false);
  const [ptsError, setPtsError] = useState<string | null>(null);
  const [ptsNonce, setPtsNonce] = useState(0);
  const ptsSeqRef = useRef(0);
  const viewRef = useRef<HTMLDivElement | null>(null);
  const scrollViewTop = useCallback(() => {
    viewRef.current?.scrollTo({ top: 0 });
  }, []);

  // Track the currently selected node (for the "Use selected" shortcut + prefill).
  useEffect(() => {
    if (selection?.kind !== "node") {
      setSelectedRef(null);
      return;
    }
    const cached = getCachedNodeDetail(selection.id)?.node ?? null;
    if (cached) {
      setSelectedRef(cached);
      return;
    }
    let alive = true;
    fetchNodeDetail(selection.id)
      .then((d) => {
        if (alive) setSelectedRef(d.node);
      })
      .catch(() => {
        if (alive) setSelectedRef(null);
      });
    return () => {
      alive = false;
    };
  }, [selection]);

  useEffect(() => {
    if (!fromTouchedRef.current && selectedRef) {
      fromTouchedRef.current = true;
      setFrom(selectedRef);
    }
  }, [selectedRef]);

  // Keep the entries target in sync with the active selection until the user picks one manually.
  useEffect(() => {
    if (entryTouchedRef.current) return;
    setEntryTarget(selectedRef);
  }, [selectedRef]);

  // Auto-run the upstream entry search whenever the target (or data revision) changes.
  useEffect(() => {
    const targetId = entryTarget?.id ?? null;
    if (mode !== "entries" || !targetId) {
      epSeqRef.current += 1;
      setEpPaths([]);
      setEpLoading(false);
      setEpError(null);
      setEpLoaded(false);
      return;
    }
    const seq = ++epSeqRef.current;
    setEpPaths([]);
    setEpLoading(true);
    setEpError(null);
    setEpLoaded(false);
    getEntryPaths(targetId, 6)
      .then((res) => {
        if (epSeqRef.current !== seq) return;
        setEpPaths(Array.isArray(res) ? res : []);
        setEpLoading(false);
        setEpLoaded(true);
      })
      .catch((e) => {
        if (epSeqRef.current !== seq) return;
        setEpError(errMsg(e));
        setEpLoading(false);
        setEpLoaded(true);
      });
  }, [mode, entryTarget?.id, epNonce, refreshTick]);

  // Fetch the branching call flow whenever the start, depth, or data revision changes.
  useEffect(() => {
    if (mode !== "start" || !start) {
      flowSeqRef.current += 1;
      setFlow(null);
      setFlowError(null);
      return;
    }
    const seq = ++flowSeqRef.current;
    setFlow(null);
    setFlowError(null);
    getCallFlow(start.id, flowDepth)
      .then((res) => {
        if (flowSeqRef.current !== seq) return;
        if (!res || !res.root) throw new Error("Empty call flow result");
        setFlow(res);
      })
      .catch((e) => {
        if (flowSeqRef.current !== seq) return;
        setFlowError(errMsg(e));
      });
  }, [mode, start?.id, flowDepth, flowNonce, refreshTick]);

  // Load entry files for the "Start here" list while the picker is open.
  useEffect(() => {
    if (mode !== "start" || start) return;
    const seq = ++ptsSeqRef.current;
    setPtsLoading(true);
    setPtsError(null);
    getEntryPoints(6)
      .then((res) => {
        if (ptsSeqRef.current !== seq) return;
        setPts(res ?? { topLevel: [], tests: [], hubs: [] });
        setPtsLoading(false);
      })
      .catch((e) => {
        if (ptsSeqRef.current !== seq) return;
        setPtsError(errMsg(e));
        setPtsLoading(false);
      });
  }, [mode, start, ptsNonce, refreshTick]);

  const resetResult = useCallback(() => {
    seqRef.current += 1;
    setResult(null);
    setSearched(false);
    setError(null);
    setLoading(false);
  }, []);

  const handleFrom = (node: NodeRef | null) => {
    fromTouchedRef.current = true;
    setFrom(node);
    resetResult();
  };
  const handleTo = (node: NodeRef | null) => {
    setTo(node);
    resetResult();
  };
  const useSelectedAsFrom = () => {
    if (!selectedRef) return;
    fromTouchedRef.current = true;
    setFrom(selectedRef);
    resetResult();
  };
  const useSelectedAsTo = () => {
    if (!selectedRef) return;
    setTo(selectedRef);
    resetResult();
  };
  const swap = () => {
    if (!from && !to) return;
    fromTouchedRef.current = true;
    setFrom(to);
    setTo(from);
    resetResult();
  };

  const handleEntryTarget = (node: NodeRef | null) => {
    entryTouchedRef.current = true;
    setEntryTarget(node);
  };
  const useSelectedAsEntryTarget = () => {
    if (!selectedRef) return;
    entryTouchedRef.current = false;
    setEntryTarget(selectedRef);
  };
  const retryEntryPaths = () => setEpNonce((n) => n + 1);

  // From-the-start handlers.
  const pickStart = useCallback((node: NodeRef) => {
    setStartState({ current: node, history: [] });
    flowSeqRef.current += 1;
    setFlow(null);
    setFlowError(null);
    scrollViewTop();
  }, [scrollViewTop]);

  const useSelectedAsStart = () => {
    if (selectedRef) pickStart(selectedRef);
  };

  const rerootStart = useCallback(
    (node: NodeRef) => {
      if (start && start.id === node.id) return;
      setStartState((s) => {
        if (!s.current) return { current: node, history: [] };
        if (s.current.id === node.id) return s;
        return { current: node, history: [...s.history, s.current] };
      });
      flowSeqRef.current += 1;
      setFlow(null);
      setFlowError(null);
      scrollViewTop();
    },
    [start, scrollViewTop],
  );

  const goBackStart = useCallback(() => {
    setStartState((s) => {
      if (s.history.length === 0) return s;
      return {
        current: s.history[s.history.length - 1],
        history: s.history.slice(0, -1),
      };
    });
    flowSeqRef.current += 1;
    setFlow(null);
    setFlowError(null);
    scrollViewTop();
  }, [scrollViewTop]);

  const changeStart = useCallback(() => {
    setStartState({ current: null, history: [] });
    flowSeqRef.current += 1;
    setFlow(null);
    setFlowError(null);
  }, []);

  const changeFlowDepth = (next: FlowDepthOption) => {
    if (next === flowDepth) return;
    setFlowDepth(next);
    flowSeqRef.current += 1;
    setFlow(null);
    setFlowError(null);
  };

  const seeCallersOfStart = () => {
    if (!start) return;
    entryTouchedRef.current = true;
    setEntryTarget(start);
    setMode("entries");
  };

  const retryEntryPoints = () => setPtsNonce((n) => n + 1);

  const sameSymbol = !!from && !!to && from.id === to.id;

  const run = async () => {
    if (!from || !to || sameSymbol || loading) return;
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    setResult(null);
    setSearched(false);
    try {
      const res = await findPath(from.id, to.id, 8);
      if (seqRef.current !== seq) return;
      setResult(res ?? null);
      setSearched(true);
      setLoading(false);
    } catch (e) {
      if (seqRef.current !== seq) return;
      setError(errMsg(e));
      setLoading(false);
    }
  };

  const edgeItems = useMemo(() => result?.edges ?? [], [result]);
  const entryBusy = epLoading || (!!entryTarget && !epLoaded && !epError);
  const modeCopy = FLOW_MODES.find((m) => m.id === mode) ?? FLOW_MODES[0];

  return (
    <div className="flow-view" ref={viewRef}>
      <div className="flow-inner">
        <div className="flow-header">
          <div className="eyebrow">{modeCopy.eyebrow}</div>
          <h2 className="flow-title">{modeCopy.title}</h2>
          <p className="flow-sub">{modeCopy.sub}</p>
        </div>

        <div className="flow-mode-bar">
          <div className="seg flow-mode-seg" role="group" aria-label="Flow mode">
            {FLOW_MODES.map((m) => (
              <button
                key={m.id}
                type="button"
                className={`seg-btn${mode === m.id ? " is-active" : ""}`}
                aria-pressed={mode === m.id}
                onClick={() => setMode(m.id)}
              >
                {m.label}
              </button>
            ))}
          </div>
          <span className="flow-mode-hint">{modeCopy.hint}</span>
        </div>

        {mode === "start" ? (
          start ? (
            <div className="flow-start-run">
              {flowError ? (
                <div className="banner banner--error flow-banner flow-run-error" role="alert">
                  <AlertTriangle size={15} />
                  <span className="banner-grow">Flow lookup failed: {flowError}</span>
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => setFlowNonce((n) => n + 1)}
                  >
                    Retry
                  </button>
                  <button type="button" className="link-btn" onClick={changeStart}>
                    Change start
                  </button>
                </div>
              ) : flow && flow.root.id === start.id ? (
                <StartFlowResult
                  payload={flow}
                  start={start}
                  history={startHistory}
                  depth={flowDepth}
                  selection={selection}
                  onSelectNode={onSelectNode}
                  onDepthChange={changeFlowDepth}
                  onChangeStart={changeStart}
                  onBack={goBackStart}
                  onReroot={rerootStart}
                  onSeeCallers={seeCallersOfStart}
                />
              ) : (
                <FlowRunSkeleton startName={start.name} />
              )}
            </div>
          ) : (
            <FlowStartPicker
              data={pts}
              loading={ptsLoading}
              error={ptsError}
              selectedNode={selectedRef}
              hasNodeSelection={selection?.kind === "node"}
              onPick={pickStart}
              onUseSelected={useSelectedAsStart}
              onRetry={retryEntryPoints}
            />
          )
        ) : mode === "path" ? (
          <>
            <div className="flow-form">
              <SymbolField
                label="From"
                value={from}
                onChange={handleFrom}
                placeholder="Search start symbol…"
                selectedNode={selectedRef}
                onUseSelected={useSelectedAsFrom}
              />
              <button
                type="button"
                className="flow-swap"
                onClick={swap}
                disabled={!from && !to}
                title="Swap start and destination"
                aria-label="Swap start and destination"
              >
                <ArrowLeftRight size={15} />
              </button>
              <SymbolField
                label="To"
                value={to}
                onChange={handleTo}
                placeholder="Search destination symbol…"
                selectedNode={selectedRef}
                onUseSelected={useSelectedAsTo}
              />
            </div>

            <div className="flow-actions">
              <button
                type="button"
                className="btn btn-primary btn-lg"
                onClick={() => void run()}
                disabled={!from || !to || sameSymbol || loading}
              >
                {loading ? <LoaderCircle size={14} className="spin" /> : <Route size={14} />}
                {loading ? "Finding path…" : "Find path"}
              </button>
              <span className="flow-actions-hint">
                {sameSymbol
                  ? "Start and destination are the same symbol — pick a different destination."
                  : "Directed path · up to 8 hops"}
              </span>
            </div>

            <div className="flow-result-area">
              {loading ? (
                <div className="flow-loading" role="status">
                  <div className="flow-loading-head">
                    <LoaderCircle size={14} className="spin" /> Searching for a path…
                  </div>
                  <div className="flow-skeleton-strip">
                    {[0, 1, 2].map((i) => (
                      <Fragment key={i}>
                        <div className="flow-skeleton-card">
                          <span className="skel skel-line" style={{ width: "62%" }} />
                          <span className="skel skel-line" style={{ width: "40%" }} />
                          <span className="skel skel-line" style={{ width: "78%" }} />
                        </div>
                        {i < 2 ? <span className="flow-skeleton-arrow" /> : null}
                      </Fragment>
                    ))}
                  </div>
                </div>
              ) : error ? (
                <div className="banner banner--error flow-banner" role="alert">
                  <AlertTriangle size={15} />
                  <span className="banner-grow">Path search failed: {error}</span>
                  <button type="button" className="link-btn" onClick={() => void run()}>
                    Retry
                  </button>
                </div>
              ) : result ? (
                <div className="flow-result">
                  <div className="flow-result-head">
                    <span className="flow-result-title">Path found</span>
                    <span className="flow-result-meta">
                      {result.nodes.length} step{result.nodes.length === 1 ? "" : "s"} ·{" "}
                      {edgeItems.length} edge{edgeItems.length === 1 ? "" : "s"} · {result.from.name}{" "}
                      → {result.to.name}
                    </span>
                  </div>
                  <div className="flow-strip">
                    {result.nodes.map((n, i) => {
                      const edge = i > 0 ? edgeItems[i - 1] : null;
                      return (
                        <Fragment key={`${n.id}-${i}`}>
                          {i > 0 ? (
                            <div className="flow-connector">
                              <span
                                className="flow-edge-label"
                                title={
                                  edge
                                    ? `${edge.kind}${edge.line != null ? ` · line ${edge.line}` : ""}`
                                    : "step"
                                }
                              >
                                <span
                                  className="edge-dot"
                                  style={{ background: edgeColor(edge?.kind) }}
                                  aria-hidden="true"
                                />
                                {edge ? edgeSummary([edge]) : "→"}
                              </span>
                              <div className="flow-arrow">
                                <span className="flow-arrow-line" />
                                <ArrowRight size={14} className="flow-arrow-head" />
                              </div>
                            </div>
                          ) : null}
                          <button
                            type="button"
                            className={`flow-card${selection?.kind === "node" && selection.id === n.id ? " is-selected" : ""}`}
                            onClick={() => onSelectNode(n.id)}
                            title={`${n.qualifiedName || n.name}\n${n.filePath}:${n.startLine}\nClick to select`}
                          >
                            <div className="flow-card-top">
                              <KindGlyph kind={n.kind} size="sm" />
                              <span className="flow-card-name">{n.name}</span>
                            </div>
                            <div className="flow-card-kind">
                              {kindLabel(n.kind)}
                              {n.isExported ? " · exported" : ""}
                            </div>
                            {n.signature ? (
                              <div className="flow-card-sig">{n.signature}</div>
                            ) : null}
                            <div className="flow-card-loc">
                              {shortenPath(n.filePath, 30)}:{n.startLine}
                            </div>
                          </button>
                        </Fragment>
                      );
                    })}
                  </div>
                </div>
              ) : searched ? (
                <div className="flow-noresult">
                  <div className="flow-noresult-icon">
                    <Route size={18} />
                  </div>
                  <div>
                    <div className="flow-noresult-title">No path found within 8 hops</div>
                    <div className="flow-noresult-text">
                      There is no directed chain from <strong>{from?.name}</strong> to{" "}
                      <strong>{to?.name}</strong>. Try swapping the direction, or pick a symbol that
                      is called from the other side.
                    </div>
                    <div className="flow-noresult-actions">
                      <button type="button" className="btn btn-ghost btn-sm" onClick={swap}>
                        <ArrowLeftRight size={13} /> Swap and try again
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flow-intro">
                  <div className="flow-intro-diagram" aria-hidden="true">
                    <div className="flow-intro-node">
                      <span className="fin-dot fin-dot--from" /> Start
                    </div>
                    <div className="flow-intro-edge">
                      <span>calls</span>
                      <span className="flow-intro-line" />
                    </div>
                    <div className="flow-intro-node">
                      <span className="fin-dot" /> …
                    </div>
                    <div className="flow-intro-edge">
                      <span>calls</span>
                      <span className="flow-intro-line" />
                    </div>
                    <div className="flow-intro-node">
                      <span className="fin-dot fin-dot--to" /> Destination
                    </div>
                  </div>
                  <p>
                    Pick a start and a destination above, then run <strong>Find path</strong>. We
                    show the shortest chain of calls, imports, and references between them.
                  </p>
                </div>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="flow-form flow-form--entries">
              <SymbolField
                label="Target"
                value={entryTarget}
                onChange={handleEntryTarget}
                placeholder="Search target symbol…"
                selectedNode={selectedRef}
                onUseSelected={useSelectedAsEntryTarget}
              />
            </div>

            <div className="flow-actions">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={retryEntryPaths}
                disabled={!entryTarget || entryBusy}
                title="Re-run the entry path search"
              >
                {entryBusy ? (
                  <LoaderCircle size={13} className="spin" />
                ) : (
                  <Route size={13} />
                )}
                {entryBusy ? "Tracing…" : "Refresh paths"}
              </button>
              <span className="flow-actions-hint">
                Auto-runs when the target changes · up to 6 shortest entry → target chains
              </span>
            </div>

            <div className="flow-result-area">
              {!entryTarget ? (
                <div className="flow-intro">
                  <div className="flow-intro-diagram" aria-hidden="true">
                    <div className="flow-intro-node">
                      <span className="fin-dot fin-dot--from" /> Entry
                    </div>
                    <div className="flow-intro-edge">
                      <span>calls</span>
                      <span className="flow-intro-line" />
                    </div>
                    <div className="flow-intro-node">
                      <span className="fin-dot" /> …
                    </div>
                    <div className="flow-intro-edge">
                      <span>calls</span>
                      <span className="flow-intro-line" />
                    </div>
                    <div className="flow-intro-node">
                      <span className="fin-dot fin-dot--to" /> Target
                    </div>
                  </div>
                  <p>
                    Pick a <strong>Target</strong> symbol above — or select a node in the graph — to
                    see the shortest call chains that reach it from upstream entries.
                  </p>
                </div>
              ) : entryBusy ? (
                <div className="flow-loading" role="status">
                  <div className="flow-loading-head">
                    <LoaderCircle size={14} className="spin" /> Tracing upstream entry paths…
                  </div>
                  {[0, 1].map((row) => (
                    <div
                      className={`flow-skeleton-strip${row > 0 ? " entry-loading-row" : ""}`}
                      key={row}
                    >
                      {[0, 1, 2].map((i) => (
                        <Fragment key={i}>
                          <div className="flow-skeleton-card">
                            <span className="skel skel-line" style={{ width: "62%" }} />
                            <span className="skel skel-line" style={{ width: "40%" }} />
                            <span className="skel skel-line" style={{ width: "78%" }} />
                          </div>
                          {i < 2 ? <span className="flow-skeleton-arrow" /> : null}
                        </Fragment>
                      ))}
                    </div>
                  ))}
                </div>
              ) : epError ? (
                <div className="banner banner--error flow-banner" role="alert">
                  <AlertTriangle size={15} />
                  <span className="banner-grow">Entry path search failed: {epError}</span>
                  <button type="button" className="link-btn" onClick={retryEntryPaths}>
                    Retry
                  </button>
                </div>
              ) : epPaths.length === 0 ? (
                <div className="flow-noresult">
                  <div className="flow-noresult-icon">
                    <LogIn size={18} />
                  </div>
                  <div>
                    <div className="flow-noresult-title">No upstream entry found</div>
                    <div className="flow-noresult-text">
                      <strong>{entryTarget.name}</strong> has no resolved callers in the graph — it
                      may be an entry itself, or its callers are unresolved.
                    </div>
                  </div>
                </div>
              ) : (
                <div className="entry-paths">
                  <div className="entry-paths-summary">
                    <span className="flow-result-title">
                      {epPaths.length} upstream path{epPaths.length === 1 ? "" : "s"}
                    </span>
                    <span className="flow-result-meta">
                      shortest chains to {entryTarget.name} · {epPaths.length >= 6 ? "up to 6 shown" : "ordered by root kind"}
                    </span>
                  </div>
                  {epPaths.map((p, i) => (
                    <EntryPathStrip
                      key={`${p.entry.id}:${i}`}
                      entryPath={p}
                      index={i}
                      selection={selection}
                      onSelectNode={onSelectNode}
                    />
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
