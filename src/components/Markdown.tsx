// Tiny dependency-free markdown renderer for agent replies:
// paragraphs, headings, bullet/numbered lists, blockquotes, fenced code blocks, inline code,
// **bold** and [links](url) rendered as non-navigating spans (the desktop webview must not navigate).

import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { useResolvedTheme } from "../lib/appSettings";
import { tokenStyle, type HighlightedLine } from "../lib/highlightTokens";

interface MarkdownProps {
  text: string;
  streaming?: boolean;
  className?: string;
}

interface MdBlock {
  type: "p" | "ul" | "ol" | "code" | "h" | "quote" | "hr";
  lines?: string[];
  lang?: string;
  level?: number;
}

function parseBlocks(text: string): MdBlock[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MdBlock[] = [];
  let i = 0;
  let para: string[] = [];
  const flushPara = () => {
    if (para.length) {
      blocks.push({ type: "p", lines: para });
      para = [];
    }
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    const fence = /^(\s*)(`{3,}|~{3,})\s*([\w.+#-]*)\s*$/.exec(line);
    if (fence) {
      flushPara();
      const marker = fence[2][0] === "`" ? "`" : "~";
      const minLen = fence[2].length;
      const lang = fence[3] || "";
      const closeRe = new RegExp(`^\\s*\\${marker}{${minLen},}\\s*$`);
      const code: string[] = [];
      i += 1;
      while (i < lines.length) {
        if (closeRe.test(lines[i])) {
          i += 1;
          break;
        }
        code.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: "code", lines: code, lang });
      continue;
    }

    if (!trimmed) {
      flushPara();
      i += 1;
      continue;
    }

    const heading = /^(#{1,4})\s+(.*)$/.exec(trimmed);
    if (heading) {
      flushPara();
      blocks.push({ type: "h", lines: [heading[2]], level: heading[1].length });
      i += 1;
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushPara();
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      flushPara();
      const quote: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quote.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      blocks.push({ type: "quote", lines: quote });
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      flushPara();
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
        i += 1;
      }
      blocks.push({ type: "ul", lines: items });
      continue;
    }

    if (/^\s*\d+[.)]\s+/.test(line)) {
      flushPara();
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+[.)]\s+/, ""));
        i += 1;
      }
      blocks.push({ type: "ol", lines: items });
      continue;
    }

    para.push(line.replace(/\s+$/, ""));
    i += 1;
  }
  flushPara();
  return blocks;
}

function renderInline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let buf = "";
  let key = 0;
  let i = 0;
  const pushBuf = () => {
    if (buf) {
      out.push(<Fragment key={`t${key++}`}>{buf}</Fragment>);
      buf = "";
    }
  };

  while (i < text.length) {
    const ch = text[i];

    if (ch === "`") {
      const end = text.indexOf("`", i + 1);
      if (end > i) {
        pushBuf();
        out.push(
          <code key={`c${key++}`} className="md-code">
            {text.slice(i + 1, end)}
          </code>,
        );
        i = end + 1;
        continue;
      }
    }

    if ((ch === "*" && text[i + 1] === "*") || (ch === "_" && text[i + 1] === "_")) {
      const mark = ch + ch;
      const end = text.indexOf(mark, i + 2);
      if (end > i + 2) {
        pushBuf();
        out.push(<strong key={`b${key++}`}>{renderInline(text.slice(i + 2, end))}</strong>);
        i = end + 2;
        continue;
      }
    }

    if (ch === "[") {
      const m = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(text.slice(i));
      if (m) {
        pushBuf();
        out.push(
          <span key={`l${key++}`} className="md-link" title={m[2]}>
            {m[1]}
          </span>,
        );
        i += m[0].length;
        continue;
      }
    }

    buf += ch;
    i += 1;
  }
  pushBuf();
  return out;
}

function MarkdownCode({ code, lang, caret }: { code: string; lang: string; caret: boolean }) {
  const theme = useResolvedTheme();
  const [highlighted, setHighlighted] = useState<{
    code: string;
    theme: string;
    lines: HighlightedLine[];
  } | null>(null);

  useEffect(() => {
    if (!lang || !code) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      import("../lib/highlight")
        .then(({ getHighlightLines }) => getHighlightLines(code, lang, theme))
        .then((lines) => {
          if (!cancelled && lines) setHighlighted({ code, theme, lines });
        })
        .catch(() => {
          // keep plain rendering
        });
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [code, lang, theme]);

  const lines =
    highlighted && highlighted.code === code && highlighted.theme === theme
      ? highlighted.lines
      : null;
  if (!lines) {
    return (
      <>
        {code}
        {caret ? <span className="md-caret md-caret--code" aria-hidden="true" /> : null}
      </>
    );
  }
  return (
    <>
      {lines.map((tokens, i) => (
        <Fragment key={i}>
          {i > 0 ? "\n" : null}
          {tokens.map((tok, j) => (
            <span key={j} style={tokenStyle(tok)}>
              {tok.text}
            </span>
          ))}
        </Fragment>
      ))}
      {caret ? <span className="md-caret md-caret--code" aria-hidden="true" /> : null}
    </>
  );
}

export function Markdown({ text, streaming = false, className }: MarkdownProps) {
  const blocks = useMemo(() => parseBlocks(text ?? ""), [text]);
  const cls = `md${className ? ` ${className}` : ""}`;

  if (blocks.length === 0) {
    return streaming ? (
      <div className={cls}>
        <p className="md-p">
          <span className="md-caret" aria-hidden="true" />
        </p>
      </div>
    ) : null;
  }

  return (
    <div className={cls}>
      {blocks.map((b, idx) => {
        const isLast = idx === blocks.length - 1;
        const caret = streaming && isLast ? <span className="md-caret" aria-hidden="true" /> : null;
        switch (b.type) {
          case "p":
            return (
              <p key={idx} className="md-p">
                {renderInline((b.lines ?? []).join(" "))}
                {caret}
              </p>
            );
          case "h":
            return (
              <div key={idx} className={`md-h md-h-${b.level ?? 3}`}>
                {renderInline((b.lines ?? []).join(" "))}
                {caret}
              </div>
            );
          case "quote":
            return (
              <blockquote key={idx} className="md-quote">
                {renderInline((b.lines ?? []).join(" "))}
                {caret}
              </blockquote>
            );
          case "hr":
            return <hr key={idx} className="md-hr" />;
          case "ul":
            return (
              <ul key={idx} className="md-list">
                {(b.lines ?? []).map((l, j, arr) => (
                  <li key={j}>
                    {renderInline(l)}
                    {streaming && isLast && j === arr.length - 1 ? caret : null}
                  </li>
                ))}
              </ul>
            );
          case "ol":
            return (
              <ol key={idx} className="md-list md-list--ol">
                {(b.lines ?? []).map((l, j, arr) => (
                  <li key={j}>
                    {renderInline(l)}
                    {streaming && isLast && j === arr.length - 1 ? caret : null}
                  </li>
                ))}
              </ol>
            );
          case "code": {
            const code = (b.lines ?? []).join("\n");
            const caret = streaming && isLast;
            return (
              <div key={idx} className="md-pre-wrap">
                {b.lang ? <div className="md-pre-lang">{b.lang}</div> : null}
                <pre className="md-pre">
                  <code>
                    <MarkdownCode code={code} lang={streaming ? "" : (b.lang ?? "")} caret={caret} />
                  </code>
                </pre>
              </div>
            );
          }
          default:
            return null;
        }
      })}
    </div>
  );
}
