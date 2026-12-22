import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  ChevronRight,
  Copy,
  FileCode,
  LoaderCircle,
  RefreshCw,
} from "lucide-react";
import { getSource } from "../../lib/ipc";
import { copyToClipboard, errMsg, kindLabel } from "../../lib/format";
import { groupRelated } from "../../lib/citations";
import { getCachedFileNodeId } from "../../lib/caches";
import {
  knownAncestors,
  resolveAncestors,
  resolveFileNodeId,
  type NodeAncestors,
} from "../../lib/nodes";
import {
  isRailOpen,
  readRailPin,
  symbolWidthTier,
  writeRailPin,
  type RailSide,
} from "../../lib/symbolLayout";
import { useElementWidth } from "../../hooks/useElementWidth";
import { useNodeDetail } from "../../hooks/useNodeDetail";
import { useI18n } from "../../i18n";
import type { SourceCode } from "../../types/wire";
import { CodeBlock } from "../CodeBlock";
import { KindGlyph } from "../KindGlyph";
import { OpenInEditorButton } from "../OpenInEditorButton";
import { PathText } from "../PathText";
import { ContainerOutline } from "../symbol/ContainerOutline";
import { EdgeRail } from "../symbol/EdgeRail";
import { MembersSection } from "../symbol/MembersSection";

/** Nodes whose children are already shown in the Members index. */
const CONTAINER_KINDS = new Set<string>(["file", "class", "interface", "enum", "namespace"]);

interface CopyCodeButtonProps {
  text: string;
}

/** Small toolbar copy button for the displayed code with a brief "Copied" confirmation. */
function CopyCodeButton({ text }: CopyCodeButtonProps) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    setCopied(false);
  }, [text]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = () => {
    if (!text) return;
    void copyToClipboard(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1600);
    });
  };

  const label = copied ? t("Copied") : t("Copy code");
  return (
    <button
      type="button"
      className={`code-copy${copied ? " is-copied" : ""}`}
      onClick={handleCopy}
      disabled={!text}
      aria-label={t("Copy code")}
      title={label}
    >
      {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
      {copied ? <span className="code-copy-label">{label}</span> : null}
    </button>
  );
}

interface SymbolViewProps {
  nodeId: string;
  onSelectNode: (id: string) => void;
}

