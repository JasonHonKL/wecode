import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronRight, FileCode } from "lucide-react";
import { kindLabel } from "../../lib/format";
import { fetchNodeDetail, findContainingParent } from "../../lib/nodes";
import { OUTLINE_COMPACT_CHIPS, OUTLINE_EXPANDED_CHIPS } from "../../lib/symbolLayout";
import { tCount, useI18n } from "../../i18n";
import type { NodeDetail, NodeRef } from "../../types/wire";
import { KindGlyph } from "../KindGlyph";
import { PathText } from "../PathText";

const MAX_OUTLINE_CHIPS = 40;

interface ContainerOutlineProps {
  detail: NodeDetail;
  fileId: string | null;
  /** Compact layout: collapse sooner (handled by CSS for the verbose parent label). */
  compact: boolean;
  onSelectNode: (id: string) => void;
}

/**
 * Sibling switcher for non-container nodes: a slim single-line strip with the
 * nearest container (class/interface or the file) and clickable member chips.
 * Collapsible; auto-expanded only when the container is small.
 */
export function ContainerOutline({ detail, fileId, compact, onSelectNode }: ContainerOutlineProps) {
  const { t } = useI18n();
  const ids = useId();
  const node = detail.node;
  const directParent = useMemo(() => findContainingParent(detail), [detail]);
  const parentId = directParent?.id ?? fileId ?? null;
  const [state, setState] = useState<{ parentId: string; detail: NodeDetail } | null>(null);
  const [userCollapsed, setUserCollapsed] = useState<boolean | null>(null);
  const chipsRef = useRef<HTMLDivElement | null>(null);
  const currentChipRef = useRef<HTMLButtonElement | null>(null);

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

  const shown = useMemo(() => members.slice(0, MAX_OUTLINE_CHIPS), [members]);
  const defaultCollapsed = members.length > (compact ? OUTLINE_COMPACT_CHIPS : OUTLINE_EXPANDED_CHIPS);
  const collapsed = userCollapsed ?? defaultCollapsed;

  // Keep the current symbol's chip in view when the strip opens (e.g. long files).
  useEffect(() => {
    if (collapsed) return;
    const wrap = chipsRef.current;
    const cur = currentChipRef.current;
    if (!wrap || !cur) return;
    const target = cur.offsetLeft - (wrap.clientWidth - cur.offsetWidth) / 2;
    wrap.scrollLeft = Math.max(0, target);
  }, [collapsed, node.id, shown.length, parentId]);

  if (!parentDetail) return null;
  const parent = parentDetail.node;
  const parentIsFile = parent.kind === "file";
  const more = members.length - shown.length;
  const chipsId = `${ids}-chips`;

  return (
    <div
      className={`sym-outline${collapsed ? " is-collapsed" : ""}`}
      role="region"
      aria-label={t("Symbols in this container")}
    >
      <div className="sym-outline-head">
        {shown.length > 0 ? (
          <button
            type="button"
            className="sym-outline-toggle"
            onClick={() => setUserCollapsed(!collapsed)}
            aria-expanded={!collapsed}
            aria-controls={chipsId}
            title={collapsed ? t("Expand outline") : t("Collapse outline")}
          >
            <ChevronRight size={12} className="sym-outline-chevron" aria-hidden="true" />
            <span>{t("In")}</span>
          </button>
        ) : (
          <span className="sym-outline-toggle sym-outline-toggle--static">{t("In")}</span>
        )}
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
          className={`sym-outline-count${collapsed ? "" : " sym-outline-count--num"}`}
          title={tCount(
            members.length,
            "{n} symbol in this container",
            "{n} symbols in this container",
          )}
        >
          {collapsed ? tCount(members.length, "{n} symbol", "{n} symbols") : members.length}
        </span>
      </div>
      {!collapsed && shown.length > 0 ? (
        <div className="sym-outline-chips" id={chipsId} ref={chipsRef}>
          {shown.map((m) => {
            const isCurrent = m.id === node.id;
            return (
              <button
                key={m.id}
                ref={isCurrent ? currentChipRef : undefined}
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
