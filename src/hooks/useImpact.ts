import { useCallback, useEffect, useState } from "react";
import { getImpact } from "../lib/ipc";
import { errMsg } from "../lib/format";
import type { ImpactResult } from "../types/wire";

interface ImpactState {
  key: string;
  data: ImpactResult | null;
  loading: boolean;
  error: string | null;
}

export interface ImpactStateResult {
  data: ImpactResult | null;
  loading: boolean;
  error: string | null;
  retry: () => void;
}

/** Fetches a depth-2 impact subgraph for a focus node when enabled. */
export function useImpact(
  rootId: string | null,
  direction: "incoming" | "outgoing",
  enabled: boolean,
): ImpactStateResult {
  const key = `${rootId ?? ""}|${direction}`;
  const [nonce, setNonce] = useState(0);
  const [state, setState] = useState<ImpactState>({ key: "", data: null, loading: false, error: null });

  useEffect(() => {
    if (!rootId || !enabled) return;
    let alive = true;
    setState((prev) => ({
      key,
      data: prev.key === key ? prev.data : null,
      loading: true,
      error: null,
    }));
    getImpact(rootId, 2, direction)
      .then((result) => {
        if (!alive) return;
        setState({ key, data: result ?? null, loading: false, error: null });
      })
      .catch((e) => {
        if (!alive) return;
        setState({ key, data: null, loading: false, error: errMsg(e) });
      });
    return () => {
      alive = false;
    };
  }, [rootId, direction, enabled, key, nonce]);

  const active = Boolean(rootId) && enabled;
  const current = state.key === key ? state : null;
  const retry = useCallback(() => setNonce((n) => n + 1), []);

  if (!active) return { data: null, loading: false, error: null, retry };
  return {
    data: current?.data ?? null,
    loading: current ? current.loading : true,
    error: current?.error ?? null,
    retry,
  };
}
