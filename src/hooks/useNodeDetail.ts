import { useCallback, useEffect, useRef, useState } from "react";
import { getNode } from "../lib/ipc";
import { cacheNodeDetail, getCachedNodeDetail } from "../lib/caches";
import { errMsg } from "../lib/format";
import type { NodeDetail } from "../types/wire";

interface InternalState {
  id: string | null;
  detail: NodeDetail | null;
  loading: boolean;
  error: string | null;
}

export interface NodeDetailState {
  detail: NodeDetail | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

/** Fetches a NodeDetail with a module-level cache; safe across stale responses. */
export function useNodeDetail(id: string | null): NodeDetailState {
  const [nonce, setNonce] = useState(0);
  const [state, setState] = useState<InternalState>(() => {
    const cached = id ? getCachedNodeDetail(id) : undefined;
    return { id, detail: cached ?? null, loading: Boolean(id) && !cached, error: null };
  });
  const seqRef = useRef(0);

  useEffect(() => {
    const seq = ++seqRef.current;
    if (!id) {
      setState({ id: null, detail: null, loading: false, error: null });
      return;
    }
    const cached = getCachedNodeDetail(id);
    if (cached && nonce === 0) {
      setState({ id, detail: cached, loading: false, error: null });
      return;
    }
    setState((prev) => ({
      id,
      detail: cached ?? (prev.id === id ? prev.detail : null),
      loading: true,
      error: null,
    }));
    getNode(id)
      .then((detail) => {
        if (seqRef.current !== seq) return;
        cacheNodeDetail(detail);
        setState({ id, detail, loading: false, error: null });
      })
      .catch((e) => {
        if (seqRef.current !== seq) return;
        setState((prev) => ({
          id,
          detail: prev.id === id ? prev.detail : null,
          loading: false,
          error: errMsg(e),
        }));
      });
  }, [id, nonce]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);

  if (state.id !== id) {
    // id changed this render; read cache synchronously so we never flash the previous node.
    const cached = id ? getCachedNodeDetail(id) : undefined;
    return { detail: cached ?? null, loading: Boolean(id) && !cached, error: null, reload };
  }
  return { detail: state.detail, loading: state.loading, error: state.error, reload };
}
