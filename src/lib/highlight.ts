// Syntax highlighting via the installed shiki v4 fine-grained bundle.
// - Lazy singleton highlighter (created once on first use, never blocks import).
// - Static language imports so Vite bundles only the grammars we support.
// - Custom warm-dark TextMate theme that matches the WeCode palette.
// - Bounded module-level result cache; never throws (returns null on failure).
// NOTE: this module is loaded lazily (dynamic import) by CodeBlock/Markdown so
//       shiki stays out of the initial app bundle.

import { createHighlighterCore, type HighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import langTypeScript from "shiki/langs/typescript.mjs";
import langTsx from "shiki/langs/tsx.mjs";
import langJavaScript from "shiki/langs/javascript.mjs";
import langJsx from "shiki/langs/jsx.mjs";
import langJson from "shiki/langs/json.mjs";
import langCss from "shiki/langs/css.mjs";
import langHtml from "shiki/langs/html.mjs";
import langShell from "shiki/langs/shellscript.mjs";
import langPython from "shiki/langs/python.mjs";
import langGo from "shiki/langs/go.mjs";
import langRust from "shiki/langs/rust.mjs";
import langCpp from "shiki/langs/cpp.mjs";
import langC from "shiki/langs/c.mjs";
import langMarkdown from "shiki/langs/markdown.mjs";
import langYaml from "shiki/langs/yaml.mjs";
import type { HighlightedLine, HighlightToken } from "./highlightTokens";

export type { HighlightToken, HighlightedLine, HighlightTokenStyle } from "./highlightTokens";
export { tokenStyle } from "./highlightTokens";

const THEME_NAME = "wecode-warm";
const LIGHT_THEME_NAME = "wecode-paper";
export type HighlightTheme = "dark" | "light";

// Token palette (mirrors src/styles/theme.css):
// fg #e8e4d8 · comments #7f7c71 italic · keywords #d48b96 · strings #b9c99a
// numbers/constants #d9a94a · functions #ead9b0 · types #9fc0cf
// properties #b8b5a8 · punctuation #8b887c · tags pink · attributes amber
const WECODE_THEME = {
  name: THEME_NAME,
  type: "dark" as const,
  colors: {
    "editor.background": "#00000000",
    "editor.foreground": "#e8e4d8",
  },
  tokenColors: [
    {
      scope: ["comment", "punctuation.definition.comment", "string.comment"],
      settings: { foreground: "#7f7c71", fontStyle: "italic" },
    },
    {
      scope: [
        "keyword",
        "keyword.control",
        "keyword.declaration",
        "storage.type",
        "storage.modifier",
        "storage.control",
        "keyword.operator.new",
        "keyword.operator.expression",
        "keyword.operator.word",
        "keyword.operator.typeof",
        "keyword.operator.instanceof",
        "keyword.operator.sizeof",
        "keyword.operator.void",
        "keyword.operator.delete",
        "keyword.operator.await",
      ],
      settings: { foreground: "#d48b96" },
    },
    {
      scope: ["string", "string.quoted", "string.template", "punctuation.definition.string"],
      settings: { foreground: "#b9c99a" },
    },
    {
      scope: [
        "constant.numeric",
        "constant.language",
        "constant.character",
        "constant.other",
        "constant.other.color",
        "constant.other.symbol",
        "support.constant",
      ],
      settings: { foreground: "#d9a94a" },
    },
    {
      scope: [
        "entity.name.function",
        "support.function",
        "variable.function",
        "meta.function-call.generic",
        "entity.name.method",
      ],
      settings: { foreground: "#ead9b0" },
    },
    {
      scope: [
        "entity.name.type",
        "entity.name.class",
        "entity.name.interface",
        "entity.name.type.alias",
        "entity.name.type.class",
        "entity.name.type.interface",
        "entity.name.type.enum",
        "entity.name.namespace",
        "support.type",
        "support.class",
        "support.type.primitive",
        "entity.other.inherited-class",
      ],
      settings: { foreground: "#9fc0cf" },
    },
    {
      scope: [
        "variable.other.property",
        "variable.other.object.property",
        "variable.other.readwrite",
        "support.type.property-name",
        "support.type.property-name.json",
        "support.type.property-name.css",
        "meta.object-literal.key",
        "entity.name.label",
      ],
      settings: { foreground: "#b8b5a8" },
    },
    {
      scope: ["variable.parameter", "variable.other", "variable", "meta.definition.variable"],
      settings: { foreground: "#e8e4d8" },
    },
    {
      scope: ["keyword.operator", "punctuation", "meta.brace", "meta.delimiter"],
      settings: { foreground: "#8b887c" },
    },
    {
      scope: ["entity.name.tag", "punctuation.definition.tag.name", "support.class.component"],
      settings: { foreground: "#d48b96" },
    },
    {
      scope: ["entity.other.attribute-name"],
      settings: { foreground: "#d9a94a" },
    },
    {
      scope: ["markup.heading", "entity.name.section", "markup.heading.markdown"],
      settings: { foreground: "#d48b96", fontStyle: "bold" },
    },
    {
      scope: ["markup.bold"],
      settings: { foreground: "#ead9b0", fontStyle: "bold" },
    },
    {
      scope: ["markup.italic"],
      settings: { fontStyle: "italic" },
    },
    {
      scope: ["markup.inline.raw", "markup.raw", "markup.fenced_code"],
      settings: { foreground: "#b9c99a" },
    },
    {
      scope: ["markup.underline.link", "string.other.link"],
      settings: { foreground: "#9fc0cf", fontStyle: "underline" },
    },
    {
      scope: ["markup.inserted", "meta.diff.header.to-file"],
      settings: { foreground: "#b9c99a" },
    },
    {
      scope: ["markup.deleted", "meta.diff.header.from-file"],
      settings: { foreground: "#d48b96" },
    },
    {
      scope: ["invalid", "invalid.illegal"],
      settings: { foreground: "#e37c7c" },
    },
  ],
};

// Light "warm paper" counterpart, tuned for contrast on --paper / --paper-inset:
// fg #26221c · comments #616a5e italic · keywords #a23c50 · strings #4f6b2c
// numbers/constants #8a5a14 · functions #6f4a1f · types #1f6470
// properties #4a463c · punctuation #6f6a5e · tags rose · attributes #8a5a14
const WECODE_LIGHT_THEME = {
  name: LIGHT_THEME_NAME,
  type: "light" as const,
  colors: {
    "editor.background": "#00000000",
    "editor.foreground": "#26221c",
  },
  tokenColors: [
    {
      scope: ["comment", "punctuation.definition.comment", "string.comment"],
      settings: { foreground: "#616a5e", fontStyle: "italic" },
    },
    {
      scope: [
        "keyword",
        "keyword.control",
        "keyword.declaration",
        "storage.type",
        "storage.modifier",
        "storage.control",
        "keyword.operator.new",
        "keyword.operator.expression",
        "keyword.operator.word",
        "keyword.operator.typeof",
        "keyword.operator.instanceof",
        "keyword.operator.sizeof",
        "keyword.operator.void",
        "keyword.operator.delete",
        "keyword.operator.await",
      ],
      settings: { foreground: "#a23c50" },
    },
    {
      scope: ["string", "string.quoted", "string.template", "punctuation.definition.string"],
      settings: { foreground: "#4f6b2c" },
    },
    {
      scope: [
        "constant.numeric",
        "constant.language",
        "constant.character",
        "constant.other",
        "constant.other.color",
        "constant.other.symbol",
        "support.constant",
      ],
      settings: { foreground: "#8a5a14" },
    },
    {
      scope: [
        "entity.name.function",
        "support.function",
        "variable.function",
        "meta.function-call.generic",
        "entity.name.method",
      ],
      settings: { foreground: "#6f4a1f" },
    },
    {
      scope: [
        "entity.name.type",
        "entity.name.class",
        "entity.name.interface",
        "entity.name.type.alias",
        "entity.name.type.class",
        "entity.name.type.interface",
        "entity.name.type.enum",
        "entity.name.namespace",
        "support.type",
        "support.class",
        "support.type.primitive",
        "entity.other.inherited-class",
      ],
      settings: { foreground: "#1f6470" },
    },
    {
      scope: [
        "variable.other.property",
        "variable.other.object.property",
        "variable.other.readwrite",
        "support.type.property-name",
        "support.type.property-name.json",
        "support.type.property-name.css",
        "meta.object-literal.key",
        "entity.name.label",
      ],
      settings: { foreground: "#4a463c" },
    },
    {
      scope: ["variable.parameter", "variable.other", "variable", "meta.definition.variable"],
      settings: { foreground: "#26221c" },
    },
    {
      scope: ["keyword.operator", "punctuation", "meta.brace", "meta.delimiter"],
      settings: { foreground: "#6f6a5e" },
    },
    {
      scope: ["entity.name.tag", "punctuation.definition.tag.name", "support.class.component"],
      settings: { foreground: "#a23c50" },
    },
    {
      scope: ["entity.other.attribute-name"],
      settings: { foreground: "#8a5a14" },
    },
    {
      scope: ["markup.heading", "entity.name.section", "markup.heading.markdown"],
      settings: { foreground: "#a23c50", fontStyle: "bold" },
    },
    {
      scope: ["markup.bold"],
      settings: { foreground: "#6f4a1f", fontStyle: "bold" },
    },
    {
      scope: ["markup.italic"],
      settings: { fontStyle: "italic" },
    },
    {
      scope: ["markup.inline.raw", "markup.raw", "markup.fenced_code"],
      settings: { foreground: "#4f6b2c" },
    },
    {
      scope: ["markup.underline.link", "string.other.link"],
      settings: { foreground: "#1f6470", fontStyle: "underline" },
    },
    {
      scope: ["markup.inserted", "meta.diff.header.to-file"],
      settings: { foreground: "#3d7344" },
    },
    {
      scope: ["markup.deleted", "meta.diff.header.from-file"],
      settings: { foreground: "#a23c50" },
    },
    {
      scope: ["invalid", "invalid.illegal"],
      settings: { foreground: "#b03030" },
    },
  ],
};

const LANG_ALIASES: Record<string, string> = {
  ts: "typescript",
  typescript: "typescript",
  tsx: "tsx",
  typescriptreact: "tsx",
  "typescript-react": "tsx",
  js: "javascript",
  javascript: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  node: "javascript",
  jsx: "jsx",
  javascriptreact: "jsx",
  "javascript-react": "jsx",
  json: "json",
  jsonc: "json",
  json5: "json",
  css: "css",
  html: "html",
  htm: "html",
  xml: "html",
  svg: "html",
  bash: "shellscript",
  sh: "shellscript",
  shell: "shellscript",
  zsh: "shellscript",
  shellscript: "shellscript",
  console: "shellscript",
  py: "python",
  python: "python",
  python3: "python",
  go: "go",
  golang: "go",
  rust: "rust",
  rs: "rust",
  cpp: "cpp",
  "c++": "cpp",
  cxx: "cpp",
  cc: "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  h: "cpp",
  cppheaders: "cpp",
  c: "c",
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  yaml: "yaml",
  yml: "yaml",
};

/** Maps backend language ids / aliases to a loaded shiki language id (or null). */
export function normalizeLanguage(language: string | null | undefined): string | null {
  if (!language) return null;
  const raw = language
    .trim()
    .toLowerCase()
    .replace(/^language-/, "")
    .replace(/^\./, "")
    .replace(/[\s_]+/g, "-");
  if (!raw) return null;
  const direct = LANG_ALIASES[raw];
  if (direct) return direct;
  const compact = raw.replace(/-/g, "");
  return LANG_ALIASES[compact] ?? null;
}

const MAX_HIGHLIGHT_CHARS = 400_000;
const MAX_CACHE_ENTRIES = 60;

const resultCache = new Map<string, HighlightedLine[]>();
const pendingCache = new Map<string, Promise<HighlightedLine[] | null>>();

function remember(key: string, lines: HighlightedLine[]): void {
  if (resultCache.has(key)) resultCache.delete(key);
  resultCache.set(key, lines);
  while (resultCache.size > MAX_CACHE_ENTRIES) {
    const oldest = resultCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    resultCache.delete(oldest);
  }
}

let highlighterPromise: Promise<HighlighterCore | null> | null = null;

function getHighlighter(): Promise<HighlighterCore | null> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighterCore({
      themes: [WECODE_THEME, WECODE_LIGHT_THEME],
      langs: [
        langTypeScript,
        langTsx,
        langJavaScript,
        langJsx,
        langJson,
        langCss,
        langHtml,
        langShell,
        langPython,
        langGo,
        langRust,
        langCpp,
        langC,
        langMarkdown,
        langYaml,
      ],
      engine: createJavaScriptRegexEngine(),
    }).catch(() => {
      // Allow a later attempt (e.g. transient chunk/engine failure).
      highlighterPromise = null;
      return null;
    });
  }
  return highlighterPromise;
}

