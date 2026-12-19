import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  Code2,
  Map as MapIcon,
  RefreshCw,
  Route,
  Search,
  Sparkles,
  Waypoints,
} from "lucide-react";
import {
  basename,
  errMsg,
  formatBytes,
  formatNumber,
  formatRelativeTime,
  formatTimestamp,
  kindLabel,
  shortenPath,
} from "../../lib/format";
import { dependentsLabel, entryFileMeta } from "../../lib/entries";
import { getEntryPoints } from "../../lib/ipc";
import { EDGE_COLORS, edgeLabel, kindTone } from "../../lib/kindMeta";
import type {
  EntryPointFile,
  EntryPointsPayload,
  GraphStats,
  MapPayload,
  ProjectInfo,
} from "../../types/wire";
import type { ViewId } from "../../types/ui";
import { KindGlyph } from "../KindGlyph";

interface OverviewViewProps {
  project: ProjectInfo;
  stats: GraphStats | null;
  map: MapPayload | null;
  mapLoading: boolean;
  mapError: string | null;
  onReloadMap: () => void;
  onOpenPalette: () => void;
  onOpenView: (view: ViewId) => void;
  onOpenNode: (id: string) => void;
  onSelectFolder: (path: string) => void;
  onReindex: () => void;
  indexing: boolean;
  isMac: boolean;
  anyAgent: boolean;
  refreshTick: number;
  onShowAgentPlanGraph?: () => void;
}

type OverviewEntryFile = EntryPointFile & { isTest: boolean };

