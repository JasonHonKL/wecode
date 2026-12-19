import { useCallback, useEffect, useRef, useState } from "react";
import { getMap } from "../lib/ipc";
import { errMsg } from "../lib/format";
import type { MapPayload } from "../types/wire";

export interface MapState {
  map: MapPayload | null;
  loading: boolean;
  error: string | null;
  depth: number;
  setDepth: (depth: number) => void;
  reload: () => void;
}

/** Loads the module map for the active project key (null when no indexed project is open). */
export function useMap(projectKey: string | null, initialDepth = 2): MapState {
  const [depth, setDepthState] = useState(initialDepth);
  const [map, setMap] = useState<MapPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const seq = useRef(0);

  useEffect(() => {
    const s = ++seq.current;
    if (!projectKey) {
      setMap(null);
      setLoading(false);
      setError(null);
      return;
    }
    setLoading(true);
    setError(null);
    getMap(depth)
      .then((payload) => {
        if (seq.current !== s) return;
        setMap(payload ?? null);
        setLoading(false);
      })
      .catch((e) => {
        if (seq.current !== s) return;
        setError(errMsg(e));
        setLoading(false);
      });
  }, [projectKey, depth, nonce]);

  const setDepth = useCallback((d: number) => {
    setDepthState(Math.min(3, Math.max(1, Math.round(d))));
  }, []);
  const reload = useCallback(() => setNonce((n) => n + 1), []);

  return { map, loading, error, depth, setDepth, reload };
}
