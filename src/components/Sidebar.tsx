import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  FileCode,
  Folder,
  FolderOpen,
  LoaderCircle,
  PanelLeftClose,
  Search,
  X,
} from "lucide-react";
import { searchNodes } from "../lib/ipc";
import { errMsg, formatNumber, kindLabel } from "../lib/format";
import { kindTone } from "../lib/kindMeta";
import { normalizeFolderPath } from "../lib/tree";
import { useDebouncedValue } from "../hooks/useDebouncedValue";
import { useResizablePanel } from "../hooks/useResizablePanel";
import type { FileTreeNode, GraphStats, NodeKind, NodeRef, SearchHit } from "../types/wire";
import type { Selection } from "../types/ui";
import { KindGlyph } from "./KindGlyph";
import { PanelResizeHandle } from "./PanelResizeHandle";
import { PathText } from "./PathText";

interface SidebarProps {
  root: FileTreeNode;
  stats: GraphStats | null;
  selection: Selection | null;
  loading: boolean;
  onSelectFolder: (path: string) => void;
  onOpenFile: (filePath: string) => void;
  onSelectNode: (node: NodeRef) => void;
  onCollapse: () => void;
}

interface TreeRowProps {
  node: FileTreeNode;
  depth: number;
  expanded: Set<string>;
  onToggleDir: (path: string) => void;
  selectedFolder: string | null;
  onSelectFolder: (path: string) => void;
  onOpenFile: (filePath: string) => void;
}

