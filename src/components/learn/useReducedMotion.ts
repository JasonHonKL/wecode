import { useEffect, useState } from "react";

function readReduced(): boolean {
  if (typeof document === "undefined") return false;
  try {
    if (document.documentElement.getAttribute("data-reduce-motion") === "true") return true;
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    }
  } catch {
    // ignore
  }
  return false;
}

/** True when the app's reduce-motion setting (or the OS preference) is active. */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => readReduced());

  useEffect(() => {
    const update = () => setReduced(readReduced());
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-reduce-motion"],
    });
    let mq: MediaQueryList | null = null;
    try {
      if (typeof window.matchMedia === "function") {
        mq = window.matchMedia("(prefers-reduced-motion: reduce)");
        mq.addEventListener?.("change", update);
      }
    } catch {
      mq = null;
    }
    return () => {
      observer.disconnect();
      try {
        mq?.removeEventListener?.("change", update);
      } catch {
        // ignore
      }
    };
  }, []);

  return reduced;
}
