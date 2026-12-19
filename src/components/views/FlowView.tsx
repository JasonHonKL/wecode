import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  CornerDownRight,
  LoaderCircle,
  LogIn,
  Route,
  Search,
  X,
} from "lucide-react";
import { findPath, getEntryPaths, searchNodes } from "../../lib/ipc";
import { errMsg, kindLabel, shortenPath } from "../../lib/format";
import { edgeColor } from "../../lib/kindMeta";
import { edgeSummary } from "../../lib/citations";
import { getCachedNodeDetail } from "../../lib/caches";
import { fetchNodeDetail } from "../../lib/nodes";
import { useDebouncedValue } from "../../hooks/useDebouncedValue";
import type { EntryPath, NodeRef, PathResult, SearchHit } from "../../types/wire";
import type { Selection } from "../../types/ui";
import { EntryPathStrip } from "../EntryStrip";
import { KindGlyph } from "../KindGlyph";

interface SymbolFieldProps {
  label: string;
  value: NodeRef | null;
  onChange: (node: NodeRef | null) => void;
  placeholder: string;
  selectedNode: NodeRef | null;
  onUseSelected: () => void;
}

function SymbolField({ label, value, onChange, placeholder, selectedNode, onUseSelected }: SymbolFieldProps) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [results, setResults] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const debounced = useDebouncedValue(query.trim(), 170);
  const trimmed = query.trim();
  const pending = trimmed !== debounced;

  useEffect(() => {
    const onDown = (ev: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(ev.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, []);

  useEffect(() => {
    const q = debounced.trim();
    if (!q) {
      setResults([]);
      setLoading(false);
      setError(null);
      setSearched(false);
      return;
    }
    let alive = true;
    setLoading(true);
    setError(null);
    searchNodes(q, 10)
      .then((hits) => {
        if (!alive) return;
        setResults(Array.isArray(hits) ? hits : []);
        setActiveIndex(0);
        setSearched(true);
        setLoading(false);
      })
      .catch((e) => {
        if (!alive) return;
        setError(errMsg(e));
        setResults([]);
        setSearched(true);
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [debounced]);

  const busy = loading || (pending && trimmed.length > 0);
  const canUseSelected = !!selectedNode && selectedNode.id !== value?.id;

  const pick = (hit: SearchHit) => {
    onChange(hit.node);
    setQuery("");
    setOpen(false);
  };

  const clear = () => {
    onChange(null);
    setQuery("");
    setOpen(true);
    window.requestAnimationFrame(() => inputRef.current?.focus());
  };

  return (
    <div className="flow-field" ref={wrapRef}>
      <div className="flow-field-head">
        <span className="section-label">{label}</span>
        {canUseSelected && selectedNode ? (
          <button
            type="button"
            className="link-btn flow-use-selected"
            onClick={onUseSelected}
            title={`Use the currently selected symbol (${selectedNode.name})`}
          >
            <CornerDownRight size={11} /> Use selected: {selectedNode.name}
          </button>
        ) : null}
      </div>

      {value ? (
        <div className="flow-picked">
          <KindGlyph kind={value.kind} size="sm" />
          <div className="flow-picked-main">
            <div className="flow-picked-name">{value.name}</div>
            <div className="flow-picked-sub">
              {kindLabel(value.kind)} · {shortenPath(value.filePath, 30)}:{value.startLine}
            </div>
          </div>
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            onClick={clear}
            aria-label={`Clear ${label.toLowerCase()}`}
            title="Choose a different symbol"
          >
            <X size={13} />
          </button>
        </div>
      ) : (
        <div className="flow-input-wrap">
          <Search size={13} className="flow-input-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            className="text-input flow-input"
            placeholder={placeholder}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setOpen(true);
            }}
            onFocus={() => setOpen(true)}
            onKeyDown={(ev) => {
              if (ev.key === "ArrowDown") {
                ev.preventDefault();
                if (results.length > 0) setActiveIndex((i) => (i + 1) % results.length);
              } else if (ev.key === "ArrowUp") {
                ev.preventDefault();
                if (results.length > 0) setActiveIndex((i) => (i - 1 + results.length) % results.length);
              } else if (ev.key === "Enter") {
                ev.preventDefault();
                if (open && results.length > 0) pick(results[Math.min(activeIndex, results.length - 1)]);
              } else if (ev.key === "Escape") {
                setOpen(false);
              }
            }}
            spellCheck={false}
            autoComplete="off"
            aria-label={`Search ${label.toLowerCase()} symbol`}
          />
          {busy ? <LoaderCircle size={13} className="spin flow-input-spin" /> : null}
          {open ? (
            <div className="flow-dropdown" role="listbox">
              {!trimmed ? (
                <div className="flow-dropdown-state">Type a symbol name to search…</div>
              ) : error ? (
                <div className="flow-dropdown-state is-error">{error}</div>
              ) : searched && !busy && results.length === 0 ? (
                <div className="flow-dropdown-state">No symbols match “{trimmed}”.</div>
              ) : results.length === 0 ? (
                <div className="flow-dropdown-state">
                  <LoaderCircle size={12} className="spin" /> Searching…
                </div>
              ) : (
                results.map((hit, i) => (
                  <button
                    key={hit.node.id}
                    type="button"
                    role="option"
                    aria-selected={i === activeIndex}
                    className={`flow-option${i === activeIndex ? " is-active" : ""}`}
                    onMouseMove={() => {
                      if (i !== activeIndex) setActiveIndex(i);
                    }}
                    onClick={() => pick(hit)}
                  >
                    <KindGlyph kind={hit.node.kind} size="xs" />
                    <span className="flow-option-name">{hit.node.name}</span>
                    <span className="flow-option-loc">
                      {shortenPath(hit.node.filePath, 24)}:{hit.node.startLine}
                    </span>
                  </button>
                ))
              )}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

interface FlowViewProps {
  selection: Selection | null;
  onSelectNode: (id: string) => void;
  refreshTick?: number;
}

type FlowMode = "path" | "entries";

function initialFrom(selection: Selection | null): NodeRef | null {
  if (selection?.kind !== "node") return null;
  return getCachedNodeDetail(selection.id)?.node ?? null;
}

/** Path finder between two symbols, plus upstream entry → target call flows. */
export function FlowView({ selection, onSelectNode, refreshTick = 0 }: FlowViewProps) {
  const [mode, setMode] = useState<FlowMode>(() => (selection?.kind === "node" ? "entries" : "path"));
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

  return (
    <div className="flow-view">
      <div className="flow-inner">
        <div className="flow-header">
          <div className="eyebrow">{mode === "entries" ? "Entry paths" : "Flow finder"}</div>
          <h2 className="flow-title">
            {mode === "entries"
              ? "Where is this symbol called from?"
              : "How does one symbol reach another?"}
          </h2>
          <p className="flow-sub">
            {mode === "entries"
              ? "The shortest call chains from upstream roots — test files, module-level code, or top callers that nothing else calls — to the target symbol. Follow resolved calls, references and instantiations; click any card to select it."
              : "Trace a directed chain of calls, imports and references through the graph. Click any card in the result to select that symbol."}
          </p>
        </div>

        <div className="flow-mode-bar">
          <div className="seg flow-mode-seg" role="group" aria-label="Flow mode">
            <button
              type="button"
              className={`seg-btn${mode === "path" ? " is-active" : ""}`}
              aria-pressed={mode === "path"}
              onClick={() => setMode("path")}
            >
              Between symbols
            </button>
            <button
              type="button"
              className={`seg-btn${mode === "entries" ? " is-active" : ""}`}
              aria-pressed={mode === "entries"}
              onClick={() => setMode("entries")}
            >
              Entries → target
            </button>
          </div>
          <span className="flow-mode-hint">
            {mode === "path"
              ? "From → To · directed path finder"
              : "Upstream entries → target · shortest chains"}
          </span>
        </div>

        {mode === "path" ? (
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
                    Choose a start and destination symbol, then run <strong>Find path</strong>. We
                    use the shortest directed chain of resolved calls, imports and references
                    between them.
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
