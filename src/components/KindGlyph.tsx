import {
  Asterisk,
  Boxes,
  Braces,
  CircleDot,
  Component,
  FileCode,
  FileText,
  Folder,
  Hash,
  List,
  Package,
  SquareFunction,
  Type,
  Variable,
  type LucideIcon,
} from "lucide-react";
import { kindLabel } from "../lib/format";
import { kindTone } from "../lib/kindMeta";
import type { NodeKind } from "../types/wire";

const KIND_ICONS: Record<string, LucideIcon> = {
  file: FileCode,
  class: Boxes,
  interface: Braces,
  enum: List,
  type_alias: Type,
  function: SquareFunction,
  method: Component,
  property: CircleDot,
  field: Hash,
  constant: Asterisk,
  variable: Variable,
  namespace: Package,
  folder: Folder,
};

export type GlyphSize = "xs" | "sm" | "md" | "lg";

interface KindGlyphProps {
  kind: NodeKind | string;
  size?: GlyphSize;
  className?: string;
}

/** Small square badge showing a node-kind glyph, toned by kind family. */
export function KindGlyph({ kind, size = "sm", className }: KindGlyphProps) {
  const Icon = KIND_ICONS[kind] ?? FileText;
  const tone = kind === "folder" ? "file" : kindTone(kind);
  return (
    <span
      className={`kind-glyph kind-glyph--${size} tone-${tone}${className ? ` ${className}` : ""}`}
      title={kindLabel(kind)}
      aria-label={kindLabel(kind)}
    >
      <Icon size="1em" strokeWidth={2} aria-hidden="true" />
    </span>
  );
}
