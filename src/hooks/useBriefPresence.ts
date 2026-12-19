import { useEffect, useMemo, useReducer } from "react";
import { getAnnotation } from "../lib/ipc";
import { getBriefPresence, setBriefPresence } from "../lib/caches";

/**
 * Returns which node ids already have a cached annotation. Uncached ids are checked once
 * (results are memoized module-level and cleared on reindex).
 */
export function useBriefPresence(ids: string[]): Record<string, boolean> {
  const [version, bump] = useReducer((x: number) => x + 1, 0);
  const idsKey = ids.join("|");

  useEffect(() => {
    let alive = true;
    const missing = ids.filter((id) => getBriefPresence(id) === undefined);
    if (missing.length === 0) return;
    void Promise.all(
      missing.map(async (id) => {
        try {
          const rec = await getAnnotation("node", id);
          if (alive) setBriefPresence(id, rec != null);
        } catch {
          // Ignore: badge is best-effort.
        }
      }),
    ).then(() => {
      if (alive) bump();
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey]);

  return useMemo(() => {
    const out: Record<string, boolean> = {};
    for (const id of ids) out[id] = getBriefPresence(id) === true;
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey, version]);
}