export function OverviewView({
  project,
  stats,
  map,
  mapLoading,
  mapError,
  onReloadMap,
  onOpenPalette,
  onOpenView,
  onOpenNode,
  onSelectFolder,
  onReindex,
  indexing,
  isMac,
  anyAgent,
  refreshTick,
  onShowAgentPlanGraph,
}: OverviewViewProps) {
  const [entryData, setEntryData] = useState<EntryPointsPayload | null>(null);
  const [entryLoading, setEntryLoading] = useState(true);
  const [entryError, setEntryError] = useState<string | null>(null);
  const [entryNonce, setEntryNonce] = useState(0);
  const entrySeqRef = useRef(0);

  useEffect(() => {
    const seq = ++entrySeqRef.current;
    setEntryLoading(true);
    setEntryError(null);
    getEntryPoints(4)
      .then((payload) => {
        if (entrySeqRef.current !== seq) return;
        setEntryData(payload ?? { topLevel: [], tests: [], hubs: [] });
        setEntryLoading(false);
      })
      .catch((e) => {
        if (entrySeqRef.current !== seq) return;
        setEntryError(errMsg(e));
        setEntryLoading(false);
      });
  }, [refreshTick, entryNonce]);

  const reloadEntries = useCallback(() => setEntryNonce((n) => n + 1), []);

  const overviewEntryFiles = useMemo<OverviewEntryFile[]>(() => {
    if (!entryData) return [];
    const seen = new Set<string>();
    const rows: OverviewEntryFile[] = [];
    for (const row of entryData.topLevel) {
      if (seen.has(row.node.id)) continue;
      seen.add(row.node.id);
      rows.push({ ...row, isTest: false });
    }
    for (const row of entryData.tests) {
      if (seen.has(row.node.id)) continue;
      seen.add(row.node.id);
      rows.push({ ...row, isTest: true });
    }
    return rows.slice(0, 3);
  }, [entryData]);
  const overviewHubs = useMemo(() => (entryData?.hubs ?? []).slice(0, 3), [entryData]);
  const entriesAllEmpty =
    !entryData ||
    (entryData.topLevel.length === 0 && entryData.tests.length === 0 && entryData.hubs.length === 0);
  const topModules = useMemo(() => {
    const mods = map?.modules ?? [];
    return [...mods]
      .sort(
        (a, b) =>
          b.dependents - a.dependents ||
          b.symbolCount - a.symbolCount ||
          a.path.localeCompare(b.path),
      )
      .slice(0, 8);
  }, [map]);

  const kindRows = useMemo(() => {
    const entries = Object.entries(stats?.nodesByKind ?? {}).filter(([, n]) => n > 0);
    entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const max = entries.reduce((m, [, n]) => Math.max(m, n), 1);
    return entries.map(([kind, count]) => ({ kind, count, pct: Math.max(3, (count / max) * 100) }));
  }, [stats]);

  const edgeRows = useMemo(() => {
    const entries = Object.entries(stats?.edgesByKind ?? {}).filter(([, n]) => n > 0);
    entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const max = entries.reduce((m, [, n]) => Math.max(m, n), 1);
    return entries.slice(0, 8).map(([kind, count]) => ({
      kind,
      count,
      pct: Math.max(3, (count / max) * 100),
    }));
  }, [stats]);

  const shortcut = isMac ? "⌘K" : "Ctrl K";

  return (
    <div className="overview">
      <div className="ov-inner">
        <div className="ov-hero">
          <div className="eyebrow">
            Project overview
            {stats?.lastIndexedAt ? (
              <>
                {" "}
                · indexed <span title={formatTimestamp(stats.lastIndexedAt)}>{formatRelativeTime(stats.lastIndexedAt)}</span>
              </>
            ) : null}
          </div>
          <h1 className="ov-title">{project.name}</h1>
          <div className="ov-path" title={project.root}>
            {project.root}
          </div>
          <p className="ov-lead">
            Read the codebase as a graph. Search for a symbol to open its neighborhood, or pick a
            module to get an architecture brief from your local coding agent.
          </p>
          <div className="ov-actions">
            {onShowAgentPlanGraph ? (
              <button type="button" className="btn btn-primary" onClick={onShowAgentPlanGraph}>
                <Sparkles size={14} /> View Agent Node Plan Graph
              </button>
            ) : null}
            <button
              type="button"
              className={onShowAgentPlanGraph ? "btn btn-ghost" : "btn btn-primary"}
              onClick={onOpenPalette}
            >
              <Search size={14} /> Search symbols <kbd className="btn-kbd">{shortcut}</kbd>
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => onOpenView("map")}>
              <MapIcon size={14} /> Browse module map
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => onOpenView("flow")}>
              <Route size={14} /> Trace a flow
            </button>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={onReindex}
              disabled={indexing}
              title="Rebuild the code graph from source"
            >
              <RefreshCw size={13} className={indexing ? "spin" : ""} />
              {indexing ? "Indexing…" : "Reindex"}
            </button>
          </div>
          {!anyAgent ? (
            <div className="ov-agent-note">
              No coding-agent CLI found — install Claude Code, Codex, or opencode to enable Explain
              and Ask. Browsing the graph works without one.
            </div>
          ) : null}
        </div>

        <div className="ov-stats">
          <div className="ov-stat">
            <span className="ov-stat-label">Files</span>
            <span className="ov-stat-num">{formatNumber(stats?.files)}</span>
            <span className="ov-stat-sub">indexed source files</span>
          </div>
          <div className="ov-stat">
            <span className="ov-stat-label">Symbols</span>
            <span className="ov-stat-num">{formatNumber(stats?.nodes)}</span>
            <span className="ov-stat-sub">functions, types, vars…</span>
          </div>
          <div className="ov-stat">
            <span className="ov-stat-label">Edges</span>
            <span className="ov-stat-num">{formatNumber(stats?.edges)}</span>
            <span className="ov-stat-sub">calls, imports, references</span>
          </div>
          <div className="ov-stat">
            <span className="ov-stat-label">Last indexed</span>
            <span className="ov-stat-num ov-stat-num--sm" title={formatTimestamp(stats?.lastIndexedAt)}>
              {formatRelativeTime(stats?.lastIndexedAt)}
            </span>
            <span className="ov-stat-sub">graph db {formatBytes(stats?.dbSizeBytes)}</span>
          </div>
        </div>

        <div className="ov-grid">
          <section className="ov-card ov-card--modules">
            <div className="ov-card-head">
              <div>
                <div className="section-label">Most connected modules</div>
                <div className="ov-card-sub">Ranked by dependents · click to open on the map</div>
              </div>
              <button type="button" className="btn btn-quiet btn-sm" onClick={() => onOpenView("map")}>
                <MapIcon size={13} /> Full map
              </button>
            </div>

            {mapError && !map ? (
              <div className="inline-error ov-inline">
                <AlertTriangle size={13} /> {mapError}
                <button type="button" className="link-btn" onClick={onReloadMap}>
                  Retry
                </button>
              </div>
            ) : mapLoading && !map ? (
              <div className="ov-skel-list">
                {[0, 1, 2, 3, 4].map((i) => (
                  <div key={i} className="ov-module-skel">
                    <span className="skel skel-line" style={{ width: `${40 + ((i * 13) % 30)}%` }} />
                    <span className="skel skel-line" style={{ width: 70 }} />
                  </div>
                ))}
              </div>
            ) : topModules.length === 0 ? (
              <div className="ov-empty">No modules yet. Reindex the project to build the module map.</div>
            ) : (
              <div className="ov-modules">
                {topModules.map((m, i) => (
                  <button
                    key={m.id}
                    type="button"
                    className="ov-module"
                    onClick={() => onSelectFolder(m.path)}
                    title={`Open ${m.path} on the module map`}
                  >
                    <span className="ov-module-rank">{String(i + 1).padStart(2, "0")}</span>
                    <span className="ov-module-main">
                      <span className="ov-module-label">{m.label || m.path}</span>
                      <span className="ov-module-meta">
                        {m.fileCount} files · {m.symbolCount} symbols
                      </span>
                    </span>
                    <span className="ov-module-deps" title={`${m.dependents} modules depend on this one`}>
                      {m.dependents} dependent{m.dependents === 1 ? "" : "s"}
                    </span>
                    <ArrowUpRight size={14} className="ov-module-go" />
                  </button>
                ))}
              </div>
            )}
          </section>

          <div className="ov-side">
            <section className="ov-card">
              <div className="ov-card-head">
                <div>
                  <div className="section-label">Entry points</div>
                  <div className="ov-card-sub">Where execution starts · top files and hubs</div>
                </div>
                <button
                  type="button"
                  className="btn btn-quiet btn-sm ov-entry-all"
                  onClick={() => onOpenView("entries")}
                >
                  View all <ArrowRight size={12} />
                </button>
              </div>
              {entryError && !entryData ? (
                <div className="inline-error ov-inline">
                  <AlertTriangle size={13} /> {entryError}
                  <button type="button" className="link-btn" onClick={reloadEntries}>
                    Retry
                  </button>
                </div>
              ) : entryLoading && !entryData ? (
                <div className="ov-skel-list">
                  {[0, 1, 2, 3].map((i) => (
                    <div key={i} className="ov-module-skel">
                      <span className="skel skel-line" style={{ width: `${42 + ((i * 13) % 30)}%` }} />
                      <span className="skel skel-line" style={{ width: 52 }} />
                    </div>
                  ))}
                </div>
              ) : entriesAllEmpty ? (
                <div className="ov-empty">
                  No entry points detected yet. Reindex the project to refresh.
                </div>
              ) : (
                <div className="ov-entry-groups">
                  {overviewEntryFiles.length > 0 ? (
                    <div className="ov-entry-group">
                      <div className="ov-entry-group-label">Start here</div>
                      {overviewEntryFiles.map((row) => {
                        const filePath = row.node.filePath || row.node.name;
                        return (
                          <button
                            key={row.node.id}
                            type="button"
                            className="ov-entry-row"
                            onClick={() => onOpenNode(row.node.id)}
                            title={`Open ${filePath} in Symbol view`}
                          >
                            <KindGlyph kind="file" size="xs" />
                            <span className="ov-entry-main">
                              <span className="ov-entry-name">{basename(filePath)}</span>
                              <span className="ov-entry-sub">
                                {entryFileMeta(row.callCount, row.reaches)}
                              </span>
                            </span>
                            {row.isTest ? (
                              <span className="entry-root-pill entry-root-pill--test">test</span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                  {overviewHubs.length > 0 ? (
                    <div className="ov-entry-group">
                      <div className="ov-entry-group-label">Most depended on</div>
                      {overviewHubs.map((hub) => (
                        <button
                          key={hub.node.id}
                          type="button"
                          className="ov-entry-row"
                          onClick={() => onOpenNode(hub.node.id)}
                          title={`Open ${hub.node.qualifiedName || hub.node.name} in Symbol view`}
                        >
                          <KindGlyph kind={hub.node.kind} size="xs" />
                          <span className="ov-entry-main">
                            <span className="ov-entry-name">
                              {hub.node.qualifiedName || hub.node.name}
                            </span>
                            <span className="ov-entry-sub">
                              {shortenPath(hub.node.filePath, 34)}:{hub.node.startLine}
                            </span>
                          </span>
                          <span className="ov-entry-badge">{dependentsLabel(hub.dependents)}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              )}
            </section>

            <section className="ov-card">
              <div className="ov-card-head">
                <div className="section-label">Symbols by kind</div>
                <span className="ov-card-count">{formatNumber(stats?.nodes)}</span>
              </div>
              {kindRows.length === 0 ? (
                <div className="ov-empty">No symbols indexed.</div>
              ) : (
                <div className="ov-bars">
                  {kindRows.map((row) => (
                    <div key={row.kind} className="ov-bar-row">
                      <span className={`tone-dot tone-${kindTone(row.kind)}`} aria-hidden="true" />
                      <span className="ov-bar-label">{kindLabel(row.kind)}</span>
                      <span className="ov-bar-track">
                        <span className={`ov-bar-fill tone-bg-${kindTone(row.kind)}`} style={{ width: `${row.pct}%` }} />
                      </span>
                      <span className="ov-bar-count">{formatNumber(row.count)}</span>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="ov-card">
              <div className="ov-card-head">
                <div className="section-label">Edges by kind</div>
                <span className="ov-card-count">{formatNumber(stats?.edges)}</span>
              </div>
              {edgeRows.length === 0 ? (
                <div className="ov-empty">No edges indexed.</div>
              ) : (
                <div className="ov-bars ov-bars--tight">
                  {edgeRows.map((row) => (
                    <div key={row.kind} className="ov-bar-row">
                      <span
                        className="tone-dot"
                        style={{ background: EDGE_COLORS[row.kind] ?? "#8f8c80" }}
                        aria-hidden="true"
                      />
                      <span className="ov-bar-label">{edgeLabel(row.kind)}</span>
                      <span className="ov-bar-track">
                        <span
                          className="ov-bar-fill"
                          style={{ width: `${row.pct}%`, background: EDGE_COLORS[row.kind] ?? "#8f8c80" }}
                        />
                      </span>
                      <span className="ov-bar-count">{formatNumber(row.count)}</span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        </div>

        <div className="ov-tips">
          <div className="ov-tip">
            <Waypoints size={14} />
            <span>
              <strong>Graph</strong> — click any node to refocus; toggle 2-hop to see callers of callers.
            </span>
          </div>
          <div className="ov-tip">
            <Code2 size={14} />
            <span>
              <strong>Symbol</strong> — source with highlighted span, callers and callees on either
              side.
            </span>
          </div>
          <div className="ov-tip">
            <Search size={14} />
            <span>
              <strong>{shortcut}</strong> — jump to any symbol from anywhere; press it again to search
              again.
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
