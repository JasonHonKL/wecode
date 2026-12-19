// Kind / edge presentation metadata. Colors mirror the CSS variables in src/styles/theme.css.

import type { EdgeKind, NodeKind } from "../types/wire";
import { t } from "../i18n";

export type KindTone = "file" | "type" | "callable" | "data";

const TONES: Record<string, KindTone> = {
  file: "file",
  namespace: "file",
  class: "type",
  interface: "type",
  enum: "type",
  type_alias: "type",
  function: "callable",
  method: "callable",
  property: "data",
  field: "data",
  constant: "data",
  variable: "data",
};

export function kindTone(kind: NodeKind | string): KindTone {
  return TONES[kind] ?? "file";
}

export const KIND_ORDER: NodeKind[] = [
  "function",
  "method",
  "class",
  "interface",
  "type_alias",
  "enum",
  "constant",
  "variable",
  "property",
  "field",
  "namespace",
  "file",
];

/** Theme-aware CSS variables (defined in src/styles/theme.css for dark + light). */
export const EDGE_COLORS: Record<string, string> = {
  calls: "var(--edge-calls)",
  imports: "var(--edge-imports)",
  exports: "var(--edge-exports)",
  extends: "var(--edge-extends)",
  implements: "var(--edge-implements)",
  references: "var(--edge-references)",
  instantiates: "var(--edge-instantiates)",
  contains: "var(--edge-contains)",
};

export function edgeColor(kind: EdgeKind | string | null | undefined): string {
  return (kind && EDGE_COLORS[kind]) || "var(--edge-references)";
}

const EDGE_LABELS: Record<string, string> = {
  calls: "calls",
  imports: "imports",
  exports: "exports",
  extends: "extends",
  implements: "implements",
  references: "references",
  instantiates: "instantiates",
  contains: "contains",
};

export function edgeLabel(kind: EdgeKind | string): string {
  const label = EDGE_LABELS[kind];
  if (label) return t(label);
  return String(kind).replace(/_/g, " ");
}

const EDGE_PRIORITY: Record<string, number> = {
  calls: 0,
  instantiates: 1,
  extends: 2,
  implements: 2,
  imports: 3,
  exports: 4,
  references: 5,
  contains: 9,
};

export function edgePriority(kind: EdgeKind | string): number {
  return EDGE_PRIORITY[kind] ?? 6;
}

export const EDGE_LEGEND: { kind: EdgeKind; label: string }[] = [
  { kind: "calls", label: "calls" },
  { kind: "imports", label: "imports" },
  { kind: "extends", label: "extends / implements" },
  { kind: "instantiates", label: "instantiates" },
  { kind: "references", label: "references" },
];
