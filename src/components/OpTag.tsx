import type { SymbolOpType } from "../lib/agentWorkspace";

/** Shared + Add / ~ Edit / − Del pill used by the plan map and the agent panel. */
export function OpTag({ op }: { op: SymbolOpType }) {
  if (op === "add") return <span className="tac-op-tag is-add">+ Add</span>;
  if (op === "delete") return <span className="tac-op-tag is-del">− Del</span>;
  return <span className="tac-op-tag is-mod">~ Edit</span>;
}
