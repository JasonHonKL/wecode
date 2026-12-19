import { useEffect, useRef, useState } from "react";
import { CornerDownRight, LoaderCircle, Search, X } from "lucide-react";
import { searchNodes } from "../../lib/ipc";
import { errMsg, kindLabel, shortenPath } from "../../lib/format";
import { useI18n } from "../../i18n";
import { useDebouncedValue } from "../../hooks/useDebouncedValue";
import type { NodeRef, SearchHit } from "../../types/wire";
import { KindGlyph } from "../KindGlyph";

export interface SymbolFieldProps {
  label: string;
  value: NodeRef | null;
  onChange: (node: NodeRef | null) => void;
  placeholder: string;
  selectedNode: NodeRef | null;
  onUseSelected: () => void;
}

/** Search field for picking a symbol; optionally offers the currently selected graph node. */
export function SymbolField({
  label,
  value,
  onChange,
  placeholder,
  selectedNode,
  onUseSelected,
}: SymbolFieldProps) {
  const { t } = useI18n();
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
            title={t("Use the currently selected symbol ({name})", { name: selectedNode.name })}
          >
            <CornerDownRight size={11} /> {t("Use selected: {name}", { name: selectedNode.name })}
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
            aria-label={t("Clear {label}", { label: label.toLowerCase() })}
            title={t("Choose a different symbol")}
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
            aria-label={t("Search {label} symbol", { label: label.toLowerCase() })}
          />
          {busy ? <LoaderCircle size={13} className="spin flow-input-spin" /> : null}
          {open ? (
            <div className="flow-dropdown" role="listbox">
              {!trimmed ? (
                <div className="flow-dropdown-state">{t("Type a symbol name to search…")}</div>
              ) : error ? (
                <div className="flow-dropdown-state is-error">{error}</div>
              ) : searched && !busy && results.length === 0 ? (
                <div className="flow-dropdown-state">
                  {t("No symbols match “{query}”.", { query: trimmed })}
                </div>
              ) : results.length === 0 ? (
                <div className="flow-dropdown-state">
                  <LoaderCircle size={12} className="spin" /> {t("Searching…")}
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
