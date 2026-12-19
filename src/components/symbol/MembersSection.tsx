import { useState } from "react";
import { ChevronRight } from "lucide-react";
import type { RelatedGroup } from "../../lib/citations";
import { kindLabel } from "../../lib/format";
import { MEMBERS_EXPANDED_MAX } from "../../lib/symbolLayout";
import { useI18n } from "../../i18n";
import { KindGlyph } from "../KindGlyph";

interface MembersSectionProps {
  members: RelatedGroup[];
  /** Extra class for container-specific limits (e.g. "sym-members--class"). */
  className?: string;
  onSelectNode: (id: string) => void;
}

/**
 * Compact, collapsible member index for file / class / container nodes.
 * Starts expanded only for short lists so the source code keeps the focus.
 */
export function MembersSection({ members, className, onSelectNode }: MembersSectionProps) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(() => members.length <= MEMBERS_EXPANDED_MAX);
  const preview = members
    .slice(0, 4)
    .map((g) => g.node.name)
    .join(" · ");

  return (
    <div className={`sym-members${expanded ? " is-expanded" : ""}${className ? ` ${className}` : ""}`}>
      <button
        type="button"
        className="sym-members-head"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        title={expanded ? t("Collapse members") : t("Expand members")}
      >
        <ChevronRight size={12} className="sym-members-chevron" aria-hidden="true" />
        <span className="section-label">{t("Members")}</span>
        <span className="sym-members-count">{members.length}</span>
        {!expanded ? (
          <span className="sym-members-preview" aria-hidden="true">
            {preview}
            {members.length > 4 ? " …" : ""}
          </span>
        ) : null}
      </button>
      {expanded ? (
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
      ) : null}
    </div>
  );
}
