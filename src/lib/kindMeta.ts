// Kind / edge presentation metadata. Colors mirror the CSS variables in src/styles/theme.css.

import type { EdgeKind, NodeKind } from "../types/wire";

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

export const EDGE_COLORS: Record<string, string> = {
  calls: "#d48b96",
  imports: "#6fb8ad",
  exports: "#6fb8ad",
  extends: "#a99be0",
  implements: "#a99be0",
  references: "#8f8c80",
  instantiates: "#d9a85f",
  contains: "#4b483c",
};

export function edgeColor(kind: EdgeKind | string | null | undefined): string {
  return (kind && EDGE_COLORS[kind]) || "#8f8c80";
}

export function edgeLabel(kind: EdgeKind | string): string {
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