function TreeRow({
  node,
  depth,
  expanded,
  onToggleDir,
  selectedFolder,
  onSelectFolder,
  onOpenFile,
}: TreeRowProps) {
  const isDir = node.isDir;
  const isOpen = isDir && expanded.has(node.path);
  const selected = isDir && selectedFolder !== null && selectedFolder === normalizeFolderPath(node.path);

  return (
    <div className="tree-node">
      <div className={`tree-row${selected ? " is-selected" : ""}`} style={{ paddingLeft: 6 + depth * 12 }}>
        {isDir ? (
          <button
            type="button"
            className="tree-chevron"
            onClick={() => onToggleDir(node.path)}
            aria-label={isOpen ? `Collapse ${node.name}` : `Expand ${node.name}`}
            aria-expanded={isOpen}
          >
            {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
        ) : (
          <span className="tree-chevron tree-chevron--spacer" aria-hidden="true" />
        )}
        <button
          type="button"
          className={`tree-label${isDir ? " is-dir" : " is-file"}`}
          onClick={() => (isDir ? onSelectFolder(node.path) : onOpenFile(node.path))}
          title={node.path === "." ? "Project root" : node.path}
        >
          {isDir ? (
            isOpen ? (
              <FolderOpen size={14} className="tree-icon tree-icon--dir" />
            ) : (
              <Folder size={14} className="tree-icon tree-icon--dir" />
            )
          ) : (
            <FileCode size={13} className="tree-icon tree-icon--file" />
          )}
          <span className="tree-name">{node.name}</span>
          {node.nodeCount > 0 ? (
            <span className="tree-count" title={`${node.nodeCount} indexed symbols`}>
              {node.nodeCount}
            </span>
          ) : null}
        </button>
      </div>
      {isOpen && node.children.length > 0 ? (
        <div className="tree-children">
          {node.children.map((child) => (
            <TreeRow
              key={`${child.path}|${child.name}`}
              node={child}
              depth={depth + 1}
              expanded={expanded}
              onToggleDir={onToggleDir}
              selectedFolder={selectedFolder}
              onSelectFolder={onSelectFolder}
              onOpenFile={onOpenFile}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function Sidebar({
  root,
  stats,
  selection,
  loading,
  onSelectFolder,
  onOpenFile,
  onSelectNode,
  onCollapse,
}: SidebarProps) {
  const { width, dragging, handleProps } = useResizablePanel({
    storageKey: "wecode.sidebarWidth",
    defaultWidth: 260,
    min: 200,
    max: 520,
    edge: "right",
    label: "Resize sidebar",
  });

  const [tab, setTab] = useState<"files" | "symbols">("files");
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    const init = new Set<string>();
    if (root.children.length <= 6) {
      for (const c of root.children) if (c.isDir) init.add(c.path);
    }
    return init;
  });

  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<Set<NodeKind>>(new Set());
  const [focusTick, setFocusTick] = useState(0);
  const [results, setResults] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const debounced = useDebouncedValue(query.trim(), 180);
  const pending = query.trim() !== debounced;

  useEffect(() => {
    const q = debounced.trim();
    if (!q) {
      setResults([]);
      setSearchError(null);
      setSearching(false);
      setSearched(false);
      return;
    }
    let alive = true;
    setSearching(true);
    setSearchError(null);
    searchNodes(q, 60)
      .then((hits) => {
        if (!alive) return;
        setResults(Array.isArray(hits) ? hits : []);
        setSearched(true);
        setSearching(false);
      })
      .catch((e) => {
        if (!alive) return;
        setSearchError(errMsg(e));
        setResults([]);
        setSearched(true);
        setSearching(false);
      });
    return () => {
      alive = false;
    };
  }, [debounced]);

  useEffect(() => {
    if (tab === "symbols" && focusTick > 0) {
      searchInputRef.current?.focus();
    }
  }, [tab, focusTick]);

  const kindCounts = useMemo(
    () =>
      Object.entries(stats?.nodesByKind ?? {})
        .filter(([, count]) => count > 0)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
    [stats],
  );

  const filtered = useMemo(
    () => (kindFilter.size === 0 ? results : results.filter((h) => kindFilter.has(h.node.kind))),
    [results, kindFilter],
  );

  const selectedFolder = selection?.kind === "folder" ? normalizeFolderPath(selection.path) : null;

  const toggleDir = (path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const toggleKind = (kind: NodeKind) => {
    setKindFilter((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  };

  const rootSelected = selectedFolder === ".";
  const q = query.trim();
  const busy = searching || (pending && q.length > 0);

  return (
    <aside className="sidebar" aria-label="Explorer" style={{ width, flex: "0 0 auto" }}>
      <div className="sidebar-head">
        <div className="sidebar-tabs" role="tablist" aria-label="Sidebar sections">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "files"}
            className={`sidebar-tab${tab === "files" ? " is-active" : ""}`}
            onClick={() => setTab("files")}
          >
            Explorer
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "symbols"}
            className={`sidebar-tab${tab === "symbols" ? " is-active" : ""}`}
            onClick={() => setTab("symbols")}
          >
            Symbols
          </button>
        </div>
        <button
          type="button"
          className="icon-btn icon-btn--sm"
          onClick={onCollapse}
          title="Hide sidebar"
          aria-label="Hide sidebar"
        >
          <PanelLeftClose size={14} />
        </button>
      </div>

      {tab === "files" ? (
        <>
          <div className="sidebar-scroll">
            <div className={`tree-row tree-row--root${rootSelected ? " is-selected" : ""}`}>
              <span className="tree-chevron" aria-hidden="true">
                <ChevronDown size={13} />
              </span>
              <button
                type="button"
                className="tree-label is-dir"
                onClick={() => onSelectFolder(".")}
                title="Select project root folder (folder brief)"
              >
                <FolderOpen size={14} className="tree-icon tree-icon--dir" />
                <span className="tree-name">{root.name}</span>
                {root.nodeCount > 0 ? <span className="tree-count">{root.nodeCount}</span> : null}
              </button>
            </div>
            {root.children.length === 0 ? (
              loading ? (
                <div className="sidebar-state">
                  <LoaderCircle size={13} className="spin" /> Loading file tree…
                </div>
              ) : (
                <div className="sidebar-state">No indexed files yet.</div>
              )
            ) : (
              <div className="tree-children">
                {root.children.map((child) => (
                  <TreeRow
                    key={`${child.path}|${child.name}`}
                    node={child}
                    depth={0}
                    expanded={expanded}
                    onToggleDir={toggleDir}
                    selectedFolder={selectedFolder}
                    onSelectFolder={onSelectFolder}
                    onOpenFile={onOpenFile}
                  />
                ))}
              </div>
            )}
          </div>
          <div className="sidebar-summary">
            <div className="sidebar-summary-title">
              <span>Symbols by kind</span>
              {stats ? <span className="sidebar-summary-total">{formatNumber(stats.nodes)}</span> : null}
            </div>
            {kindCounts.length === 0 ? (
              <div className="sidebar-empty-note">No symbols indexed yet.</div>
            ) : (
              <div className="kind-chips kind-chips--compact">
                {kindCounts.map(([kind, count]) => (
                  <button
                    key={kind}
                    type="button"
                    className="kind-chip"
                    title={`Find ${kindLabel(kind)} symbols`}
                    onClick={() => {
                      setTab("symbols");
                      setKindFilter(new Set([kind as NodeKind]));
                      setFocusTick((t) => t + 1);
                    }}
                  >
                    <span className={`tone-dot tone-${kindTone(kind)}`} aria-hidden="true" />
                    {kindLabel(kind)}
                    <span className="kind-chip-count">{formatNumber(count)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="sidebar-search">
            <Search size={13} className="sidebar-search-icon" aria-hidden="true" />
            <input
              ref={searchInputRef}
              className="sidebar-search-input"
              placeholder="Filter symbols…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              spellCheck={false}
              autoComplete="off"
              aria-label="Search symbols"
            />
            {busy ? (
              <LoaderCircle size={12} className="spin sidebar-search-spin" />
            ) : query ? (
              <button
                type="button"
                className="sidebar-search-clear"
                onClick={() => {
                  setQuery("");
                  searchInputRef.current?.focus();
                }}
                aria-label="Clear search"
              >
                <X size={12} />
              </button>
            ) : null}
          </div>
          <div className="kind-chips">
            <button
              type="button"
              className={`kind-chip${kindFilter.size === 0 ? " is-active" : ""}`}
              onClick={() => setKindFilter(new Set())}
            >
              All
            </button>
            {kindCounts.map(([kind, count]) => (
              <button
                key={kind}
                type="button"
                className={`kind-chip${kindFilter.has(kind as NodeKind) ? " is-active" : ""}`}
                onClick={() => toggleKind(kind as NodeKind)}
                title={`Filter by ${kindLabel(kind)}`}
              >
                {kindLabel(kind)}
                <span className="kind-chip-count">{formatNumber(count)}</span>
              </button>
            ))}
          </div>
          <div className="sidebar-scroll">
            {searchError ? (
              <div className="inline-error sidebar-inline-error">
                <AlertCircle size={13} /> {searchError}
              </div>
            ) : !q ? (
              <div className="sidebar-hint">
                <p>Search symbols across the project. Use the kind chips to narrow the list.</p>
                <p className="sidebar-hint-dim">
                  Tip: press {typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent) ? "⌘K" : "Ctrl K"} for the full search palette, or open a symbol to read its brief.
                </p>
              </div>
            ) : searched && !searching && results.length === 0 ? (
              <div className="sidebar-state">No symbols match “{q}”.</div>
            ) : searched && !searching && filtered.length === 0 ? (
              <div className="sidebar-state">
                No symbols of the selected kind match “{q}”.{" "}
                <button type="button" className="link-btn" onClick={() => setKindFilter(new Set())}>
                  Clear filter
                </button>
              </div>
            ) : (
              <div className="sym-list">
                {filtered.slice(0, 60).map((hit) => (
                  <button
                    key={hit.node.id}
                    type="button"
                    className="sym-row"
                    onClick={() => onSelectNode(hit.node)}
                    title={`${hit.node.qualifiedName || hit.node.name} · ${hit.node.filePath}:${hit.node.startLine}`}
                  >
                    <KindGlyph kind={hit.node.kind} size="xs" />
                    <span className="sym-row-main">
                      <span className="sym-row-name">{hit.node.name}</span>
                      <span className="sym-row-sub">
                        <span className="sym-row-kind">{kindLabel(hit.node.kind)}</span>
                        <span className="sym-row-dot" aria-hidden="true">
                          ·
                        </span>
                        <PathText
                          path={hit.node.filePath}
                          line={hit.node.startLine}
                          maxDirChars={12}
                        />
                      </span>
                    </span>
                  </button>
                ))}
                {filtered.length > 60 ? (
                  <div className="sidebar-state">Showing first 60 of {filtered.length} matches.</div>
                ) : null}
              </div>
            )}
          </div>
        </>
      )}
      <PanelResizeHandle edge="right" dragging={dragging} {...handleProps} />
    </aside>
  );
}
