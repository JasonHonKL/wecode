import { useEffect, useRef } from "react";
import { basicSetup } from "codemirror";
import { Prec, EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { indentWithTab } from "@codemirror/commands";
import { javascript } from "@codemirror/lang-javascript";
import { HighlightStyle, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { useI18n } from "../../i18n";

export interface CodeEditorProps {
  value: string;
  onChange?: (value: string) => void;
  readOnly?: boolean;
  onRun?: () => void;
  ariaLabel: string;
  /** Extra class on the outer wrapper (e.g. "is-solution"). */
  className?: string;
  /** Displayed in the editor chrome, e.g. "directCallers.js". */
  fileName?: string;
}

const learnHighlight = HighlightStyle.define([
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.definitionKeyword,
      tags.moduleKeyword,
      tags.operatorKeyword,
      tags.modifier,
    ],
    color: "var(--accent-strong)",
    fontWeight: "600",
  },
  {
    tag: [tags.string, tags.special(tags.string), tags.regexp, tags.escape],
    color: "var(--teal)",
  },
  {
    tag: [tags.number, tags.bool, tags.null, tags.atom],
    color: "var(--amber)",
  },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
    color: "var(--faint)",
  },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
    color: "var(--purple)",
    fontWeight: "600",
  },
  {
    tag: [tags.definition(tags.variableName), tags.definition(tags.propertyName)],
    color: "var(--ink)",
    fontWeight: "550",
  },
  {
    tag: [tags.typeName, tags.tagName],
    color: "var(--amber)",
  },
  {
    tag: [tags.variableName, tags.propertyName, tags.attributeName],
    color: "var(--ink-2)",
  },
  {
    tag: [tags.operator],
    color: "var(--muted)",
  },
  {
    tag: [tags.punctuation, tags.bracket, tags.paren, tags.brace, tags.squareBracket],
    color: "var(--faint)",
  },
]);

const learnTheme = EditorView.theme({
  "&": {
    backgroundColor: "transparent",
    color: "var(--ink-2)",
    fontFamily: "var(--font-mono)",
    fontSize: "calc(var(--code-size) + 0.5px)",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-scroller": {
    fontFamily: "var(--font-mono)",
    lineHeight: "1.68",
    overflow: "auto",
    overscrollBehavior: "contain",
  },
  ".cm-content": {
    padding: "12px 0 14px",
    caretColor: "var(--ink)",
    minHeight: "var(--learn-editor-min-h, 204px)",
  },
  ".cm-line": {
    padding: "0 18px 0 12px",
  },
  ".cm-gutters": {
    backgroundColor: "transparent",
    color: "var(--ghost)",
    border: "none",
    borderRight: "1px solid var(--hairline-soft)",
    paddingLeft: "2px",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    padding: "0 9px 0 10px",
    minWidth: "30px",
    fontVariantNumeric: "tabular-nums",
    fontSize: "0.92em",
  },
  ".cm-activeLine": {
    backgroundColor: "var(--row-hover)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "transparent",
    color: "var(--ink-2)",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--accent)",
    borderLeftWidth: "2px",
  },
  ".cm-selectionBackground": {
    backgroundColor: "var(--accent-dim)",
  },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
    backgroundColor: "var(--accent-line)",
  },
  ".cm-content ::selection": {
    backgroundColor: "var(--accent-line)",
  },
  ".cm-matchingBracket, &.cm-focused .cm-matchingBracket": {
    backgroundColor: "var(--accent-dim)",
    outline: "1px solid var(--accent-line)",
    color: "var(--ink)",
  },
  ".cm-nonmatchingBracket, &.cm-focused .cm-nonmatchingBracket": {
    color: "var(--red)",
  },
  ".cm-tooltip": {
    backgroundColor: "var(--paper-3)",
    border: "1px solid var(--hairline)",
    color: "var(--ink-2)",
  },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--accent-dim)",
    color: "var(--ink)",
  },
});

