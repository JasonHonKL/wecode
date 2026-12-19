// Layout thresholds + persisted rail preferences for the Symbol (code) view.
// Pure helpers shared by SymbolView and its rails; kept free of React.

export type RailSide = "left" | "right";

/** Container width (px) at/above which callers & callees sit as side columns. Below it they float as overlay drawers. */
export const SYMBOL_WIDE_MIN = 1060;
/** Below this width the toolbar shortens rail toggle labels ("Callees" instead of "Callees & refs"). */
export const SYMBOL_COMPACT_MAX = 820;
/** Below this width rail toggles drop their text labels (icon + count only). */
export const SYMBOL_TINY_MAX = 600;
/** Below this width the toolbar wraps into compact rows (very narrow code column, e.g. both shell panels open). */
export const SYMBOL_MICRO_MAX = 320;

export const RAIL_LEFT_STORAGE_KEY = "wecode.symbol.railLeft";
export const RAIL_RIGHT_STORAGE_KEY = "wecode.symbol.railRight";

/** Container outline: expanded by default up to this many member chips (fewer when compact). */
export const OUTLINE_EXPANDED_CHIPS = 10;
export const OUTLINE_COMPACT_CHIPS = 6;
/** Member index: expanded by default only when there are at most this many members. */
export const MEMBERS_EXPANDED_MAX = 8;

export interface SymbolWidthTier {
  /** Rails collapse by default and open as overlay drawers over the code. */
  narrow: boolean;
  /** Short toolbar labels, denser controls, earlier outline collapse. */
  compact: boolean;
  /** Icon + count only rail toggles; smallest paddings. */
  tiny: boolean;
  /** Ultra-narrow column: toolbar wraps into rows so no control is ever clipped. */
  micro: boolean;
}

/**
 * Classifies the SymbolView container width. Width 0 means "not measured yet" and
 * is treated as roomy so the first render doesn't flash a collapsed layout on desktop.
 */
export function symbolWidthTier(width: number): SymbolWidthTier {
  if (!(width > 0)) return { narrow: false, compact: false, tiny: false, micro: false };
  return {
    narrow: width < SYMBOL_WIDE_MIN,
    compact: width < SYMBOL_COMPACT_MAX,
    tiny: width < SYMBOL_TINY_MAX,
    micro: width < SYMBOL_MICRO_MAX,
  };
}

export function railStorageKey(side: RailSide): string {
  return side === "left" ? RAIL_LEFT_STORAGE_KEY : RAIL_RIGHT_STORAGE_KEY;
}

/**
 * Reads the user's explicit rail pin: true = open, false = closed, null = never pinned
 * (auto: open on wide layouts, closed on narrow layouts).
 */
export function readRailPin(side: RailSide): boolean | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.localStorage.getItem(railStorageKey(side));
    return raw === "1" ? true : raw === "0" ? false : null;
  } catch {
    return null;
  }
}

/** Persists an explicit toggle as "1"/"0". */
export function writeRailPin(side: RailSide, open: boolean): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(railStorageKey(side), open ? "1" : "0");
  } catch {
    // Storage can be unavailable — the in-memory pin still works for this session.
  }
}

/** Explicit pin wins; otherwise rails are open only on wide layouts. */
export function isRailOpen(pin: boolean | null, narrow: boolean): boolean {
  return pin ?? !narrow;
}
