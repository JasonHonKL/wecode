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
import { tCount, useI18n } from "../i18n";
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
  const { t } = useI18n();
  if (!badge || badge.agentColors.length === 0) return null;
  const names = badge.agentNames.join(", ");
  const title = badge.hasConflict
    ? t("Path overlap across agents: {names}", { names })
    : t("Touched by: {names}", { names });
  return (
    <span className="tree-agent-badges" title={title}>
      {badge.hasConflict ? (
        <AlertTriangle size={11} className="tree-conflict-icon" aria-label={t("Conflict")} />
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
  const { t } = useI18n();
  const isDir = node.isDir;
  const isOpen = isDir && expanded.has(node.path);
  const segSelected = (segPath: string) =>
    isDir && selectedFolder !== null && selectedFolder === normalizeFolderPath(segPath);
  const rowSelected = isDir && node.segments.some((seg) => segSelected(seg.path));
  const chainLabel = node.segments.map((s) => s.name).join("/");
  const badge = isDir ? folderRollups.get(node.path) : exactFiles.get(node.path);
  const isWatchedFocus = Boolean(badge?.isFocused);

  return (
    <div className="tree-node">
      <div
        className={`tree-row${rowSelected ? " is-selected" : ""}${isWatchedFocus ? " is-watched-focus" : ""}${badge?.hasConflict ? " is-conflict" : ""}`}
        style={{ paddingLeft: 6 + depth * 12 }}
      >
        {depth > 0 ? (
          <span className="tree-guides" aria-hidden="true">
            {Array.from({ length: depth }).map((_, idx) => (
              <span key={idx} className="tree-guide-line" style={{ left: 15 + idx * 12 }} />
            ))}
          </span>
        ) : null}
        {isDir ? (
          <button
            type="button"
            className="tree-chevron"
            onClick={() => onToggleDir(node.path)}
            aria-label={isOpen ? t("Collapse {name}", { name: chainLabel }) : t("Expand {name}", { name: chainLabel })}
            aria-expanded={isOpen}
          >
            {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
        ) : (
          <span className="tree-chevron tree-chevron--spacer" aria-hidden="true" />
        )}
        {isDir ? (
          <div className="tree-label tree-label--dir tree-label--chain" title={node.path}>
            {isOpen ? (
              <FolderOpen size={14} className="tree-icon tree-icon--dir" aria-hidden="true" />
            ) : (
              <Folder size={14} className="tree-icon tree-icon--dir" aria-hidden="true" />
            )}
            <span className="tree-segments">
              {node.segments.map((seg, idx) => {
                const last = idx === node.segments.length - 1;
                const segSel = segSelected(seg.path);
                return (
                  <span
                    key={`${seg.path}|${idx}`}
                    className="tree-seg-wrap"
                    style={{
                      // Earlier segments give way first so the deepest folder stays readable.
                      flexShrink: last ? 0 : 1 / Math.pow(1000, idx),
                    }}
                  >
                    {idx > 0 ? (
                      <span className="tree-seg-sep" aria-hidden="true">
                        /
                      </span>
                    ) : null}
                    <button
                      type="button"
                      className={`tree-seg${last ? " is-last" : ""}${segSel ? " is-selected" : ""}`}
                      onClick={() => {
                        if (!isOpen) onToggleDir(node.path);
                        onSelectFolder(seg.path);
                      }}
                      title={t("Select folder {path} (folder brief)", { path: seg.path })}
                      aria-pressed={segSel}
                    >
                      {seg.name}
                    </button>
                  </span>
                );
              })}
            </span>
            <PathBadges badge={badge} />
            {node.nodeCount > 0 ? (
              <span
                className="tree-count"
                title={tCount(node.nodeCount, "{n} indexed symbol", "{n} indexed symbols")}
              >
                {node.nodeCount}
              </span>
            ) : null}
          </div>
        ) : (
          <button
            type="button"
            className="tree-label is-file"
            onClick={() => onOpenFile(node.path)}
            title={node.path}
          >
            <FileCode size={13} className="tree-icon tree-icon--file" />
            <span className="tree-name">{node.name}</span>
            <PathBadges badge={badge} />
            {node.nodeCount > 0 ? (
              <span
                className="tree-count"
                title={tCount(node.nodeCount, "{n} indexed symbol", "{n} indexed symbols")}
              >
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

/** Collects the expand keys (deepest paths) of every directory row in a compact tree. */
function collectDirKeys(nodes: CompactTreeNode[], skip?: Set<string>): Set<string> {
  const out = new Set<string>();
  const walk = (list: CompactTreeNode[]) => {
    for (const n of list) {
      if (!n.isDir) continue;
      if (!skip || !skip.has(n.path)) out.add(n.path);
      walk(n.children);
    }
  };
  walk(nodes);
  return out;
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
  const { t } = useI18n();
  const { width, dragging, handleProps } = useResizablePanel({
    storageKey: "wecode.sidebarWidth",
    defaultWidth: 260,
    min: 200,
    max: 520,
    edge: "right",
    label: t("Resize sidebar"),
  });

  const agentWs = useAgentWorkspace();
  const { exactFiles, folderRollups } = useMemo(
    () => computeWatchedPathIndex(agentWs),
    [agentWs],
  );

  const [tab, setTab] = useState<"files" | "symbols">("files");
  const [compactFolders, setCompactFolders] = useState(true);

  const compactedRoot = useMemo(
    () => compactTreeNodes(root.children, compactFolders),
    [root.children, compactFolders],
  );
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    const init = new Set<string>();
    if (root.children.length > 0 && root.children.length <= 6) {
      for (const c of compactTreeNodes(root.children, true)) if (c.isDir) init.add(c.path);
    }
    return init;
  });
  const expandedInitRef = useRef(root.children.length > 0);

  // When the tree arrives asynchronously after mount, apply the same calm default
  // (expand top-level folders when there are only a few of them) once.
  useEffect(() => {
    if (expandedInitRef.current) return;
    if (compactedRoot.length === 0) return;
    expandedInitRef.current = true;
    if (root.children.length <= 6) {
      setExpanded(new Set(compactedRoot.filter((c) => c.isDir).map((c) => c.path)));
    }
  }, [compactedRoot, root.children.length]);

  const [fileFilter, setFileFilter] = useState("");
  const [filterCollapsed, setFilterCollapsed] = useState<Set<string>>(new Set());
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const trimmedFilter = fileFilter.trim();
  const filtering = trimmedFilter.length > 0;
  const watchedActive = agentWs.filterTreeToWatched && exactFiles.size > 0;
  const nestedFiltering = filtering || watchedActive;

  const compactedChildren = useMemo(() => {
    if (!nestedFiltering) return compactedRoot;
    let list = root.children;
    if (watchedActive) {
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
    if (filtering) {
      list = filterTreeNodes(list, trimmedFilter);
    }
    return compactTreeNodes(list, compactFolders);
  }, [
    nestedFiltering,
    compactedRoot,
    root.children,
    watchedActive,
    exactFiles,
    filtering,
    trimmedFilter,
    compactFolders,
  ]);

  const filterExpanded = useMemo(
    () => (nestedFiltering ? collectDirKeys(compactedChildren, filterCollapsed) : null),
    [nestedFiltering, compactedChildren, filterCollapsed],
  );
  const visibleExpanded = filterExpanded ?? expanded;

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
    if (nestedFiltering) {
      setFilterCollapsed((prev) => {
        const next = new Set(prev);
        if (next.has(path)) next.delete(path);
        else next.add(path);
        return next;
      });
      return;
    }
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const expandAll = () => {
    setFilterCollapsed(new Set());
    setExpanded(collectAllDirPaths(compactedChildren));
  };

  const collapseAll = () => {
    setExpanded(new Set());
    if (nestedFiltering) {
      setFilterCollapsed(collectDirKeys(compactedChildren));
    }
  };

  const resetFilters = () => {
    setFileFilter("");
    setFilterCollapsed(new Set());
    if (agentWs.filterTreeToWatched) setFilterTreeToWatched(false);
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
    <aside className="sidebar" aria-label={t("Explorer")} style={{ width, flex: "0 0 auto" }}>
      <div className="sidebar-head">
        <div className="sidebar-tabs" role="tablist" aria-label={t("Sidebar sections")}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "files"}
            className={`sidebar-tab${tab === "files" ? " is-active" : ""}`}
            onClick={() => setTab("files")}
          >
            {t("Explorer")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "symbols"}
            className={`sidebar-tab${tab === "symbols" ? " is-active" : ""}`}
            onClick={() => setTab("symbols")}
          >
            {t("Symbols")}
          </button>
        </div>
        <button
          type="button"
          className="icon-btn icon-btn--sm"
          onClick={onCollapse}
          title={t("Hide sidebar")}
          aria-label={t("Hide sidebar")}
        >
          <PanelLeftClose size={14} />
        </button>
      </div>

      {tab === "files" ? (
        <>
          <div className="sidebar-filter">
            <Search size={13} className="sidebar-filter-icon" aria-hidden="true" />
            <input
              ref={filterInputRef}
              className="sidebar-filter-input"
              placeholder={t("Filter files…")}
              value={fileFilter}
              onChange={(e) => {
                setFileFilter(e.target.value);
                setFilterCollapsed(new Set());
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape" && fileFilter) {
                  e.preventDefault();
                  setFileFilter("");
                  setFilterCollapsed(new Set());
                }
              }}
              spellCheck={false}
              autoComplete="off"
              aria-label={t("Filter files")}
            />
            {fileFilter ? (
              <button
                type="button"
                className="sidebar-filter-clear"
                onClick={() => {
                  setFileFilter("");
                  setFilterCollapsed(new Set());
                  filterInputRef.current?.focus();
                }}
                aria-label={t("Clear file filter")}
                title={t("Clear filter")}
              >
                <X size={12} />
              </button>
            ) : null}
          </div>
          <div className="sidebar-tree-tools" role="toolbar" aria-label={t("Tree display controls")}>
            <button
              type="button"
              className={`icon-btn icon-btn--xs${agentWs.filterTreeToWatched ? " is-toggled" : ""}`}
              onClick={() => setFilterTreeToWatched(!agentWs.filterTreeToWatched)}
              title={
                agentWs.filterTreeToWatched
                  ? t("Show all paths")
                  : t("Show only watched agent/PR paths")
              }
              aria-label={
                agentWs.filterTreeToWatched
                  ? t("Show all paths")
                  : t("Show only watched agent/PR paths")
              }
              aria-pressed={agentWs.filterTreeToWatched}
            >
              <Eye size={12} />
            </button>
            <button
              type="button"
              className={`icon-btn icon-btn--xs${compactFolders ? " is-toggled" : ""}`}
              onClick={() => {
                setCompactFolders((c) => !c);
                setFilterCollapsed(new Set());
              }}
              title={t("Compact single-child folders")}
              aria-label={t("Compact single-child folders")}
              aria-pressed={compactFolders}
            >
              <FolderTree size={12} />
            </button>
            <span className="sidebar-tree-tools-spacer" />
            <button
              type="button"
              className="icon-btn icon-btn--xs"
              onClick={expandAll}
              title={t("Expand all folders")}
              aria-label={t("Expand all folders")}
            >
              <ChevronsUpDown size={12} />
            </button>
            <button
              type="button"
              className="icon-btn icon-btn--xs"
              onClick={collapseAll}
              title={t("Collapse all folders")}
              aria-label={t("Collapse all folders")}
            >
              <ChevronsDownUp size={12} />
            </button>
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
                title={t("Select project root folder (folder brief)")}
              >
                <FolderOpen size={14} className="tree-icon tree-icon--dir" />
                <span className="tree-name">{root.name}</span>
                {root.nodeCount > 0 ? <span className="tree-count">{root.nodeCount}</span> : null}
              </button>
            </div>
            {compactedChildren.length === 0 ? (
              loading && root.children.length === 0 ? (
                <div className="sidebar-state">
                  <LoaderCircle size={13} className="spin" /> {t("Loading file tree…")}
                </div>
              ) : watchedActive ? (
                <div className="sidebar-state">
                  <span>{t("No paths match current filter.")}</span>{" "}
                  <button type="button" className="link-btn" onClick={resetFilters}>
                    {t("Reset")}
                  </button>
                </div>
              ) : filtering ? (
                <div className="sidebar-state">
                  {t("No files match “{query}”.", { query: trimmedFilter })}
                </div>
              ) : (
                <div className="sidebar-state">{t("No indexed files yet.")}</div>
              )
            ) : (
              <div className="tree-children">
                {compactedChildren.map((child) => (
                  <TreeRow
                    key={`${child.path}|${child.name}`}
                    node={child}
                    depth={0}
                    expanded={visibleExpanded}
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
              <span>{t("Symbols by kind")}</span>
              {stats ? <span className="sidebar-summary-total">{formatNumber(stats.nodes)}</span> : null}
            </div>
            {kindCounts.length === 0 ? (
              <div className="sidebar-empty-note">{t("No symbols indexed yet.")}</div>
            ) : (
              <div className="kind-chips kind-chips--compact">
                {kindCounts.map(([kind, count]) => (
                  <button
                    key={kind}
                    type="button"
                    className="kind-chip"
                    title={t("Find {kind} symbols", { kind: kindLabel(kind) })}
                    onClick={() => {
                      setTab("symbols");
                      setKindFilter(new Set([kind as NodeKind]));
                      setFocusTick((t) => t + 1);
                    }}
                  >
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
              placeholder={t("Filter symbols…")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              spellCheck={false}
              autoComplete="off"
              aria-label={t("Search symbols")}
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
                aria-label={t("Clear search")}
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
              {t("All")}
            </button>
            {kindCounts.map(([kind, count]) => (
              <button
                key={kind}
                type="button"
                className={`kind-chip${kindFilter.has(kind as NodeKind) ? " is-active" : ""}`}
                onClick={() => toggleKind(kind as NodeKind)}
                title={t("Filter by {kind}", { kind: kindLabel(kind) })}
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
                <p>{t("Search symbols across the project. Use the kind filters to narrow the list.")}</p>
                <p className="sidebar-hint-dim">
                  {t("Tip: press {shortcut} for the full search palette, or open a symbol to read its brief.", {
                    shortcut:
                      typeof navigator !== "undefined" &&
                      /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)
                        ? "⌘K"
                        : "Ctrl K",
                  })}
                </p>
              </div>
            ) : searched && !searching && results.length === 0 ? (
              <div className="sidebar-state">{t("No symbols match “{query}”.", { query: q })}</div>
            ) : searched && !searching && filtered.length === 0 ? (
              <div className="sidebar-state">
                {t("No symbols of the selected kind match “{query}”.", { query: q })}{" "}
                <button type="button" className="link-btn" onClick={() => setKindFilter(new Set())}>
                  {t("Clear filter")}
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
                  <div className="sidebar-state">
                    {t("Showing first 60 of {total} matches.", { total: filtered.length })}
                  </div>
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
