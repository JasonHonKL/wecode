import { useCallback, useState } from "react";
import type { Selection } from "../types/ui";

interface HistoryState {
  entries: Selection[];
  index: number;
  current: Selection | null;
}

export function sameSelection(a: Selection | null, b: Selection | null): boolean {
  if (!a || !b) return a === b;
  if (a.kind === "node" && b.kind === "node") return a.id === b.id;
  if (a.kind === "folder" && b.kind === "folder") return a.path === b.path;
  return false;
}

export interface SelectionHistory {
  selection: Selection | null;
  select: (sel: Selection) => void;
  close: () => void;
  back: () => void;
  forward: () => void;
  reset: () => void;
  canBack: boolean;
  canForward: boolean;
}

const MAX_ENTRIES = 120;

export function useSelectionHistory(): SelectionHistory {
  const [state, setState] = useState<HistoryState>({ entries: [], index: -1, current: null });

  const select = useCallback((sel: Selection) => {
    setState((prev) => {
      if (sameSelection(prev.current, sel)) return prev;
      const at = prev.index >= 0 ? prev.entries[prev.index] : null;
      if (sameSelection(at, sel)) return { ...prev, current: sel };
      const truncated = prev.entries.slice(0, prev.index + 1);
      truncated.push(sel);
      const entries = truncated.length > MAX_ENTRIES ? truncated.slice(truncated.length - MAX_ENTRIES) : truncated;
      return { entries, index: entries.length - 1, current: sel };
    });
  }, []);

  const close = useCallback(() => {
    setState((prev) => (prev.current === null ? prev : { ...prev, current: null }));
  }, []);

  const back = useCallback(() => {
    setState((prev) => {
      if (prev.index <= 0) return prev;
      const index = prev.index - 1;
      return { ...prev, index, current: prev.entries[index] };
    });
  }, []);

  const forward = useCallback(() => {
    setState((prev) => {
      if (prev.index < 0 || prev.index >= prev.entries.length - 1) return prev;
      const index = prev.index + 1;
      return { ...prev, index, current: prev.entries[index] };
    });
  }, []);

  const reset = useCallback(() => {
    setState({ entries: [], index: -1, current: null });
  }, []);

  return {
    selection: state.current,
    select,
    close,
    back,
    forward,
    reset,
    canBack: state.index > 0,
    canForward: state.index >= 0 && state.index < state.entries.length - 1,
  };
}
