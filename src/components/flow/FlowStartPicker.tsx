import { AlertTriangle, CornerDownRight, Info, LoaderCircle, Route } from "lucide-react";
import { entryFileMeta, rootKindLabel } from "../../lib/entries";
import { basename, dirname } from "../../lib/format";
import type { EntryPointFile, EntryPointsPayload, NodeRef } from "../../types/wire";
import { KindGlyph } from "../KindGlyph";
import { SymbolField } from "./SymbolField";
import { useI18n } from "../../i18n";

interface FlowStartPickerProps {
  data: EntryPointsPayload | null;
  loading: boolean;
  error: string | null;
  /** Resolved currently-selected node (when a node is selected in the graph). */
  selectedNode: NodeRef | null;
  /** True when the app selection is a node (even if detail is still loading). */
  hasNodeSelection: boolean;
  onPick: (node: NodeRef) => void;
  onUseSelected: () => void;
  onRetry: () => void;
}

interface StartFileRowProps {
  row: EntryPointFile;
  test?: boolean;
  onPick: (node: NodeRef) => void;
}

function StartFileRow({ row, test = false, onPick }: StartFileRowProps) {
  const { t } = useI18n();
  const filePath = row.node.filePath || row.node.qualifiedName || row.node.name;
  const base = basename(filePath) || row.node.name;
  const dir = dirname(filePath);
  return (
    <button
      type="button"
      className="flow-start-row"
      onClick={() => onPick(row.node)}
      title={t("Follow the call flow from {path}", { path: filePath })}
    >
      <KindGlyph kind="file" size="sm" />
      <span className="flow-start-row-body">
        <span className="flow-start-row-title">
          <span className="flow-start-row-name" title={filePath}>
            {base}
          </span>
          {test ? (
            <span className="entry-root-pill entry-root-pill--test" title={t("Test file")}>
              {rootKindLabel("test")}
            </span>
          ) : null}
          {dir ? (
            <span className="flow-start-row-dir" title={dir}>
              {dir}
            </span>
          ) : null}
        </span>
        <span className="flow-start-row-meta">{entryFileMeta(row.callCount, row.reaches)}</span>
      </span>
      <span className="flow-start-row-go" aria-hidden="true">
        <span>{t("Follow flow")}</span>
        <CornerDownRight size={13} />
      </span>
    </button>
  );
}

/**
 * Beginner entry surface for "From the start": explains the mode, lists known
 * entry files, and allows starting from any symbol by search or current selection.
 */
export function FlowStartPicker({
  data,
  loading,
  error,
  selectedNode,
  hasNodeSelection,
  onPick,
  onUseSelected,
  onRetry,
}: FlowStartPickerProps) {
  const { t } = useI18n();
  const topLevel = data?.topLevel ?? [];
  const tests = data?.tests ?? [];
  const hasRows = topLevel.length > 0 || tests.length > 0;
  const waitingFirstLoad = data === null && error === null;
  const showSkeleton = waitingFirstLoad && !error;
  const showEmpty = !showSkeleton && !hasRows && data !== null;
  const showList = hasRows;

  return (
    <div className="flow-start">
      <section className="flow-start-intro" aria-labelledby="flow-start-intro-title">
        <div className="flow-start-intro-icon" aria-hidden="true">
          <Route size={20} />
        </div>
        <div className="flow-start-intro-copy">
          <h3 className="flow-start-intro-title" id="flow-start-intro-title">
            {t("Pick where execution begins")}
          </h3>
          <p className="flow-start-intro-text">
            {t("Start from an entry file that runs first, a test, or any symbol — we’ll map every call path from there, branch by branch.")}
          </p>
          {hasNodeSelection && selectedNode ? (
            <button
              type="button"
              className="flow-start-use-selected"
              onClick={onUseSelected}
              title={t("Start the flow from the selected symbol ({name})", {
                name: selectedNode.name,
              })}
            >
              <CornerDownRight size={12} aria-hidden="true" />
              <span>{t("Use selected:")}</span>
              <strong>{selectedNode.name}</strong>
            </button>
          ) : null}
        </div>
      </section>

      <section className="flow-start-section" aria-labelledby="flow-start-here-label">
        <div className="flow-start-section-head">
          <span className="section-label" id="flow-start-here-label">
            {t("Start here")}
          </span>
          <span className="flow-start-section-hint">
            {t("Entry files that run first — click one to follow its calls.")}
          </span>
        </div>

        {error ? (
          <div className="banner banner--error flow-banner flow-start-error" role="alert">
            <AlertTriangle size={15} />
            <span className="banner-grow">
              {t("Couldn’t load entry files: {error}", { error })}
            </span>
            <button type="button" className="link-btn" onClick={onRetry}>
              {t("Retry")}
            </button>
          </div>
        ) : null}

        {showSkeleton ? (
          <div
            className="flow-start-card"
            role="status"
            aria-label={t("Loading entry files")}
          >
            {[0, 1, 2].map((i) => (
              <div className="flow-start-skel-row" key={i}>
                <span className="skel skel-block flow-start-skel-glyph" />
                <div className="flow-start-skel-lines">
                  <span className="skel skel-line" style={{ width: `${34 + i * 9}%`, margin: 0 }} />
                  <span className="skel skel-line" style={{ width: `${22 + i * 6}%`, margin: 0 }} />
                </div>
              </div>
            ))}
          </div>
        ) : showEmpty && !error ? (
          <div className="flow-start-empty-note">
            <Info size={14} aria-hidden="true" />
            <span>
              {t("No entry files detected yet. Search for any symbol below to follow its calls from there.")}
            </span>
          </div>
        ) : showList ? (
          <div className="flow-start-list">
            {topLevel.map((row) => (
              <StartFileRow key={row.node.id} row={row} onPick={onPick} />
            ))}
            {tests.map((row) => (
              <StartFileRow key={row.node.id} row={row} test onPick={onPick} />
            ))}
          </div>
        ) : null}

        {data !== null && loading ? (
          <div className="flow-start-refreshing" role="status">
            <LoaderCircle size={11} className="spin" /> {t("Refreshing entry files…")}
          </div>
        ) : null}
      </section>

      <section
        className="flow-start-section flow-start-section--search"
        aria-label={t("Start from any symbol")}
      >
        <SymbolField
          label={t("Or start from any symbol…")}
          value={null}
          onChange={(node) => {
            if (node) onPick(node);
          }}
          placeholder={t("Search for a function, class, or file…")}
          selectedNode={null}
          onUseSelected={() => undefined}
        />
        <p className="flow-start-search-hint">
          {t("No entry file in mind? Search for any function, class, or file by name and follow what it calls.")}
        </p>
      </section>
    </div>
  );
}
