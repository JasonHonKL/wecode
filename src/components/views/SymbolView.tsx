import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ChevronRight, FileCode, LoaderCircle, RefreshCw } from "lucide-react";
import { getSource } from "../../lib/ipc";
import { errMsg, kindLabel } from "../../lib/format";
import { edgeColor, edgeLabel } from "../../lib/kindMeta";
import { edgeSummary, groupRelated, type RelatedGroup } from "../../lib/citations";
import { getCachedFileNodeId } from "../../lib/caches";
import {
  fetchNodeDetail,
  findContainingParent,
  knownAncestors,
  resolveAncestors,
  resolveFileNodeId,
  type NodeAncestors,
} from "../../lib/nodes";
import { useNodeDetail } from "../../hooks/useNodeDetail";
import { tCount, useI18n } from "../../i18n";
import type { NodeDetail, NodeRef, SourceCode } from "../../types/wire";
import { CodeBlock } from "../CodeBlock";
import { KindGlyph } from "../KindGlyph";
import { PathText } from "../PathText";

interface RailProps {
  title: string;
  hint: string;
  groups: RelatedGroup[];
  empty: string;
  side: "left" | "right";
  currentId: string | null;
  onSelectNode: (id: string) => void;
}

function EdgeRail({ title, hint, groups, empty, side, currentId, onSelectNode }: RailProps) {
  return (
    <aside className={`sym-rail sym-rail--${side}`} aria-label={title}>
      <div className="sym-rail-head">
        <span className="sym-rail-title">{title}</span>
        <span className="sym-rail-count" title={hint}>
          {groups.length}
        </span>
      </div>
      <div className="sym-rail-list">
        {groups.length === 0 ? (
          <div className="sym-rail-empty">{empty}</div>
        ) : (
          groups.map((g) => {
            const first = g.edges[0];
            return (
              <button
                key={g.node.id}
                type="button"
                className={`rail-item${g.node.id === currentId ? " is-current" : ""}`}
                onClick={() => onSelectNode(g.node.id)}
                title={`${g.node.qualifiedName || g.node.name}\n${g.node.filePath}:${g.node.startLine}`}
              >
                <div className="rail-item-top">
                  <KindGlyph kind={g.node.kind} size="xs" />
                  <span className="rail-item-name">{g.node.name}</span>
                </div>
                <PathText
                  className="rail-item-loc"
                  path={g.node.filePath}
                  line={g.node.startLine}
                  maxDirChars={12}
                />
                <div className="rail-item-edge">
                  <span className="edge-dot" style={{ background: edgeColor(first.kind) }} aria-hidden="true" />
                  <span>{edgeSummary(g.edges)}</span>
                  {g.edges.length > 1 ? <span className="rail-item-kind">{edgeLabel(first.kind)}</span> : null}
                </div>
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
}

/** Nodes whose children are already shown in the Members grid. */
const CONTAINER_KINDS = new Set<string>(["file", "class", "interface", "enum", "namespace"]);
const MAX_OUTLINE_CHIPS = 40;

interface OutlineProps {
  detail: NodeDetail;
  fileId: string | null;
  onSelectNode: (id: string) => void;
}

/**
 * Sibling switcher for non-container nodes: shows the nearest container
 * (class/interface or the file) with clickable chips for its members.
 */
function ContainerOutline({ detail, fileId, onSelectNode }: OutlineProps) {
  const { t } = useI18n();
  const node = detail.node;
  const directParent = useMemo(() => findContainingParent(detail), [detail]);
  const parentId = directParent?.id ?? fileId ?? null;
  const [state, setState] = useState<{ parentId: string; detail: NodeDetail } | null>(null);

  useEffect(() => {
    if (!parentId) return;
    let alive = true;
    fetchNodeDetail(parentId)
      .then((d) => {
        if (!alive) return;
        if (d && d.node && d.node.id !== node.id) setState({ parentId, detail: d });
      })
      .catch(() => {
        // Container detail unavailable — hide the strip silently.
      });
    return () => {
      alive = false;
    };
  }, [parentId, node.id]);

  const parentDetail = state && state.parentId === parentId ? state.detail : null;

  const members = useMemo(() => {
    if (!parentDetail) return [];
    const seen = new Set<string>();
    const list: NodeRef[] = [];
    for (const rel of parentDetail.outgoing ?? []) {
      if (rel.edge?.kind !== "contains") continue;
      const m = rel.node;
      if (!m || m.kind === "file" || seen.has(m.id)) continue;
      seen.add(m.id);
      list.push(m);
    }
    list.sort((a, b) => (a.startLine || 0) - (b.startLine || 0) || a.name.localeCompare(b.name));
    return list;
  }, [parentDetail]);

  if (!parentDetail) return null;
  const parent = parentDetail.node;
  const parentIsFile = parent.kind === "file";
  const shown = members.slice(0, MAX_OUTLINE_CHIPS);
  const more = members.length - shown.length;

  return (
    <div className="sym-outline" role="region" aria-label={t("Symbols in this container")}>
      <div className="sym-outline-head">
        <span className="sym-outline-label">{t("In")}</span>
        <button
          type="button"
          className="sym-outline-parent"
          onClick={() => onSelectNode(parent.id)}
          title={
            parentIsFile
              ? t("{path} — open file", { path: parent.filePath })
              : `${kindLabel(parent.kind)} ${parent.qualifiedName || parent.name} · ${parent.filePath}:${parent.startLine}`
          }
        >
          {parentIsFile ? (
            <>
              <FileCode size={11} className="sym-outline-icon" aria-hidden="true" />
              <PathText path={parent.filePath} maxDirChars={20} />
            </>
          ) : (
            <>
              <KindGlyph kind={parent.kind} size="xs" />
              <span className="sym-outline-parent-name">{parent.name}</span>
            </>
          )}
        </button>
        {!parentIsFile ? <span className="sym-outline-kind">{kindLabel(parent.kind)}</span> : null}
        <span
          className="sym-outline-count"
          title={tCount(
            members.length,
            "{n} symbol in this container",
            "{n} symbols in this container",
          )}
        >
          {members.length}
        </span>
      </div>
      {shown.length > 0 ? (
        <div className="sym-outline-chips">
          {shown.map((m) => {
            const isCurrent = m.id === node.id;
            return (
              <button
                key={m.id}
                type="button"
                className={`outline-chip${isCurrent ? " is-current" : ""}`}
                onClick={() => onSelectNode(m.id)}
                title={`${m.qualifiedName || m.name} · ${kindLabel(m.kind)} · L${m.startLine}${
                  isCurrent ? ` ${t("(current)")}` : ""
                }`}
                aria-current={isCurrent ? "true" : undefined}
              >
                <KindGlyph kind={m.kind} size="xs" />
                <span className="outline-chip-name">{m.name}</span>
              </button>
            );
          })}
          {more > 0 ? (
            <span
              className="sym-outline-more"
              title={tCount(more, "{n} more symbol in this container", "{n} more symbols in this container")}
            >
              {t("+{n} more", { n: more })}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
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
      <div className="symbol-view">
        <div className="sym-toolbar sym-toolbar--skeleton">
          <span className="skel skel-line" style={{ width: 220 }} />
        </div>
        <div className="sym-cols">
          <div className="sym-rail sym-rail--left">
            <div className="sym-rail-head">
              <span className="skel skel-line" style={{ width: 64 }} />
            </div>
            <div className="sym-rail-list">
              {[0, 1, 2].map((i) => (
                <div key={i} className="rail-item rail-item--skeleton">
                  <span className="skel skel-line" style={{ width: "70%" }} />
                  <span className="skel skel-line" style={{ width: "50%" }} />
                </div>
              ))}
            </div>
          </div>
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
      <div className="symbol-view">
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

  return (
    <div className="symbol-view">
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
            <span className="sym-file-status">
              <LoaderCircle size={12} className="spin" /> {t("Loading file…")}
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
            <span className="pill pill--muted">{t("Whole file")}</span>
          )}
        </div>
      </div>

      <div className="sym-cols">
        <EdgeRail
          title={t("Callers")}
          hint={t("Incoming references")}
          groups={callers}
          empty={t("No incoming references found.")}
          side="left"
          currentId={node.id}
          onSelectNode={onSelectNode}
        />

        <section className="sym-center" aria-label={t("Source code")}>
          {codeNotice ? (
            <div className="sym-notice" role="status">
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
            <ContainerOutline detail={detail} fileId={ancestors.fileId} onSelectNode={onSelectNode} />
          ) : null}

          {members.length > 0 ? (
            <div className={`sym-members${node.kind === "class" ? " sym-members--class" : ""}`}>
              <div className="sym-members-head">
                <span className="section-label">{t("Members")}</span>
                <span className="sym-members-count">{members.length}</span>
              </div>
              <div className="sym-members-list">
                {members.map((g) => (
                  <button
                    key={g.node.id}
                    type="button"
                    className="member-row"
                    onClick={() => onSelectNode(g.node.id)}
                    title={`${g.node.qualifiedName || g.node.name} · ${kindLabel(g.node.kind)} · L${g.node.startLine}`}
                  >
                    <KindGlyph kind={g.node.kind} size="xs" />
                    <span className="member-name">{g.node.name}</span>
                    <span className="member-line">L{g.node.startLine}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          <CodeBlock
            content={codeContent}
            startLine={codeStart}
            highlight={highlight}
            scrollKey={scrollKey}
            language={codeLanguage}
            emptyText={isFile ? t("File is empty.") : t("No source available for this symbol.")}
          />
        </section>

        <EdgeRail
          title={t("Callees & references")}
          hint={t("Outgoing references")}
          groups={callees}
          empty={t("No outgoing references found.")}
          side="right"
          currentId={node.id}
          onSelectNode={onSelectNode}
        />
      </div>
    </div>
  );
}
