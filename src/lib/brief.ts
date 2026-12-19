import type { Brief, BriefInput, Citation } from "../types/wire";

/** Defensive normalization of a Brief payload coming from the backend / cache. */
export function normalizeBrief(payload: unknown): Brief {
  const p = (payload && typeof payload === "object" ? payload : {}) as Partial<Brief>;
  const arr = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
  const confidence: Brief["confidence"] =
    p.confidence === "high" || p.confidence === "medium" || p.confidence === "low"
      ? p.confidence
      : "low";
  return {
    purpose: typeof p.purpose === "string" ? p.purpose : "",
    inputs: arr<BriefInput>(p.inputs)
      .filter((i) => i && typeof i === "object")
      .map((i) => ({
        name: String(i.name ?? ""),
        meaning: String(i.meaning ?? ""),
        source: typeof i.source === "string" ? i.source : null,
      })),
    outputs: typeof p.outputs === "string" ? p.outputs : "",
    sideEffects: arr<unknown>(p.sideEffects).filter(
      (s): s is string => typeof s === "string" && s.trim().length > 0,
    ),
    steps: arr<unknown>(p.steps).filter(
      (s): s is string => typeof s === "string" && s.trim().length > 0,
    ),
    caveats: arr<unknown>(p.caveats).filter(
      (s): s is string => typeof s === "string" && s.trim().length > 0,
    ),
    citations: arr<Citation>(p.citations).filter((c) => c && typeof c === "object"),
    confidence,
  };
}
