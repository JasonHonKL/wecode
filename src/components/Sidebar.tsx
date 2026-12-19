import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Eye,
  FileCode,
  Folder,
  FolderOpen,
  FolderTree,
  LoaderCircle,
  PanelLeftClose,
  Search,
  X,
} from "lucide-react";
import { searchNodes } from "../lib/ipc";
import { errMsg, formatNumber, kindLabel } from "../lib/format";
import { kindTone } from "../lib/kindMeta";
import {
  collectAllDirPaths,
  compactTreeNodes,
  filterTreeNodes,
  normalizeFolderPath,
  type CompactTreeNode,
} from "../lib/tree";
import {
  computeWatchedPathIndex,
  setFilterTreeToWatched,
  useAgentWorkspace,
  type PathBadgeInfo,
} from "../lib/agentWorkspace";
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
  node: CompactTreeNode;
  depth: number;
  expanded: Set<string>;
  onToggleDir: (path: string) => void;
  selectedFolder: string | null;
  onSelectFolder: (path: string) => void;
  onOpenFile: (filePath: string) => void;
  exactFiles: Map<string, PathBadgeInfo>;
  folderRollups: Map<string, PathBadgeInfo>;
}

function PathBadges({ badge }: { badge: PathBadgeInfo | undefined }) {
  if (!badge || badge.agentColors.length === 0) return null;
  const title = badge.hasConflict
    ? `Path overlap across agents: ${badge.agentNames.join(", ")}`
    : `Touched by: ${badge.agentNames.join(", ")}`;
  return (
    <span className="tree-agent-badges" title={title}>
      {badge.hasConflict ? (
        <AlertTriangle size={11} className="tree-conflict-icon" aria-label="Conflict" />
      ) : null}
      {badge.agentColors.slice(0, 3).map((color, idx) => (
        <span
          key={`${color}-${idx}`}
          className={`tree-agent-dot${badge.isFocused ? " is-focused" : ""}`}
          style={{ background: color }}
        />
      ))}
    </span>
  );
}

