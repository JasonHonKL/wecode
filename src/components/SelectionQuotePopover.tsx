import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { MessageSquareQuote } from "lucide-react";
import { normalizeQuoteText } from "../lib/askQuotes";
import { useI18n } from "../i18n";

const DEBOUNCE_MS = 120;
const MARGIN = 8;
const ESTIMATED_HALF_W = 88;
const ESTIMATED_H = 30;
const GAP = 8;

interface SelectionQuotePopoverProps {
  /** The quotable content container (marked with `data-quotable`). */
  containerRef: RefObject<HTMLElement | null>;
  onAskAboutQuote: (quote: string) => void;
  /** Set false when the panel is hidden (e.g. another inspector tab is active). */
  enabled?: boolean;
}

interface PlacedQuote {
  quote: string;
  left: number;
  top: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function readSelection(container: HTMLElement): PlacedQuote | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!range || range.collapsed) return null;

  const common = range.commonAncestorContainer;
  const commonEl =
    common.nodeType === Node.ELEMENT_NODE
      ? (common as Element)
      : common.parentElement;
  if (!commonEl) return null;
  const quotable = commonEl.closest("[data-quotable]");
  if (!quotable || !container.contains(quotable)) return null;

  const quote = normalizeQuoteText(range.toString());
  if (!quote) return null;

  const bounds = range.getBoundingClientRect();
  if (!bounds || (bounds.width === 0 && bounds.height === 0)) return null;
  if (
    bounds.bottom < 0 ||
    bounds.top > window.innerHeight ||
    bounds.right < 0 ||
    bounds.left > window.innerWidth
  ) {
    return null;
  }

  const rects = Array.from(range.getClientRects()).filter(
    (r) => r.width > 0 || r.height > 0,
  );
  const last = rects.length > 0 ? rects[rects.length - 1] : bounds;

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const maxX = Math.max(MARGIN + ESTIMATED_HALF_W, vw - MARGIN - ESTIMATED_HALF_W);
  const left = clamp(last.right, MARGIN + ESTIMATED_HALF_W, maxX);

  let top = last.bottom + GAP;
  if (top + ESTIMATED_H + MARGIN > vh) {
    top = last.top - GAP - ESTIMATED_H;
  }
  top = clamp(top, MARGIN, Math.max(MARGIN, vh - ESTIMATED_H - MARGIN));

  return { quote, left, top };
}

/**
 * Small floating "Ask about this" action near a text selection inside the Brief.
 * Positioned with `position: fixed` through a body portal so scrolling containers
 * and overflow clipping never cut it off.
 */
export function SelectionQuotePopover({
  containerRef,
  onAskAboutQuote,
  enabled = true,
}: SelectionQuotePopoverProps) {
  const { t } = useI18n();
  const [popover, setPopover] = useState<PlacedQuote | null>(null);
  const popoverRef = useRef<PlacedQuote | null>(null);
  popoverRef.current = popover;
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const ignoreNextMouseUpRef = useRef(false);
  const callbackRef = useRef(onAskAboutQuote);
  callbackRef.current = onAskAboutQuote;

  useEffect(() => {
    if (enabled) return;
    setPopover(null);
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;

    const clearTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const evaluate = () => {
      const container = containerRef.current;
      if (!container) {
        setPopover(null);
        return;
      }
      const next = readSelection(container);
      setPopover((prev) => {
        if (!next) return null;
        if (
          prev &&
          prev.quote === next.quote &&
          prev.left === next.left &&
          prev.top === next.top
        ) {
          return prev;
        }
        return next;
      });
    };

    const schedule = () => {
      clearTimer();
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        evaluate();
      }, DEBOUNCE_MS);
    };

    const onMouseUp = () => {
      if (ignoreNextMouseUpRef.current) {
        ignoreNextMouseUpRef.current = false;
        return;
      }
      schedule();
    };
    const onKeyUp = () => schedule();
    const onSelectionChange = () => schedule();

    const onMouseDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (target && buttonRef.current && buttonRef.current.contains(target)) return;
      ignoreNextMouseUpRef.current = true;
      const container = containerRef.current;
      if (target && container && container.contains(target)) {
        ignoreNextMouseUpRef.current = false;
      }
      clearTimer();
      setPopover(null);
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      if (!popoverRef.current) return;
      clearTimer();
      setPopover(null);
      window.getSelection()?.removeAllRanges();
    };

    const onScroll = () => {
      if (!popoverRef.current) return;
      evaluate();
    };

    const onResize = () => {
      clearTimer();
      setPopover(null);
    };

    document.addEventListener("mouseup", onMouseUp);
    document.addEventListener("keyup", onKeyUp);
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);

    return () => {
      clearTimer();
      document.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("keyup", onKeyUp);
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [enabled, containerRef]);

  const pickQuote = useCallback(() => {
    const current = popoverRef.current;
    if (!current) return;
    setPopover(null);
    window.getSelection()?.removeAllRanges();
    callbackRef.current(current.quote);
  }, []);

  if (!popover) return null;

  return createPortal(
    <button
      ref={buttonRef}
      type="button"
      className="quote-popover-btn"
      style={{ left: popover.left, top: popover.top }}
      onMouseDown={(e) => e.preventDefault()}
      onClick={pickQuote}
      title={t("Quote this in a follow-up")}
      aria-label={t("Ask about this")}
    >
      <MessageSquareQuote size={13} aria-hidden="true" />
      <span>{t("Ask about this")}</span>
    </button>,
    document.body,
  );
}