/** Code-centric symbol page: callers rail · source with highlight & members · callees rail. */
export function SymbolView({ nodeId, onSelectNode }: SymbolViewProps) {
  const { t } = useI18n();
  const { detail, loading, error, reload } = useNodeDetail(nodeId);
  const [wholeFile, setWholeFile] = useState(false);
  const [fileSource, setFileSource] = useState<SourceCode | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileNonce, setFileNonce] = useState(0);

  // Rail layout: measured container width decides side columns (wide) vs overlay drawers (narrow).
  // Explicit toolbar toggles pin a rail open/closed (persisted); otherwise it auto-follows the width.
  const [rootRef, viewWidth] = useElementWidth<HTMLDivElement>();
  const tier = symbolWidthTier(viewWidth);
  const [pinnedLeft, setPinnedLeft] = useState<boolean | null>(() => readRailPin("left"));
  const [pinnedRight, setPinnedRight] = useState<boolean | null>(() => readRailPin("right"));
  const leftOpen = isRailOpen(pinnedLeft, tier.narrow);
  const rightOpen = isRailOpen(pinnedRight, tier.narrow);

  const setRail = useCallback((side: RailSide, open: boolean) => {
    if (side === "left") setPinnedLeft(open);
    else setPinnedRight(open);
    writeRailPin(side, open);
  }, []);

  const closeOverlays = useCallback(() => {
    if (leftOpen) setRail("left", false);
    if (rightOpen) setRail("right", false);
  }, [leftOpen, rightOpen, setRail]);

  // Esc closes open overlay drawers on narrow layouts.
  const overlayOpen = tier.narrow && (leftOpen || rightOpen);
  useEffect(() => {
    if (!overlayOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      closeOverlays();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [overlayOpen, closeOverlays]);

  const isFile = detail?.node.kind === "file";
  const showWholeFile = wholeFile || isFile;

  // Ancestor chain (file → … → current) for the breadcrumb; resolved async, cached.
  const fallbackAncestors = useMemo<NodeAncestors>(
    () => (detail ? knownAncestors(detail) : { fileId: null, ancestors: [] }),
    [detail],
  );
  const [resolvedAncestors, setResolvedAncestors] = useState<{ id: string; value: NodeAncestors } | null>(
    null,
  );
  useEffect(() => {
    if (!detail) return;
    let alive = true;
    const detailId = detail.node.id;
    resolveAncestors(detail, () => !alive)
      .then((value) => {
        if (alive) setResolvedAncestors({ id: detailId, value });
      })
      .catch(() => {
        // keep the synchronous fallback
      });
    return () => {
      alive = false;
    };
  }, [detail]);
  const ancestors =
    detail && resolvedAncestors?.id === detail.node.id ? resolvedAncestors.value : fallbackAncestors;

  const openingFileRef = useRef(false);
  const openFileCrumb = useCallback(async () => {
    if (!detail || openingFileRef.current) return;
    const node = detail.node;
    if (node.kind === "file") {
      onSelectNode(node.id);
      return;
    }
    const known =
      ancestors.fileId ??
      detail.fileNodeId ??
      getCachedFileNodeId(node.filePath) ??
      null;
    if (known) {
      onSelectNode(known);
      return;
    }
    openingFileRef.current = true;
    try {
      const id = await resolveFileNodeId(node.filePath);
      if (id) onSelectNode(id);
    } catch {
      // couldn't resolve — leave the current selection alone
    } finally {
      openingFileRef.current = false;
    }
  }, [detail, ancestors, onSelectNode]);

  useEffect(() => {
    if (!detail || !showWholeFile) return;
    let alive = true;
    setFileLoading(true);
    setFileError(null);
    getSource(detail.node.filePath)
      .then((src) => {
        if (!alive) return;
        setFileSource(src ?? null);
        setFileLoading(false);
      })
      .catch((e) => {
        if (!alive) return;
        setFileError(errMsg(e));
        setFileLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [detail, showWholeFile, fileNonce]);

  const callers = useMemo(
    () => groupRelated(detail?.incoming ?? [], ["contains", "exports"]),
    [detail],
  );
  const callees = useMemo(() => groupRelated(detail?.outgoing ?? [], ["contains"]), [detail]);
  const members = useMemo(
    () =>
      groupRelated((detail?.outgoing ?? []).filter((r) => r.edge.kind === "contains")).sort(
        (a, b) => a.node.startLine - b.node.startLine || a.node.name.localeCompare(b.node.name),
      ),
    [detail],
  );

  if (!detail && loading) {
    return (
      <div className="symbol-view" ref={rootRef}>
        <div className="sym-toolbar sym-toolbar--skeleton">
          <span className="skel skel-line" style={{ width: 220 }} />
        </div>
        <div className="sym-cols">
          <div className="sym-center">
            <div className="sym-code-skeleton">
              {Array.from({ length: 12 }).map((_, i) => (
                <span
                  key={i}
                  className="skel skel-line"
                  style={{ width: `${35 + ((i * 17) % 50)}%`, marginLeft: i % 4 === 0 ? 0 : 16 }}
                />
              ))}
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="symbol-view" ref={rootRef}>
        <div className="view-state">
          <AlertTriangle size={20} className="view-state-icon view-state-icon--error" />
          <div className="view-state-title">{t("Couldn’t load this symbol")}</div>
          <div className="view-state-text">
            {error ?? t("The symbol may have been removed by a reindex.")}
          </div>
          <button type="button" className="btn btn-ghost" onClick={reload}>
            <RefreshCw size={13} /> {t("Retry")}
          </button>
        </div>
      </div>
    );
  }

  const node = detail.node;
  const showOutline = !CONTAINER_KINDS.has(node.kind);
  const viewClass = `symbol-view${tier.narrow ? " is-narrow" : ""}${tier.compact ? " is-compact" : ""}${
    tier.tiny ? " is-tiny" : ""
  }${tier.micro ? " is-micro" : ""}`;

  let codeContent = detail.code ?? "";
  let codeStart = node.startLine > 0 ? node.startLine : 1;
  let highlight: { start: number; end: number } | null =
    node.kind === "file" ? null : { start: node.startLine, end: node.endLine };
  let codeNotice: string | null = null;

  const fileMatches = !!fileSource && (!fileSource.path || fileSource.path === node.filePath);
  if (showWholeFile && fileSource && fileMatches) {
    codeContent = fileSource.content ?? "";
    codeStart = fileSource.startLine && fileSource.startLine > 0 ? fileSource.startLine : 1;
    highlight = isFile ? null : { start: node.startLine, end: node.endLine };
  } else if (showWholeFile && fileError && !fileLoading) {
    codeNotice = t("Couldn’t load the whole file: {error}. Showing {what}.", {
      error: fileError,
      what: isFile ? t("the indexed slice") : t("the symbol only"),
    });
  }

  const codeLanguage =
    showWholeFile && fileSource && fileMatches
      ? fileSource.language || node.language
      : node.language;
  const scrollKey = `${node.id}|${showWholeFile ? "file" : "symbol"}|${codeContent.length}|${codeStart}`;
  const rangeLabel = `L${node.startLine}${node.endLine !== node.startLine ? `–${node.endLine}` : ""}`;
  const callersLabel = `${t("Callers")} (${callers.length})`;
  const calleesLabel = `${t("Callees & references")} (${callees.length})`;

  return (
    <div className={viewClass} ref={rootRef}>
      <div className="sym-toolbar">
        <nav className="sym-breadcrumbs" aria-label={t("Symbol location")}>
          {isFile ? (
            <span
              className="sym-crumb sym-crumb--file sym-crumb--current"
              title={node.filePath}
              aria-current="page"
            >
              <FileCode size={12} className="sym-crumb-icon" aria-hidden="true" />
              <PathText path={node.filePath} maxDirChars={26} />
            </span>
          ) : (
            <>
              <button
                type="button"
                className="sym-crumb sym-crumb--file"
                onClick={() => void openFileCrumb()}
                title={t("{path} — open file", { path: node.filePath })}
                aria-label={t("Open file {path}", { path: node.filePath })}
              >
                <FileCode size={12} className="sym-crumb-icon" aria-hidden="true" />
                <PathText path={node.filePath} maxDirChars={20} />
              </button>
              {(ancestors.ancestors ?? []).map((ancestor) => (
                <Fragment key={ancestor.id}>
                  <ChevronRight size={11} className="sym-crumb-sep" aria-hidden="true" />
                  <button
                    type="button"
                    className="sym-crumb sym-crumb--ancestor"
                    onClick={() => onSelectNode(ancestor.id)}
                    title={`${kindLabel(ancestor.kind)} ${ancestor.qualifiedName || ancestor.name} · ${ancestor.filePath}:${ancestor.startLine}`}
                  >
                    <KindGlyph kind={ancestor.kind} size="xs" />
                    <span className="sym-crumb-name">{ancestor.name}</span>
                  </button>
                </Fragment>
              ))}
              <ChevronRight size={11} className="sym-crumb-sep" aria-hidden="true" />
              <span
                className="sym-crumb sym-crumb--current"
                title={`${kindLabel(node.kind)} ${node.qualifiedName || node.name}`}
                aria-current="page"
              >
                <span className="sym-crumb-name">{node.name}</span>
              </span>
            </>
          )}
          <span
            className="sym-range"
            title={t("Lines {start}–{end}", { start: node.startLine, end: node.endLine })}
          >
            {rangeLabel}
          </span>
        </nav>

        <div className="sym-toolbar-right">
          {showWholeFile && fileLoading ? (
            <span className="sym-file-status" title={t("Loading file…")}>
              <LoaderCircle size={12} className="spin" aria-hidden="true" />
              <span className="sym-file-status-text">{t("Loading file…")}</span>
            </span>
          ) : null}
          {!isFile ? (
            <div className="seg" role="group" aria-label={t("Code scope")}>
              <button
                type="button"
                className={`seg-btn${!wholeFile ? " is-active" : ""}`}
                onClick={() => setWholeFile(false)}
                aria-pressed={!wholeFile}
              >
                {t("Symbol")}
              </button>
              <button
                type="button"
                className={`seg-btn${wholeFile ? " is-active" : ""}`}
                onClick={() => setWholeFile(true)}
                aria-pressed={wholeFile}
              >
                {t("Whole file")}
              </button>
            </div>
          ) : (
            <span className="pill pill--muted sym-file-pill">{t("Whole file")}</span>
          )}

          <OpenInEditorButton
            filePath={node.filePath}
            line={isFile ? null : node.startLine}
            column={isFile ? null : node.startColumn}
            className="code-copy sym-open-editor"
          />
          <CopyCodeButton text={codeContent} />
          <span className="sym-toolbar-sep" aria-hidden="true" />

          <div className="sym-rail-toggles" role="group" aria-label={t("Side panels")}>
            <button
              type="button"
              className={`sym-rail-toggle sym-rail-toggle--left${leftOpen ? " is-active" : ""}`}
              onClick={() => setRail("left", !leftOpen)}
              aria-pressed={leftOpen}
              aria-controls="sym-rail-left"
              aria-label={callersLabel}
              title={`${leftOpen ? t("Hide callers") : t("Show callers")} (${callers.length})`}
            >
              <ArrowDownLeft size={13} className="sym-rail-toggle-icon" aria-hidden="true" />
              <span className="sym-rail-toggle-label">
                <span className="sym-rail-toggle-full">{t("Callers")}</span>
                <span className="sym-rail-toggle-short">{t("Callers")}</span>
              </span>
              <span className="sym-rail-toggle-count">({callers.length})</span>
            </button>
            <button
              type="button"
              className={`sym-rail-toggle sym-rail-toggle--right${rightOpen ? " is-active" : ""}`}
              onClick={() => setRail("right", !rightOpen)}
              aria-pressed={rightOpen}
              aria-controls="sym-rail-right"
              aria-label={calleesLabel}
              title={`${rightOpen ? t("Hide callees & references") : t("Show callees & references")} (${callees.length})`}
            >
              <ArrowUpRight size={13} className="sym-rail-toggle-icon" aria-hidden="true" />
              <span className="sym-rail-toggle-label">
                <span className="sym-rail-toggle-full">{t("Callees & refs")}</span>
                <span className="sym-rail-toggle-short">{t("Callees")}</span>
              </span>
              <span className="sym-rail-toggle-count">({callees.length})</span>
            </button>
          </div>
        </div>
      </div>

      <div className="sym-cols">
        {overlayOpen ? (
          <div key="scrim" className="sym-rail-scrim" aria-hidden="true" onClick={closeOverlays} />
        ) : null}

        {leftOpen ? (
          <EdgeRail
            key="rail-left"
            side="left"
            title={t("Callers")}
            hint={t("Incoming references")}
            groups={callers}
            empty={t("No incoming references found.")}
            currentId={node.id}
            overlay={tier.narrow}
            onSelectNode={onSelectNode}
            onClose={() => setRail("left", false)}
          />
        ) : null}

        <section key="center" className="sym-center" aria-label={t("Source code")}>
          {codeNotice ? (
            <div key="notice" className="sym-notice" role="status">
              <AlertTriangle size={13} />
              <span>{codeNotice}</span>
              {!isFile ? (
                <button type="button" className="link-btn" onClick={() => setWholeFile(false)}>
                  {t("Symbol only")}
                </button>
              ) : null}
              <button type="button" className="link-btn" onClick={() => setFileNonce((n) => n + 1)}>
                {t("Retry")}
              </button>
            </div>
          ) : null}

          {showOutline ? (
            <ContainerOutline
              key="outline"
              detail={detail}
              fileId={ancestors.fileId}
              compact={tier.compact}
              onSelectNode={onSelectNode}
            />
          ) : null}

          {members.length > 0 ? (
            <MembersSection
              key={`members:${node.id}`}
              members={members}
              className={node.kind === "class" ? "sym-members--class" : undefined}
              onSelectNode={onSelectNode}
            />
          ) : null}

          <div key="code" className="sym-code-wrap">
            <CodeBlock
              content={codeContent}
              startLine={codeStart}
              highlight={highlight}
              scrollKey={scrollKey}
              language={codeLanguage}
              emptyText={isFile ? t("File is empty.") : t("No source available for this symbol.")}
            />
          </div>
        </section>

        {rightOpen ? (
          <EdgeRail
            key="rail-right"
            side="right"
            title={t("Callees & references")}
            hint={t("Outgoing references")}
            groups={callees}
            empty={t("No outgoing references found.")}
            currentId={node.id}
            overlay={tier.narrow}
            onSelectNode={onSelectNode}
            onClose={() => setRail("right", false)}
          />
        ) : null}
      </div>
    </div>
  );
}