/**
 * Small CodeMirror 6 editor for the coding labs. Syntax colours and chrome are
 * driven by CSS variables so dark/light theme switches apply immediately.
 */
export function CodeEditor({
  value,
  onChange,
  readOnly = false,
  onRun,
  ariaLabel,
  className,
  fileName,
}: CodeEditorProps) {
  const { t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const posRef = useRef<HTMLSpanElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const onRunRef = useRef(onRun);
  const syncingRef = useRef(false);
  const valueRef = useRef(value);

  onChangeRef.current = onChange;
  onRunRef.current = onRun;
  valueRef.current = value;

  const showPosition = (view: EditorView) => {
    const el = posRef.current;
    if (!el) return;
    if (readOnly) {
      el.textContent = tRef.current("Read-only");
      return;
    }
    const pos = view.state.selection.main.head;
    const line = view.state.doc.lineAt(pos);
    el.textContent = tRef.current("Ln {line}, Col {col}", {
      line: line.number,
      col: pos - line.from + 1,
    });
  };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const state = EditorState.create({
      doc: valueRef.current,
      extensions: [
        Prec.highest(
          keymap.of([
            {
              key: "Mod-Enter",
              run: () => {
                onRunRef.current?.();
                return true;
              },
            },
            indentWithTab,
          ]),
        ),
        basicSetup,
        javascript(),
        EditorView.lineWrapping,
        indentUnit.of("  "),
        EditorState.tabSize.of(2),
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
        learnTheme,
        syntaxHighlighting(learnHighlight),
        EditorView.contentAttributes.of({
          "aria-label": ariaLabel,
          spellcheck: "false",
          autocapitalize: "off",
          autocorrect: "off",
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !syncingRef.current) {
            const text = update.state.doc.toString();
            valueRef.current = text;
            onChangeRef.current?.(text);
          }
          if (update.selectionSet || update.docChanged) showPosition(update.view);
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    showPosition(view);
    return () => {
      viewRef.current = null;
      view.destroy();
    };
    // The editor is created once per mount; external value updates are synced below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sync external value changes (Reset to TODO, restored draft) without echoing onChange.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (value !== current) {
      syncingRef.current = true;
      try {
        view.dispatch({
          changes: { from: 0, to: current.length, insert: value },
        });
      } finally {
        syncingRef.current = false;
      }
    }
  }, [value]);

  useEffect(() => {
    const view = viewRef.current;
    if (view) view.contentDOM.setAttribute("aria-label", ariaLabel);
  }, [ariaLabel]);

  // Re-render the position / read-only label when the UI language changes.
  useEffect(() => {
    const view = viewRef.current;
    if (view) showPosition(view);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t, readOnly]);

  const label = ariaLabel || t("Code editor");
  const lines = Math.max(1, value.replace(/\n$/, "").split("\n").length);
  const displayName = fileName ?? (readOnly ? t("Reference solution") : "solution.js");

  return (
    <div
      className={`learn-code-editor${readOnly ? " is-readonly" : ""}${className ? ` ${className}` : ""}`}
      data-label={label}
    >
      <div className="learn-code-chrome">
        <span className="learn-code-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        <span className="learn-code-file" title={displayName}>
          {displayName}
        </span>
        <span className="learn-code-lang">JavaScript</span>
      </div>
      <div ref={hostRef} className="learn-code-host" />
      <div className="learn-code-status">
        <span ref={posRef} className="learn-code-pos">
          {readOnly ? t("Read-only") : t("Ln {line}, Col {col}", { line: 1, col: 1 })}
        </span>
        <span className="learn-code-status-dot" aria-hidden="true">
          ·
        </span>
        <span className="learn-code-hint">{t("2-space indent")}</span>
        <span className="learn-code-lines">
          {lines === 1 ? t("1 line") : t("{n} lines", { n: lines })}
        </span>
      </div>
    </div>
  );
}
