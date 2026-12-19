// UI-only types (not part of the backend wire contract).

export type ViewId = "graph" | "symbol" | "map" | "flow" | "entries" | "review" | "rules";

export type Selection = { kind: "node"; id: string } | { kind: "folder"; path: string };

export type ToastKind = "error" | "info" | "success";

export interface ToastItem {
  id: number;
  kind: ToastKind;
  message: string;
}
