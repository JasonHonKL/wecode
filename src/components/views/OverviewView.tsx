import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  Check,
  Code2,
  LoaderCircle,
  Map as MapIcon,
  RefreshCw,
  Route,
  Search,
  Sparkles,
  Square,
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
import { getBriefCoverage, getEntryPoints } from "../../lib/ipc";
import { rootKindLabel } from "../../lib/entries";
import { tCount, useI18n } from "../../i18n";
import { useBatchExplain } from "../../lib/batchExplain";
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
  const { t } = useI18n();
  const [entryData, setEntryData] = useState<EntryPointsPayload | null>(null);
  const [entryLoading, setEntryLoading] = useState(true);
  const [entryError, setEntryError] = useState<string | null>(null);
  const [entryNonce, setEntryNonce] = useState(0);
  const entrySeqRef = useRef(0);

  const batch = useBatchExplain();
  const [coverage, setCoverage] = useState<{ total: number; explained: number } | null>(null);
  const [coverageUnavailable, setCoverageUnavailable] = useState(false);
  const coverageSeqRef = useRef(0);

  // Refresh coverage on mount, after reindex, and as the batch makes progress.
  useEffect(() => {
    const seq = ++coverageSeqRef.current;
    getBriefCoverage(1)
      .then((cov) => {
        if (coverageSeqRef.current !== seq) return;
        setCoverage({
          total: Number.isFinite(cov?.total) ? cov.total : 0,
          explained: Number.isFinite(cov?.explained) ? cov.explained : 0,
        });
        setCoverageUnavailable(false);
      })
      .catch(() => {
        if (coverageSeqRef.current !== seq) return;
        setCoverageUnavailable(true);
      });
  }, [refreshTick, batch.explained, batch.total, batch.phase]);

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

  const batchRunning = batch.phase === "running";
  const usingBatchCounts = batch.phase !== "idle" && batch.total > 0;
  const explainTotal = usingBatchCounts ? batch.total : (coverage?.total ?? 0);
  const explainExplained = usingBatchCounts ? batch.explained : (coverage?.explained ?? 0);
  const explainRemaining = Math.max(0, explainTotal - explainExplained);
  const explainPct =
    explainTotal > 0 ? Math.min(100, Math.round((explainExplained / explainTotal) * 100)) : 0;
  const allExplained = explainTotal > 0 && explainExplained >= explainTotal;
  const showExplainCard = !coverageUnavailable && coverage !== null;

  return (
    <div className="overview">
      <div className="ov-inner">
        <div className="ov-hero">
          <div className="eyebrow">
            {t("Project overview")}
            {stats?.lastIndexedAt ? (
              <>
                {" · "}
                {t("indexed")}{" "}
                <span title={formatTimestamp(stats.lastIndexedAt)}>
                  {formatRelativeTime(stats.lastIndexedAt)}
                </span>
              </>
            ) : null}
          </div>
          <h1 className="ov-title">{project.name}</h1>
          <div className="ov-path" title={project.root}>
            {project.root}
          </div>
          <p className="ov-lead">
            {t("Search for a symbol to open its neighborhood, or pick a module to see how the codebase fits together.")}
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
              <Search size={14} /> {t("Search symbols")} <kbd className="btn-kbd">{shortcut}</kbd>
            </button>
            <button type="button" className="btn btn-quiet" onClick={() => onOpenView("map")}>
              <MapIcon size={14} /> {t("Browse module map")}
            </button>
            <button type="button" className="btn btn-quiet" onClick={() => onOpenView("flow")}>
              <Route size={14} /> {t("Trace a flow")}
            </button>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={onReindex}
              disabled={indexing}
              title={t("Rebuild the code graph from source")}
            >
              <RefreshCw size={13} className={indexing ? "spin" : ""} />
              {indexing ? t("Indexing…") : t("Reindex")}
            </button>
          </div>
          {!anyAgent ? (
            <div className="ov-agent-note">
              {t("No coding-agent CLI found — install Claude Code, Codex, or opencode to enable Explain and Ask. Browsing the graph works without one.")}
            </div>
          ) : null}
        </div>

        <div className="ov-stats" aria-label={t("Project statistics")}>
          <span className="ov-stat">
            <strong>{formatNumber(stats?.files)}</strong> {t("files")}
          </span>
          <span className="ov-stat">
            <strong>{formatNumber(stats?.nodes)}</strong> {t("symbols")}
          </span>
          <span className="ov-stat">
            <strong>{formatNumber(stats?.edges)}</strong> {t("edges")}
          </span>
          <span
            className="ov-stat"
            title={t("Graph database: {size}", { size: formatBytes(stats?.dbSizeBytes) })}
          >
            {t("indexed")}{" "}
            <strong>
              <span title={formatTimestamp(stats?.lastIndexedAt)}>
                {formatRelativeTime(stats?.lastIndexedAt)}
              </span>
            </strong>
          </span>
        </div>

        <div className="ov-grid">
          <section className="ov-card ov-card--modules">
            <div className="ov-card-head">
              <div>
                <div className="section-label">{t("Most connected modules")}</div>
                <div className="ov-card-sub">
                  {t("Ranked by dependents · click to open on the map")}
                </div>
              </div>
              <button type="button" className="btn btn-quiet btn-sm" onClick={() => onOpenView("map")}>
                <MapIcon size={13} /> {t("Full map")}
              </button>
            </div>

            {mapError && !map ? (
              <div className="inline-error ov-inline">
                <AlertTriangle size={13} /> {mapError}
                <button type="button" className="link-btn" onClick={onReloadMap}>
                  {t("Retry")}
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
              <div className="ov-empty">
                {t("No modules yet. Reindex the project to build the module map.")}
              </div>
            ) : (
              <div className="ov-modules">
                {topModules.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className="ov-module"
                    onClick={() => onSelectFolder(m.path)}
                    title={t("Open {path} on the module map", { path: m.path })}
                  >
                    <span className="ov-module-main">
                      <span className="ov-module-label">{m.label || m.path}</span>
                      <span className="ov-module-meta">
                        {tCount(m.fileCount, "{n} file", "{n} files")} ·{" "}
                        {tCount(m.symbolCount, "{n} symbol", "{n} symbols")}
                      </span>
                    </span>
                    <span
                      className="ov-module-deps"
                      title={tCount(
                        m.dependents,
                        "{n} module depends on this one",
                        "{n} modules depend on this one",
                      )}
                    >
                      {dependentsLabel(m.dependents)}
                    </span>
                    <ArrowUpRight size={14} className="ov-module-go" />
                  </button>
                ))}
              </div>
            )}
          </section>

          <div className="ov-side">
            {showExplainCard ? (
              <section className="ov-card ov-explain-card" aria-label={t("Explanations")}>
                <div className="ov-card-head">
                  <div>
                    <div className="section-label">{t("Explanations")}</div>
                    <div className="ov-card-sub">
                      {t("Cached briefs for functions, methods, classes & interfaces")}
                    </div>
                  </div>
                  <span className="ov-card-count" title={t("Explained / explainable symbols")}>
                    {formatNumber(explainExplained)} / {formatNumber(explainTotal)}
                  </span>
                </div>
                <div className="ov-explain-body">
                  <div
                    className="ov-explain-bar"
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={Math.max(explainTotal, 1)}
                    aria-valuenow={Math.min(explainExplained, Math.max(explainTotal, 1))}
                    aria-label={t("Explanation coverage")}
                  >
                    <span
                      className={`ov-explain-bar-fill${allExplained ? " is-complete" : ""}`}
                      style={{ width: `${allExplained ? 100 : explainPct}%` }}
                    />
                  </div>

                  {batchRunning ? (
                    <div className="ov-explain-status" role="status" aria-live="polite">
                      <LoaderCircle size={13} className="spin ov-explain-spin" aria-hidden="true" />
                      <span className="ov-explain-status-text" title={batch.currentName ?? undefined}>
                        {t("Explaining {done} of {total}", {
                          done: formatNumber(explainExplained),
                          total: formatNumber(explainTotal),
                        })}
                        {batch.currentName ? ` — ${batch.currentName}` : ""}
                      </span>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={batch.cancelBatchExplain}
                      >
                        <Square size={10} aria-hidden="true" /> {t("Stop")}
                      </button>
                    </div>
                  ) : (
                    <>
                      {batch.phase === "error" && batch.error ? (
                        <div className="ov-explain-error" role="alert">
                          <AlertTriangle size={13} aria-hidden="true" />
                          <span className="ov-explain-error-text">{batch.error}</span>
                          <button
                            type="button"
                            className="link-btn"
                            onClick={batch.dismissBatchError}
                          >
                            {t("Dismiss")}
                          </button>
                        </div>
                      ) : null}

                      {batch.failures.length > 0 ? (
                        <div className="ov-explain-failures">
                          <span>
                            {t("{n} failed", { n: formatNumber(batch.failures.length) })}
                          </span>
                          <button
                            type="button"
                            className="link-btn"
                            onClick={() => void batch.retryFailedExplain()}
                          >
                            {t("Retry failed")}
                          </button>
                        </div>
                      ) : null}

                      {!anyAgent ? (
                        <>
                          <p className="ov-explain-note">
                            {t("Install Claude Code, Codex, or opencode to generate explanations.")}
                          </p>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm ov-explain-btn"
                            disabled
                          >
                            <Sparkles size={13} aria-hidden="true" /> {t("Explain all functions")}
                          </button>
                        </>
                      ) : allExplained ? (
                        <div className="ov-explain-done">
                          <Check size={13} aria-hidden="true" />{" "}
                          {t("All {n} functions explained", { n: formatNumber(explainTotal) })}
                        </div>
                      ) : explainTotal === 0 ? (
                        <p className="ov-explain-note">{t("No explainable functions found yet.")}</p>
                      ) : batch.phase === "error" && batch.error ? null : (
                        <div className="ov-explain-actions">
                          <button
                            type="button"
                            className="btn btn-primary btn-sm ov-explain-btn"
                            onClick={() => void batch.startBatchExplain()}
                          >
                            <Sparkles size={13} aria-hidden="true" />
                            {explainRemaining === explainTotal
                              ? t("Explain all functions")
                              : t("Explain {n} remaining", { n: formatNumber(explainRemaining) })}
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              </section>
            ) : null}

            <section className="ov-card">
              <div className="ov-card-head">
                <div>
                  <div className="section-label">{t("Entry points")}</div>
                  <div className="ov-card-sub">
                    {t("Where execution starts · top files and hubs")}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-quiet btn-sm ov-entry-all"
                  onClick={() => onOpenView("entries")}
                >
                  {t("View all")} <ArrowRight size={12} />
                </button>
              </div>
              {entryError && !entryData ? (
                <div className="inline-error ov-inline">
                  <AlertTriangle size={13} /> {entryError}
                  <button type="button" className="link-btn" onClick={reloadEntries}>
                    {t("Retry")}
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
                  {t("No entry points detected yet. Reindex the project to refresh.")}
                </div>
              ) : (
                <div className="ov-entry-groups">
                  {overviewEntryFiles.length > 0 ? (
                    <div className="ov-entry-group">
                      <div className="ov-entry-group-label">{t("Start here")}</div>
                      {overviewEntryFiles.map((row) => {
                        const filePath = row.node.filePath || row.node.name;
                        return (
                          <button
                            key={row.node.id}
                            type="button"
                            className="ov-entry-row"
                            onClick={() => onOpenNode(row.node.id)}
                            title={t("Open {path} in Symbol view", { path: filePath })}
                          >
                            <KindGlyph kind="file" size="xs" />
                            <span className="ov-entry-main">
                              <span className="ov-entry-name">{basename(filePath)}</span>
                              <span className="ov-entry-sub">
                                {entryFileMeta(row.callCount, row.reaches)}
                              </span>
                            </span>
                            {row.isTest ? (
                              <span className="entry-root-pill entry-root-pill--test">
                                {rootKindLabel("test")}
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                  {overviewHubs.length > 0 ? (
                    <div className="ov-entry-group">
                      <div className="ov-entry-group-label">{t("Most depended on")}</div>
                      {overviewHubs.map((hub) => (
                        <button
                          key={hub.node.id}
                          type="button"
                          className="ov-entry-row"
                          onClick={() => onOpenNode(hub.node.id)}
                          title={t("Open {name} in Symbol view", {
                            name: hub.node.qualifiedName || hub.node.name,
                          })}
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
                <div className="section-label">{t("Symbols by kind")}</div>
                <span className="ov-card-count">{formatNumber(stats?.nodes)}</span>
              </div>
              {kindRows.length === 0 ? (
                <div className="ov-empty">{t("No symbols indexed.")}</div>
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
                <div className="section-label">{t("Edges by kind")}</div>
                <span className="ov-card-count">{formatNumber(stats?.edges)}</span>
              </div>
              {edgeRows.length === 0 ? (
                <div className="ov-empty">{t("No edges indexed.")}</div>
              ) : (
                <div className="ov-bars ov-bars--tight">
                  {edgeRows.map((row) => (
                    <div key={row.kind} className="ov-bar-row">
                      <span
                        className="tone-dot"
                        style={{ background: EDGE_COLORS[row.kind] ?? "var(--edge-references)" }}
                        aria-hidden="true"
                      />
                      <span className="ov-bar-label">{edgeLabel(row.kind)}</span>
                      <span className="ov-bar-track">
                        <span
                          className="ov-bar-fill"
                          style={{ width: `${row.pct}%`, background: EDGE_COLORS[row.kind] ?? "var(--edge-references)" }}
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
              <strong>{t("Graph")}</strong>{" "}
              {t("— click any node to refocus; toggle 2-hop to see callers of callers.")}
            </span>
          </div>
          <div className="ov-tip">
            <Code2 size={14} />
            <span>
              <strong>{t("Symbol")}</strong>{" "}
              {t("— source with highlighted span, callers and callees on either side.")}
            </span>
          </div>
          <div className="ov-tip">
            <Search size={14} />
            <span>
              <strong>{shortcut}</strong>{" "}
              {t("— jump to any symbol from anywhere; press it again to search again.")}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
