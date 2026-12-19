import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Info,
  LoaderCircle,
  LogIn,
  RefreshCw,
  Route,
} from "lucide-react";
import { getEntryPoints } from "../../lib/ipc";
import { dependentsLabel, entryFileMeta, rootKindLabel } from "../../lib/entries";
import { useI18n } from "../../i18n";
import { basename, dirname, errMsg, formatNumber, shortenPath } from "../../lib/format";
import type { EntryHub, EntryPointFile, EntryPointsPayload } from "../../types/wire";
import type { Selection } from "../../types/ui";
import { KindGlyph } from "../KindGlyph";

interface EntriesViewProps {
  refreshTick: number;
  selection: Selection | null;
  /** Opens the node in Symbol view. */
  onOpenNode: (id: string) => void;
  /** Opens the node in Flow view (Entries → target mode). */
  onTraceNode: (id: string) => void;
  onReindex: () => void;
  indexing: boolean;
}

interface FileRowsProps {
  rows: EntryPointFile[];
  test?: boolean;
  selection: Selection | null;
  onOpenNode: (id: string) => void;
}

function EntryFileRows({ rows, test = false, selection, onOpenNode }: FileRowsProps) {
  const { t } = useI18n();
  return (
    <div className="entry-card" role="list">
      {rows.map((row) => {
        const filePath = row.node.filePath || row.node.qualifiedName || row.node.name;
        const base = basename(filePath) || row.node.name;
        const dir = dirname(filePath);
        const selected = selection?.kind === "node" && selection.id === row.node.id;
        return (
          <div
            key={row.node.id}
            role="listitem"
            className={`entry-row${test ? " entry-row--test" : ""}${selected ? " is-selected" : ""}`}
          >
            <button
              type="button"
              className="entry-row-main"
              onClick={() => onOpenNode(row.node.id)}
              title={t("Open {path} in Symbol view", { path: filePath })}
            >
              <KindGlyph kind={row.node.kind === "file" ? "file" : row.node.kind} size="sm" />
              <span className="entry-row-body">
                <span className="entry-row-title-line">
                  <span className="entry-row-name" title={filePath}>
                    {base}
                  </span>
                  {test ? (
                    <span className="entry-root-pill entry-root-pill--test" title={t("Test file")}>
                      {rootKindLabel("test")}
                    </span>
                  ) : null}
                  {dir ? (
                    <span className="entry-row-dir" title={dir}>
                      {dir}
                    </span>
                  ) : null}
                </span>
                <span className="entry-row-meta">{entryFileMeta(row.callCount, row.reaches)}</span>
              </span>
            </button>
            <ArrowRight size={13} className="entry-row-go" aria-hidden="true" />
          </div>
        );
      })}
    </div>
  );
}

interface HubRowsProps {
  rows: EntryHub[];
  selection: Selection | null;
  onOpenNode: (id: string) => void;
  onTraceNode: (id: string) => void;
}

function EntryHubRows({ rows, selection, onOpenNode, onTraceNode }: HubRowsProps) {
  const { t } = useI18n();
  return (
    <div className="entry-card" role="list">
      {rows.map((hub) => {
        const selected = selection?.kind === "node" && selection.id === hub.node.id;
        const label = hub.node.qualifiedName || hub.node.name;
        const loc = `${hub.node.filePath}:${hub.node.startLine}`;
        return (
          <div
            key={hub.node.id}
            role="listitem"
            className={`entry-row entry-row--hub${selected ? " is-selected" : ""}`}
          >
            <button
              type="button"
              className="entry-row-main entry-hub-main"
              onClick={() => onOpenNode(hub.node.id)}
              title={`${label}\n${loc}\n${t("Open in Symbol view")}`}
            >
              <KindGlyph kind={hub.node.kind} size="sm" />
              <span className="entry-row-body">
                <span className="entry-hub-name" title={label}>
                  {label}
                </span>
                {hub.node.signature ? (
                  <span className="entry-hub-sig" title={hub.node.signature}>
                    {hub.node.signature}
                  </span>
                ) : null}
                <span className="entry-hub-loc" title={loc}>
                  {shortenPath(hub.node.filePath, 42)}:{hub.node.startLine}
                </span>
              </span>
              <span
                className="entry-hub-deps"
                title={t("{n} distinct callers or referrers", {
                n: formatNumber(hub.dependents),
              })}
              >
                {dependentsLabel(hub.dependents)}
              </span>
            </button>
            <button
              type="button"
              className="entry-row-action"
              onClick={() => onTraceNode(hub.node.id)}
              title={t("Show entry → {name} call paths in Flow", { name: hub.node.name })}
            >
              <Route size={12} /> {t("Entry paths")}
            </button>
          </div>
        );
      })}
    </div>
  );
}

