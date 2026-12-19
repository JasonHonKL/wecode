// Lightweight token types + style mapping (no shiki imports, so components can
// use these without pulling the highlighter bundle until it's actually needed).

export interface HighlightToken {
  text: string;
  color?: string;
  italic?: boolean;
  bold?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
}

export type HighlightedLine = HighlightToken[];

/** Inline style object compatible with React's `style` prop. */
export interface HighlightTokenStyle {
  color?: string;
  fontStyle?: "italic";
  fontWeight?: 600;
  textDecoration?: string;
}

export function tokenStyle(tok: HighlightToken): HighlightTokenStyle | undefined {
  const style: HighlightTokenStyle = {};
  if (tok.color) style.color = tok.color;
  if (tok.italic) style.fontStyle = "italic";
  if (tok.bold) style.fontWeight = 600;
  const deco: string[] = [];
  if (tok.underline) deco.push("underline");
  if (tok.strikethrough) deco.push("line-through");
  if (deco.length) style.textDecoration = deco.join(" ");
  return Object.keys(style).length > 0 ? style : undefined;
}