function TreeRow({
  node,
  depth,
  expanded,
  onToggleDir,
  selectedFolder,
  onSelectFolder,
  onOpenFile,
  exactFiles,
  folderRollups,
}: TreeRowProps) {
  const isDir = node.isDir;
  const isOpen = isDir && expanded.has(node.path);
  const selected =
    isDir &&
    selectedFolder !== null &&
    node.segments.some((seg) => normalizeFolderPath(seg.path) === selectedFolder);

  const badge = isDir ? folderRollups.get(node.path) : exactFiles.get(node.path);
  const isWatchedFocus = Boolean(badge?.isFocused);

  return (
    <div className="tree-node">
      <div
        className={`tree-row${selected ? " is-selected" : ""}${isWatchedFocus ? " is-watched-focus" : ""}${badge?.hasConflict ? " is-conflict" : ""}`}
        style={{ paddingLeft: 6 + depth * 12 }}
      >
        {depth > 0 ? (
          <span className="tree-guides" aria-hidden="true">
            {Array.from({ length: depth }).map((_, idx) => (
              <span
                key={idx}
                className="tree-guide-line"
                style={{ left: 15 + idx * 12 }}
              />
            ))}
          </span>
        ) : null}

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

        {isDir && node.segments.length > 1 ? (
          <div className="tree-label is-dir tree-label--compact" title={node.path}>
            {isOpen ? (
              <FolderOpen size={14} className="tree-icon tree-icon--dir" />
            ) : (
              <Folder size={14} className="tree-icon tree-icon--dir" />
            )}
            <span className="tree-compact-segments">
              {node.segments.map((seg, i) => {
                const segSelected =
                  selectedFolder !== null && normalizeFolderPath(seg.path) === selectedFolder;
                return (
                  <span key={seg.path} className="tree-seg-wrap">
                    {i > 0 ? <span className="tree-seg-slash">/</span> : null}
                    <button
                      type="button"
                      className={`tree-seg-btn${segSelected ? " is-seg-selected" : ""}`}
                      onClick={() => {
                        if (!isOpen) onToggleDir(node.path);
                        onSelectFolder(seg.path);
                      }}
                      title={`Inspect folder ${seg.path}`}
                    >
                      {seg.name}
                    </button>
                  </span>
                );
              })}
            </span>
            <PathBadges badge={badge} />
            {node.nodeCount > 0 ? (
              <span className="tree-count" title={`${node.nodeCount} indexed symbols`}>
                {node.nodeCount}
              </span>
            ) : null}
          </div>
        ) : (
          <button
            type="button"
            className={`tree-label${isDir ? " is-dir" : " is-file"}`}
            onClick={() => {
              if (isDir) {
                if (!isOpen) onToggleDir(node.path);
                onSelectFolder(node.path);
              } else {
                onOpenFile(node.path);
              }
            }}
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
            <PathBadges badge={badge} />
            {node.nodeCount > 0 ? (
              <span className="tree-count" title={`${node.nodeCount} indexed symbols`}>
                {node.nodeCount}
              </span>
            ) : null}
          </button>
        )}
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
              exactFiles={exactFiles}
              folderRollups={folderRollups}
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
    storageKey: "wecode.sidebarWidth.v2",
    defaultWidth: 232,
    min: 196,
    max: 480,
    edge: "right",
    label: "Resize sidebar",
  });

  const agentWs = useAgentWorkspace();
  const { exactFiles, folderRollups } = useMemo(
    () => computeWatchedPathIndex(agentWs),
    [agentWs],
  );

  const [tab, setTab] = useState<"files" | "symbols">("files");
  const [compactFolders, setCompactFolders] = useState(true);
  const [fileFilter, setFileFilter] = useState("");

  const visibleRawChildren = useMemo(() => {
    let list = root.children;
    if (agentWs.filterTreeToWatched && exactFiles.size > 0) {
      const keepWatched = (nodes: FileTreeNode[]): FileTreeNode[] => {
        const out: FileTreeNode[] = [];
        for (const n of nodes) {
          if (!n.isDir) {
            if (exactFiles.get(n.path)?.isFocused) out.push(n);
          } else {
            const kids = keepWatched(n.children);
            if (kids.length > 0) out.push({ ...n, children: kids });
          }
        }
        return out;
      };
      list = keepWatched(list);
    }
    if (fileFilter.trim()) {
      list = filterTreeNodes(list, fileFilter);
    }
    return list;
  }, [root.children, agentWs.filterTreeToWatched, exactFiles, fileFilter]);

  const compactedChildren = useMemo(
    () => compactTreeNodes(visibleRawChildren, compactFolders),
    [visibleRawChildren, compactFolders],
  );

  const [expanded, setExpanded] = useState<Set<string>>(() => {
    const init = new Set<string>();
    const initialCompacted = compactTreeNodes(root.children, true);
    for (const c of initialCompacted) {
      if (c.isDir) init.add(c.path);
    }
    return init;
  });

  // Auto-expand matching branches when filtering files or watching active paths
  const effectiveExpanded = useMemo(() => {
    if (fileFilter.trim() || agentWs.filterTreeToWatched) {
      return collectAllDirPaths(compactedChildren);
    }
    return expanded;
  }, [fileFilter, agentWs.filterTreeToWatched, compactedChildren, expanded]);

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

  const expandAll = () => {
    setExpanded(collectAllDirPaths(compactedChildren));
  };

  const collapseAll = () => {
    setExpanded(new Set());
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
          <div className="tree-toolbar">
            <div className="tree-filter-wrap">
              <Search size={12} className="tree-filter-icon" aria-hidden="true" />
              <input
                className="tree-filter-input"
                placeholder="Filter nested paths…"
                value={fileFilter}
                onChange={(e) => setFileFilter(e.target.value)}
                spellCheck={false}
                autoComplete="off"
                aria-label="Filter files by path"
              />
              {fileFilter ? (
                <button
                  type="button"
                  className="tree-filter-clear"
                  onClick={() => setFileFilter("")}
                  aria-label="Clear path filter"
                >
                  <X size={11} />
                </button>
              ) : null}
            </div>
            <div className="tree-toolbar-actions">
              <button
                type="button"
                className={`icon-btn icon-btn--xs${agentWs.filterTreeToWatched ? " is-toggled" : ""}`}
                onClick={() => setFilterTreeToWatched(!agentWs.filterTreeToWatched)}
                title={
                  agentWs.filterTreeToWatched
                    ? "Showing only active agent / PR watched paths (click to show all)"
                    : "Filter tree to active agent / PR watched paths"
                }
                aria-pressed={agentWs.filterTreeToWatched}
              >
                <Eye size={12} />
              </button>
              <button
                type="button"
                className={`icon-btn icon-btn--xs${compactFolders ? " is-toggled" : ""}`}
                onClick={() => setCompactFolders((c) => !c)}
                title={
                  compactFolders
                    ? "Compact nested single-child folders ON (e.g. pr/review/checklist)"
                    : "Compact nested folders OFF"
                }
                aria-pressed={compactFolders}
              >
                <FolderTree size={12} />
              </button>
              <button
                type="button"
                className="icon-btn icon-btn--xs"
                onClick={expandAll}
                title="Expand all nested folders"
                aria-label="Expand all folders"
              >
                <ChevronsUpDown size={12} />
              </button>
              <button
                type="button"
                className="icon-btn icon-btn--xs"
                onClick={collapseAll}
                title="Collapse all folders"
                aria-label="Collapse all folders"
              >
                <ChevronsDownUp size={12} />
              </button>
            </div>
          </div>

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
            ) : compactedChildren.length === 0 ? (
              <div className="sidebar-state">
                <span>No paths match current filter.</span>
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => {
                    setFileFilter("");
                    setFilterTreeToWatched(false);
                  }}
                >
                  Reset
                </button>
              </div>
            ) : (
              <div className="tree-children">
                {compactedChildren.map((child) => (
                  <TreeRow
                    key={`${child.path}|${child.name}`}
                    node={child}
                    depth={0}
                    expanded={effectiveExpanded}
                    onToggleDir={toggleDir}
                    selectedFolder={selectedFolder}
                    onSelectFolder={onSelectFolder}
                    onOpenFile={onOpenFile}
                    exactFiles={exactFiles}
                    folderRollups={folderRollups}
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
                  Tip: press{" "}
                  {typeof navigator !== "undefined" &&
                  /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)
                    ? "⌘K"
                    : "Ctrl K"}{" "}
                  for the full search palette, or open a symbol to read its brief.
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