function EntriesSkeleton() {
  const { t } = useI18n();
  return (
    <div className="entries-skeleton" role="status" aria-label={t("Loading entry points")}>
      {[0, 1, 2].map((section) => (
        <div key={section} className="entry-section">
          <div className="entry-section-head">
            <div className="entry-section-copy">
              <span className="skel skel-line" style={{ width: 150 }} />
              <span
                className="skel skel-line"
                style={{ width: `${210 + section * 24}px`, height: 16, marginTop: 2 }}
              />
              <span className="skel skel-line" style={{ width: "62%" }} />
            </div>
          </div>
          <div className="entry-card">
            {[0, 1, 2].map((row) => (
              <div key={row} className="entry-skel-row">
                <span className="skel skel-block entry-skel-glyph" />
                <div className="entry-skel-lines">
                  <span
                    className="skel skel-line"
                    style={{ width: `${32 + ((row * 17 + section * 9) % 28)}%`, margin: 0 }}
                  />
                  <span className="skel skel-line" style={{ width: "24%", margin: 0 }} />
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/** Entry points view: where execution starts (top-level files, tests) and most-depended-on hubs. */
export function EntriesView({
  refreshTick,
  selection,
  onOpenNode,
  onTraceNode,
  onReindex,
  indexing,
}: EntriesViewProps) {
  const { t } = useI18n();
  const [data, setData] = useState<EntryPointsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const seqRef = useRef(0);

  useEffect(() => {
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    getEntryPoints(8)
      .then((payload) => {
        if (seqRef.current !== seq) return;
        setData(payload ?? { topLevel: [], tests: [], hubs: [] });
        setLoading(false);
      })
      .catch((e) => {
        if (seqRef.current !== seq) return;
        setError(errMsg(e));
        setLoading(false);
      });
  }, [refreshTick, nonce]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);

  const topLevel = data?.topLevel ?? [];
  const tests = data?.tests ?? [];
  const hubs = data?.hubs ?? [];
  const allEmpty = topLevel.length === 0 && tests.length === 0 && hubs.length === 0;
  const refreshing = loading && data !== null;

  return (
    <div className="entries-view">
      <div className="entries-inner">
        <div className="entries-header">
          <div className="entries-eyebrow-row">
            <div className="eyebrow">{t("Entry points")}</div>
            {refreshing ? (
              <span className="entries-refreshing">
                <LoaderCircle size={11} className="spin" /> {t("Refreshing…")}
              </span>
            ) : null}
          </div>
          <h1 className="entries-title">{t("Where execution starts")}</h1>
          <p className="entries-sub">
            {t("Entry points are derived from the graph — module-level calls, test files and incoming references — never declared. Click a file or symbol to open it, or trace the call paths that reach a hub.")}
          </p>
        </div>

        {error ? (
          <div className="banner banner--error entries-error" role="alert">
            <AlertTriangle size={15} />
            <span className="banner-grow">
              {t("Couldn’t load entry points: {error}", { error })}
            </span>
            <button type="button" className="link-btn" onClick={reload}>
              {t("Retry")}
            </button>
          </div>
        ) : null}

        {loading && !data ? (
          <EntriesSkeleton />
        ) : data ? (
          allEmpty && !error ? (
            <div className="entry-empty">
              <div className="entry-empty-icon" aria-hidden="true">
                <LogIn size={20} />
              </div>
              <div className="entry-empty-title">{t("No entry points detected yet")}</div>
              <p className="entry-empty-text">
                {t("The graph didn’t surface any module-level calls, test files or hubs. Reindex the project to rebuild the graph — entry points are computed from it on every load.")}
              </p>
              <button
                type="button"
                className="btn btn-primary"
                onClick={onReindex}
                disabled={indexing}
              >
                <RefreshCw size={13} className={indexing ? "spin" : ""} />
                {indexing ? t("Indexing…") : t("Reindex project")}
              </button>
            </div>
          ) : (
            <div className="entries-sections">
              <section className="entry-section" aria-labelledby="entries-section-toplevel">
                <div className="entry-section-head">
                  <div className="entry-section-copy">
                    <div className="section-label">{t("Entry files — module-level execution")}</div>
                    <h2 className="entry-section-title" id="entries-section-toplevel">
                      {t("Code that runs when the module loads")}
                    </h2>
                    <p className="entry-section-sub">
                      {t("“Top-level” means code outside any named function — it executes as soon as the module is imported.")}
                    </p>
                  </div>
                  <span
                    className="entry-section-count"
                    title={t("Entry files with module-level calls")}
                  >
                    {topLevel.length}
                  </span>
                </div>
                {topLevel.length === 0 ? (
                  <div className="entry-section-empty">
                    {t("No module-level entry files detected in this graph.")}
                  </div>
                ) : (
                  <EntryFileRows rows={topLevel} selection={selection} onOpenNode={onOpenNode} />
                )}
              </section>

              <section className="entry-section" aria-labelledby="entries-section-tests">
                <div className="entry-section-head">
                  <div className="entry-section-copy">
                    <div className="section-label">{t("Tests")}</div>
                    <h2 className="entry-section-title" id="entries-section-tests">
                      {t("Test entry points")}
                    </h2>
                    <p className="entry-section-sub">
                      {t("Files matching test patterns (")}
                      <code>.test.</code>, <code>.spec.</code>, <code>__tests__</code>
                      {t(") — the suite starts here.")}
                    </p>
                  </div>
                  <span className="entry-section-count" title={t("Test files")}>
                    {tests.length}
                  </span>
                </div>
                {tests.length === 0 ? (
                  <div className="entry-section-empty">
                    {t("No test files detected in this graph.")}
                  </div>
                ) : (
                  <EntryFileRows rows={tests} test selection={selection} onOpenNode={onOpenNode} />
                )}
              </section>

              <section className="entry-section" aria-labelledby="entries-section-hubs">
                <div className="entry-section-head">
                  <div className="entry-section-copy">
                    <div className="section-label">{t("Most depended on (hubs)")}</div>
                    <h2 className="entry-section-title" id="entries-section-hubs">
                      {t("Symbols with the most dependents")}
                    </h2>
                    <p className="entry-section-sub">
                      {t("Ranked by distinct incoming callers and referrers. Open one, or trace the entry paths that reach it.")}
                    </p>
                  </div>
                  <span className="entry-section-count" title={t("Most depended-on symbols")}>
                    {hubs.length}
                  </span>
                </div>
                {hubs.length === 0 ? (
                  <div className="entry-section-empty">
                    {t("No incoming references found — hubs appear once symbols call each other.")}
                  </div>
                ) : (
                  <EntryHubRows
                    rows={hubs}
                    selection={selection}
                    onOpenNode={onOpenNode}
                    onTraceNode={onTraceNode}
                  />
                )}
              </section>

              <div className="entry-footnote">
                <Info size={13} aria-hidden="true" />
                <span>
                  {t("Derived from the graph — module-level calls, test files and incoming references — never declared. Reindex after large changes to refresh entry points.")}
                </span>
              </div>
            </div>
          )
        ) : null}
      </div>
    </div>
  );
}