function toLines(rawTokens: ThemedTokenLike[][]): HighlightedLine[] {
  return rawTokens.map((line) =>
    line.map((tok) => {
      const style = tok.fontStyle ?? 0;
      const token: HighlightToken = { text: tok.content };
      if (tok.color) token.color = tok.color;
      if ((style & 1) !== 0) token.italic = true;
      if ((style & 2) !== 0) token.bold = true;
      if ((style & 4) !== 0) token.underline = true;
      if ((style & 8) !== 0) token.strikethrough = true;
      return token;
    }),
  );
}

interface ThemedTokenLike {
  content: string;
  color?: string;
  fontStyle?: number;
}

/**
 * Highlights `code` and returns per-line token arrays. Returns null for unknown
 * languages, oversized inputs, or any initialization/highlighting failure.
 * `theme` selects the dark ("wecode-warm") or light ("wecode-paper") palette.
 * Never throws. Cached by theme + language + code (LRU, 60 entries).
 */
export async function getHighlightLines(
  code: string,
  language: string | null | undefined,
  theme: HighlightTheme = "dark",
): Promise<HighlightedLine[] | null> {
  try {
    if (!code || !language) return null;
    if (code.length > MAX_HIGHLIGHT_CHARS) return null;
    const lang = normalizeLanguage(language);
    if (!lang) return null;
    const themeName = theme === "light" ? LIGHT_THEME_NAME : THEME_NAME;

    const key = `${themeName}\0${lang}\0${code}`;
    const cached = resultCache.get(key);
    if (cached) {
      // Refresh LRU order.
      resultCache.delete(key);
      resultCache.set(key, cached);
      return cached;
    }
    const pending = pendingCache.get(key);
    if (pending) return pending;

    const promise = (async (): Promise<HighlightedLine[] | null> => {
      try {
        const hl = await getHighlighter();
        if (!hl) return null;
        const result = hl.codeToTokens(code, { lang, theme: themeName });
        const raw = result?.tokens;
        if (!Array.isArray(raw)) return null;
        const lines = toLines(raw as ThemedTokenLike[][]);
        remember(key, lines);
        return lines;
      } catch {
        return null;
      } finally {
        pendingCache.delete(key);
      }
    })();

    pendingCache.set(key, promise);
    return await promise;
  } catch {
    return null;
  }
}
