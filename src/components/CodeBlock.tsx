import { useEffect, useMemo, useRef, useState } from "react";
import { useResolvedTheme } from "../lib/appSettings";
import { tokenStyle, type HighlightedLine } from "../lib/highlightTokens";
import { useI18n } from "../i18n";

interface CodeBlockProps {
  content: string;
  startLine: number;
  highlight?: { start: number; end: number } | null;
  scrollKey: string;
  emptyText?: string;
  /** Backend language id (e.g. "tsx", "typescript") used for syntax highlighting. */
  language?: string;
}

const MAX_HIGHLIGHT_CHARS = 400_000;

/** Monospace code listing with line numbers, syntax highlighting and a highlighted line range that scrolls into view. */
export function CodeBlock({
  content,
  startLine,
  highlight = null,
  scrollKey,
  emptyText,
  language,
}: CodeBlockProps) {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const firstHlRef = useRef<HTMLDivElement | null>(null);
  const normalized = useMemo(() => content.replace(/\r\n?/g, "\n"), [content]);
  const lines = useMemo(() => normalized.split("\n"), [normalized]);
  const lang = (language ?? "").trim();
  const theme = useResolvedTheme();

  const [highlighted, setHighlighted] = useState<{
    lang: string;
    code: string;
    theme: string;
    lines: HighlightedLine[];
  } | null>(null);

  useEffect(() => {
    if (!lang || !normalized || normalized.length > MAX_HIGHLIGHT_CHARS) return;
    let cancelled = false;
    const expectedLines = normalized.split("\n").length;
    // Defer past first paint so plain text shows immediately on large files.
    const timer = window.setTimeout(() => {
      // Lazy-load shiki only when there is actually code to highlight.
      import("../lib/highlight")
        .then(({ getHighlightLines }) => getHighlightLines(normalized, lang, theme))
        .then((res) => {
          if (cancelled || !res) return;
          if (res.length !== expectedLines) return;
          setHighlighted({ lang, code: normalized, theme, lines: res });
        })
        .catch(() => {
          // keep plain rendering
        });
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [lang, normalized, theme]);

  // Only use tokens when they match the current content/language/theme (prevents stale colors on change).
  const tokenLines =
    highlighted &&
    highlighted.lang === lang &&
    highlighted.code === normalized &&
    highlighted.theme === theme
      ? highlighted.lines
      : null;

  const base = startLine > 0 ? startLine : 1;
  const firstHlLine = highlight ? Math.max(highlight.start, base) : null;

  useEffect(() => {
    const container = scrollRef.current;
    if (!container) return;
    container.scrollLeft = 0;
    const el = firstHlRef.current;
    if (el) {
      container.scrollTop = Math.max(0, el.offsetTop - Math.min(110, container.clientHeight * 0.28));
    } else {
      container.scrollTop = 0;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollKey]);

  return (
    <div className="code-scroll" ref={scrollRef}>
      {content.length === 0 ? (
        <div className="code-empty">{emptyText ?? t("No source available.")}</div>
      ) : (
        <div className="code-lines" role="region" aria-label={t("Source code")}>
          {lines.map((line, i) => {
            const lineNo = base + i;
            const isHl = !!highlight && lineNo >= highlight.start && lineNo <= highlight.end;
            const isFirst = isHl && firstHlLine !== null && lineNo === firstHlLine;
            const tokens = tokenLines ? tokenLines[i] : null;
            return (
              <div
                key={lineNo}
                ref={isFirst ? firstHlRef : undefined}
                className={`code-line${isHl ? " is-hl" : ""}`}
              >
                <span className="code-ln" aria-hidden="true">
                  {lineNo}
                </span>
                <span className="code-text">
                  {line.length === 0 ? (
                    " "
                  ) : tokens && tokens.length > 0 ? (
                    tokens.map((tok, j) => (
                      <span key={j} className="code-tok" style={tokenStyle(tok)}>
                        {tok.text}
                      </span>
                    ))
                  ) : (
                    line
                  )}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
