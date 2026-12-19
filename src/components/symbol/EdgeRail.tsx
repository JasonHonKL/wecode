import { X } from "lucide-react";
import type { RelatedGroup } from "../../lib/citations";
import { edgeSummary } from "../../lib/citations";
import { edgeColor, edgeLabel } from "../../lib/kindMeta";
import { useI18n } from "../../i18n";
import { KindGlyph } from "../KindGlyph";
import { PathText } from "../PathText";

interface EdgeRailProps {
  side: "left" | "right";
  title: string;
  hint: string;
  groups: RelatedGroup[];
  empty: string;
  currentId: string | null;
  /** True when the rail floats above the code as a drawer (narrow layout). */
  overlay?: boolean;
  onSelectNode: (id: string) => void;
  onClose: () => void;
}

/**
 * Callers (left) / callees & references (right) rail. On wide layouts it is a
 * regular column; on narrow layouts it slides over the code as an overlay drawer.
 */
export function EdgeRail({
  side,
  title,
  hint,
  groups,
  empty,
  currentId,
  overlay = false,
  onSelectNode,
  onClose,
}: EdgeRailProps) {
  const { t } = useI18n();
  return (
    <aside
      id={`sym-rail-${side}`}
      className={`sym-rail sym-rail--${side}${overlay ? " sym-rail--overlay" : ""}`}
      aria-label={title}
    >
      <div className="sym-rail-head">
        <span className="sym-rail-title">{title}</span>
        <span className="sym-rail-count" title={hint}>
          {groups.length}
        </span>
        <button
          type="button"
          className="sym-rail-close"
          onClick={onClose}
          aria-label={`${t("Close panel")} · ${title}`}
          title={t("Close panel")}
        >
          <X size={13} aria-hidden="true" />
        </button>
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
