import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

/** Closes a popover/menu on outside pointer down or Escape. */
export function useDismiss(
  open: boolean,
  onDismiss: () => void,
  ref: RefObject<HTMLElement | null>,
): void {
  const cbRef = useRef(onDismiss);
  cbRef.current = onDismiss;
  useEffect(() => {
    if (!open) return;
    const onPointer = (ev: MouseEvent | TouchEvent) => {
      const el = ref.current;
      if (!el) return;
      const target = ev.target;
      if (target instanceof Node && el.contains(target)) return;
      cbRef.current();
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || ev.defaultPrevented) return;
      ev.preventDefault();
      ev.stopPropagation();
      cbRef.current();
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("touchstart", onPointer);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("touchstart", onPointer);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, ref]);
}

/** Traps Tab/Shift+Tab inside a dialog panel. Returns true when the event was handled. */
export function trapTabKey(panel: HTMLElement | null, shiftKey: boolean): boolean {
  if (!panel) return false;
  const nodes = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) =>
      !el.hasAttribute("disabled") &&
      el.getAttribute("aria-hidden") !== "true" &&
      (el.offsetParent !== null || el === document.activeElement),
  );
  if (nodes.length === 0) {
    panel.focus({ preventScroll: true });
    return true;
  }
  const first = nodes[0];
  const last = nodes[nodes.length - 1];
  const active = document.activeElement;
  if (!panel.contains(active) || active === panel) {
    (shiftKey ? last : first).focus();
    return true;
  }
  if (shiftKey && active === first) {
    last.focus();
    return true;
  }
  if (!shiftKey && active === last) {
    first.focus();
    return true;
  }
  return false;
}

/**
 * Focuses a modal's first focusable control on mount, restores focus to the opener on
 * unmount, traps Tab inside the panel, and calls onClose on Escape (unless busy/disabled).
 */
export function useDialogFocus(
  panelRef: RefObject<HTMLElement | null>,
  options: { onClose: () => void; disabled?: boolean; initialFocus?: string },
): void {
  const closeRef = useRef(options.onClose);
  closeRef.current = options.onClose;
  const disabledRef = useRef(Boolean(options.disabled));
  disabledRef.current = Boolean(options.disabled);
  const initialFocusRef = useRef(options.initialFocus);
  initialFocusRef.current = options.initialFocus;

  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = panelRef.current;
    const selector = initialFocusRef.current;
    const first =
      (selector ? panel?.querySelector<HTMLElement>(selector) : null) ??
      panel?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ??
      null;
    (first ?? panel)?.focus({ preventScroll: true });

    const onKeyDown = (ev: KeyboardEvent) => {
      const current = panelRef.current;
      if (!current) return;
      if (ev.key === "Escape") {
        if (ev.defaultPrevented) return;
        ev.preventDefault();
        ev.stopPropagation();
        if (!disabledRef.current) closeRef.current();
        return;
      }
      if (ev.key === "Tab" && trapTabKey(current, ev.shiftKey)) {
        ev.preventDefault();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      if (prev && document.contains(prev)) {
        try {
          prev.focus({ preventScroll: true });
        } catch {
          // ignore focus restoration failures
        }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
