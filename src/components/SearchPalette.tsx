import { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, CornerDownLeft, LoaderCircle, Search } from "lucide-react";
import { searchNodes } from "../lib/ipc";
import { errMsg, kindLabel } from "../lib/format";
import { dependentsLabel } from "../lib/entries";
import { useDebouncedValue } from "../hooks/useDebouncedValue";
import type { MapPayload, NodeRef, SearchHit } from "../types/wire";
import { KindGlyph } from "./KindGlyph";
import { tCount, useI18n } from "../i18n";

interface SearchPaletteProps {
  onClose: () => void;
  onPick: (node: NodeRef) => void;
  onPickModule: (path: string) => void;
  map: MapPayload | null;
}

export function SearchPalette({ onClose, onPick, onPickModule, map }: SearchPaletteProps) {
  const { t: tr } = useI18n();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const debounced = useDebouncedValue(query.trim(), 160);
  const trimmed = query.trim();
  const pending = trimmed !== debounced;

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    const q = debounced.trim();
    if (!q) {
      setResults([]);
      setError(null);
      setLoading(false);
      setSearched(false);
      return;
    }
    let alive = true;
    setLoading(true);
    setError(null);
    searchNodes(q, 20)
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

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${activeIndex}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, results]);

  const topModules = useMemo(() => {
    const mods = map?.modules ?? [];
    return [...mods].sort((a, b) => b.dependents - a.dependents || b.symbolCount - a.symbolCount).slice(0, 5);
  }, [map]);

  const busy = loading || (pending && trimmed.length > 0);
  const showResults = trimmed.length > 0;

  const move = (delta: number) => {
    if (results.length === 0) return;
    setActiveIndex((i) => (i + delta + results.length) % results.length);
  };

  const choose = (hit: SearchHit | undefined) => {
    if (hit) onPick(hit.node);
  };

  return (
    <div
      className="palette-backdrop"
      onMouseDown={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <div className="palette" role="dialog" aria-modal="true" aria-label={tr("Search symbols")}>
        <div className="palette-input-row">
          <Search size={16} className="palette-input-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            className="palette-input"
            placeholder={tr("Search symbols by name…")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(ev) => {
              if (ev.key === "ArrowDown") {
                ev.preventDefault();
                move(1);
              } else if (ev.key === "ArrowUp") {
                ev.preventDefault();
                move(-1);
              } else if (ev.key === "Enter") {
                ev.preventDefault();
                if (results.length > 0) choose(results[Math.min(activeIndex, results.length - 1)]);
              } else if (ev.key === "Escape") {
                ev.preventDefault();
                onClose();
              }
            }}
            spellCheck={false}
            autoComplete="off"
            aria-label={tr("Search symbols")}
          />
          {busy ? <LoaderCircle size={14} className="spin palette-spin" /> : null}
          <kbd className="palette-esc">esc</kbd>
        </div>

        <div className="palette-body" ref={listRef}>
          {!showResults ? (
            <div className="palette-home">
              <div className="palette-section-label">{tr("Search the graph")}</div>
              <p className="palette-hint">
                {tr("Find functions, classes, types and files by name. Results jump straight to the symbol with its brief and follow-up Q&A.")}
              </p>
              {topModules.length > 0 ? (
                <>
                  <div className="palette-section-label palette-section-label--spaced">
                    {tr("Most depended-on modules")}
                  </div>
                  {topModules.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className="pal-row pal-row--module"
                      onClick={() => onPickModule(m.path)}
                    >
                      <KindGlyph kind="folder" size="sm" />
                      <span className="pal-row-main">
                        <span className="pal-row-name">{m.label || m.path}</span>
                        <span className="pal-row-sub">
                          {tCount(m.fileCount, "{n} file", "{n} files")} ·{" "}
                          {tCount(m.symbolCount, "{n} symbol", "{n} symbols")}
                        </span>
                      </span>
                      <span className="pal-row-side">
                        <span className="pal-row-kind">{dependentsLabel(m.dependents)}</span>
                      </span>
                    </button>
                  ))}
                </>
              ) : null}
            </div>
          ) : error ? (
            <div className="palette-state palette-state--error">
              <AlertCircle size={14} /> {tr("Couldn’t search symbols: {error}", { error })}
            </div>
          ) : searched && !busy && results.length === 0 ? (
            <div className="palette-state">
              {tr("No symbols match “{query}”.", { query: trimmed })}
            </div>
          ) : results.length === 0 ? (
            <div className="palette-state">
              <LoaderCircle size={13} className="spin" /> {tr("Searching…")}
            </div>
          ) : (
            <div className="pal-list" role="listbox" aria-label={tr("Search results")}>
              {results.map((hit, i) => (
                <button
                  key={hit.node.id}
                  type="button"
                  role="option"
                  aria-selected={i === activeIndex}
                  data-idx={i}
                  className={`pal-row${i === activeIndex ? " is-active" : ""}`}
                  onMouseMove={() => {
                    if (i !== activeIndex) setActiveIndex(i);
                  }}
                  onClick={() => choose(hit)}
                  title={`${hit.node.qualifiedName || hit.node.name} · ${hit.node.filePath}:${hit.node.startLine}`}
                >
                  <KindGlyph kind={hit.node.kind} size="sm" />
                  <span className="pal-row-main">
                    <span className="pal-row-name">{hit.node.name}</span>
                    <span className="pal-row-sub">
                      {hit.node.filePath}:{hit.node.startLine}
                    </span>
                  </span>
                  <span className="pal-row-side">
                    <span className="pal-row-kind">{kindLabel(hit.node.kind)}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="palette-foot">
          <span className="palette-foot-hint">
            <kbd>↑</kbd>
            <kbd>↓</kbd> {tr("navigate")}
          </span>
          <span className="palette-foot-hint">
            <kbd>
              <CornerDownLeft size={11} />
            </kbd>{" "}
            {tr("open")}
          </span>
          <span className="palette-foot-hint">
            <kbd>esc</kbd> {tr("close")}
          </span>
          {showResults && !busy ? (
            <span className="palette-foot-count">
              {tCount(results.length, "{n} result", "{n} results")}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}
