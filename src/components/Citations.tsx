import { FileText } from "lucide-react";
import {
  citationLocation,
  citationText,
  citationTitle,
  isCitationClickable,
} from "../lib/citations";
import type { Citation } from "../types/wire";
import { PathText } from "./PathText";

interface CitationListProps {
  citations: Citation[];
  onNavigate: (citation: Citation) => void;
  compact?: boolean;
}

/** Clickable citation chips: `file:startLine–endLine` (+ optional label). */
export function CitationList({ citations, onNavigate, compact = false }: CitationListProps) {
  if (!citations || citations.length === 0) return null;
  return (
    <div className={`citation-list${compact ? " citation-list--compact" : ""}`}>
      {citations.map((c, i) => {
        const clickable = isCitationClickable(c);
        const loc = citationText(c);
        const location = citationLocation(c);
        const label = (c.label ?? "").trim();
        const content = (
          <>
            <FileText size={11} className="citation-icon" aria-hidden="true" />
            <span className="citation-loc">
              {location ? (
                <PathText
                  path={location.file}
                  line={location.startLine}
                  endLine={location.endLine}
                  maxDirChars={16}
                />
              ) : (
                loc
              )}
            </span>
            {label && label !== loc ? (
              <span className="citation-label" title={label}>
                {label}
              </span>
            ) : null}
          </>
        );
        return clickable ? (
          <button
            key={`${loc}-${i}`}
            type="button"
            className="citation-chip"
            onClick={() => onNavigate(c)}
            title={citationTitle(c)}
          >
            {content}
          </button>
        ) : (
          <span key={`${loc}-${i}`} className="citation-chip is-static" title={citationTitle(c)}>
            {content}
          </span>
        );
      })}
    </div>
  );
}
