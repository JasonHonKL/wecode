import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BookOpenText,
  ExternalLink,
  Globe2,
  LoaderCircle,
  Monitor,
  RefreshCw,
  RotateCw,
  X,
} from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useI18n } from "../../i18n";
import { errMsg } from "../../lib/format";
import { getHarnessPlugin, getHarnessPlugins, type HarnessPlugin } from "../../lib/harnessPlugins";
import {
  clearHarnessError,
  closeHarness,
  getHarnessSnapshot,
  harnessBack,
  harnessForward,
  harnessMarkError,
  harnessMarkReady,
  harnessMarkUnavailable,
  harnessReload,
  navigateHarness,
  openHarnessUrl,
  retryHarness,
  setHarnessPlugin,
  showHarnessStart,
  useHarness,
} from "../../lib/harnessStore";
import { harnessClose, harnessNavigate, harnessOpen, harnessSetBounds } from "../../lib/ipc";
import { useResizablePanel } from "../../hooks/useResizablePanel";
import { PanelResizeHandle } from "../PanelResizeHandle";

/** Elements that paint above the drawer in DOM; the native webview must yield to these. */
const OCCLUDER_SELECTOR = [
  '[role="dialog"][aria-modal="true"]',
  '[aria-modal="true"]',
  "[data-harness-occluder]",
  ".settings-modal-backdrop",
  ".palette-backdrop",
  ".review-preview-backdrop",
  ".review-wiz-backdrop",
  ".review-full",
].join(", ");

function isOccluded(): boolean {
  if (typeof document === "undefined") return false;
  const els = document.querySelectorAll<HTMLElement>(OCCLUDER_SELECTOR);
  for (const el of els) {
    if (el.closest(".harness-drawer")) continue;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") continue;
    const rect = el.getBoundingClientRect();
    if (rect.width > 1 && rect.height > 1) return true;
  }
  return false;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

interface StartPageProps {
  plugin: HarnessPlugin;
  plugins: HarnessPlugin[];
  onSelectPlugin: (id: string) => void;
  onOpenUrl: (url: string) => void;
  onOpenExternal: (url: string) => void;
}

function HarnessStartPage({
  plugin,
  plugins,
  onSelectPlugin,
  onOpenUrl,
  onOpenExternal,
}: StartPageProps) {
  const { t } = useI18n();
  const PluginIcon = plugin.icon;
  return (
    <div className="harness-start">
      <div className="harness-start-head">
        <div className="harness-plugin-tabs" role="tablist" aria-label={t("Harness plugins")}>
          {plugins.map((entry) => {
            const Icon = entry.icon;
            const active = entry.id === plugin.id;
            return (
              <button
                key={entry.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`harness-plugin-tab${active ? " is-active" : ""}`}
                onClick={() => onSelectPlugin(entry.id)}
              >
                <Icon size={14} aria-hidden="true" />
                <span>{t(entry.title)}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="harness-start-intro">
        <span className="harness-start-icon" aria-hidden="true">
          <PluginIcon size={20} />
        </span>
        <div className="harness-start-copy">
          <h2 className="harness-start-title">{t(plugin.title)}</h2>
          <p className="harness-start-desc">{t(plugin.description)}</p>
        </div>
      </div>

      {plugin.kind === "web" ? (
        <p className="harness-start-hint">
          {t(
            "Type any URL above or pick a shortcut. Pages open inside this panel in the desktop app.",
          )}
        </p>
      ) : (
        <p className="harness-start-hint">
          {t("Pick a guide to open inside the panel. Pages open in the desktop app.")}
        </p>
      )}

      {plugin.kind === "web" && plugin.links ? (
        <div className="harness-link-grid">
          {plugin.links.map((link) => (
            <button
              key={link.url}
              type="button"
              className="harness-link-card"
              onClick={() => onOpenUrl(link.url)}
              title={link.url}
            >
              <span className="harness-link-card-icon" aria-hidden="true">
                <Globe2 size={15} />
              </span>
              <span className="harness-link-card-main">
                <span className="harness-link-title">{t(link.title)}</span>
                <span className="harness-link-host">{link.hint ?? hostOf(link.url)}</span>
              </span>
            </button>
          ))}
        </div>
      ) : null}

      {plugin.links && plugin.kind === "links" ? (
        <ul className="harness-link-list">
          {plugin.links.map((link) => (
            <li key={link.url}>
              <div className="harness-link-row">
                <button
                  type="button"
                  className="harness-link-row-main"
                  onClick={() => onOpenUrl(link.url)}
                  title={link.url}
                >
                  <span className="harness-link-row-icon" aria-hidden="true">
                    <BookOpenText size={15} />
                  </span>
                  <span className="harness-link-row-copy">
                    <span className="harness-link-title">{t(link.title)}</span>
                    {link.hint ? <span className="harness-link-hint">{t(link.hint)}</span> : null}
                  </span>
                  <span className="harness-link-host">{hostOf(link.url)}</span>
                  <ExternalLink size={12} className="harness-link-ext" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="harness-icon-btn harness-link-open-ext"
                  onClick={() => onOpenExternal(link.url)}
                  title={t("Open in browser")}
                  aria-label={`${t("Open in browser")}: ${t(link.title)}`}
                >
                  <ExternalLink size={13} aria-hidden="true" />
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** Right-side Harness drawer: plugin start pages + native embedded webview host. */
export function HarnessPanel() {
  const { t } = useI18n();
  const state = useHarness();
  const { width, dragging, handleProps } = useResizablePanel({
    storageKey: "wecode.harnessWidth",
    defaultWidth: 460,
    min: 360,
    max: 680,
    edge: "left",
    label: t("Resize harness panel"),
  });

  const plugins = useMemo(() => getHarnessPlugins(), []);
  const activePlugin = getHarnessPlugin(state.pluginId) ?? plugins[0];

  const hostRef = useRef<HTMLDivElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const webviewLiveRef = useRef(false);
  const webviewAttemptedRef = useRef(false);
  const lastBoundsRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null);
  const rafRef = useRef<number | null>(null);

  const [address, setAddress] = useState(state.url ?? "");

  useEffect(() => {
    setAddress(state.url ?? "");
  }, [state.url]);

  const openExternal = useCallback(async (url: string | null) => {
    if (!url) return;
    try {
      await openUrl(url);
    } catch {
      try {
        window.open(url, "_blank", "noopener,noreferrer");
      } catch {
        // Opening externally is best-effort in browser previews.
      }
    }
  }, []);

  const pushBounds = useCallback(() => {
    const cur = getHarnessSnapshot();
    if (!cur.open || !cur.url || !webviewLiveRef.current) return;
    const el = hostRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    let bounds: { x: number; y: number; w: number; h: number };
    if (rect.width < 1 || rect.height < 1 || isOccluded()) {
      bounds = { x: -10000, y: -10000, w: 1, h: 1 };
    } else {
      bounds = {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
      };
    }
    const prev = lastBoundsRef.current;
    if (
      prev &&
      prev.x === bounds.x &&
      prev.y === bounds.y &&
      prev.w === bounds.w &&
      prev.h === bounds.h
    ) {
      return;
    }
    lastBoundsRef.current = bounds;
    harnessSetBounds(bounds.x, bounds.y, bounds.w, bounds.h).catch(() => {
      // Bounds updates are best-effort; real errors are surfaced from open/navigate.
    });
  }, []);

  const scheduleBounds = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      pushBounds();
    });
  }, [pushBounds]);

  /* ------------------------- webview lifecycle (IPC) ------------------------ */

  useEffect(() => {
    if (!state.open) return;
    const url = state.url;
    if (!url) {
      if (webviewLiveRef.current || webviewAttemptedRef.current) {
        webviewLiveRef.current = false;
        webviewAttemptedRef.current = false;
        lastBoundsRef.current = null;
        void harnessClose().catch(() => {});
      }
      return;
    }
    if (state.unavailable) return;
    const el = hostRef.current;
    if (!el) return;
    let cancelled = false;
    const rect = el.getBoundingClientRect();
    const occluded = isOccluded();
    const bounds =
      rect.width < 1 || rect.height < 1 || occluded
        ? {
            x: -10000,
            y: -10000,
            w: Math.max(1, Math.round(rect.width || 1)),
            h: Math.max(1, Math.round(rect.height || 1)),
          }
        : {
            x: Math.round(rect.left),
            y: Math.round(rect.top),
            w: Math.round(rect.width),
            h: Math.round(rect.height),
          };
    lastBoundsRef.current = bounds;

    if (!webviewLiveRef.current) {
      webviewAttemptedRef.current = true;
      harnessOpen(url, bounds.x, bounds.y, bounds.w, bounds.h)
        .then(() => {
          if (cancelled) return;
          webviewLiveRef.current = true;
          harnessMarkReady();
          scheduleBounds();
        })
        .catch((e) => {
          if (cancelled) return;
          webviewLiveRef.current = false;
          harnessMarkUnavailable(errMsg(e));
        });
    } else {
      harnessNavigate(url)
        .then(() => {
          if (cancelled) return;
          harnessMarkReady();
          scheduleBounds();
        })
        .catch((e) => {
          if (cancelled) return;
          harnessMarkError(errMsg(e));
        });
    }
    return () => {
      cancelled = true;
    };
  }, [state.open, state.url, state.unavailable, state.attempt, scheduleBounds]);

  // Close the native webview when the drawer closes.
  useEffect(() => {
    if (state.open) return;
    if (webviewLiveRef.current || webviewAttemptedRef.current) {
      webviewLiveRef.current = false;
      webviewAttemptedRef.current = false;
      lastBoundsRef.current = null;
      void harnessClose().catch(() => {});
    }
  }, [state.open]);

  // Always clean up on unmount.
  useEffect(
    () => () => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
      if (webviewLiveRef.current || webviewAttemptedRef.current) {
        webviewLiveRef.current = false;
        webviewAttemptedRef.current = false;
        void harnessClose().catch(() => {});
      }
    },
    [],
  );

  // Keep native webview bounds in sync with the host rect; suspend when occluded.
  useEffect(() => {
    if (!state.open || !state.url || state.unavailable) return;
    const el = hostRef.current;
    if (!el) return;
    scheduleBounds();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => scheduleBounds());
      observer.observe(el);
    }
    const mo = new MutationObserver(() => scheduleBounds());
    mo.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style", "hidden", "open", "aria-hidden"],
    });
    window.addEventListener("resize", scheduleBounds);
    return () => {
      observer?.disconnect();
      mo.disconnect();
      window.removeEventListener("resize", scheduleBounds);
    };
  }, [state.open, state.url, state.unavailable, state.attempt, width, scheduleBounds]);

  // Escape closes the drawer first when no higher modal is open.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (!getHarnessSnapshot().open) return;
      if (isOccluded()) return;
      e.preventDefault();
      closeHarness();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  if (!state.open) return null;

  const ActiveIcon = activePlugin?.icon ?? Globe2;
  const submitAddress = (e: React.FormEvent) => {
    e.preventDefault();
    if (navigateHarness(address)) {
      urlInputRef.current?.blur();
    }
  };

  return (
    <aside
      className={`harness-drawer${dragging ? " is-dragging" : ""}`}
      style={{ width }}
      aria-label={t("Harness")}
      aria-busy={state.loading}
    >
      <PanelResizeHandle edge="left" dragging={dragging} {...handleProps} />

      <header className="harness-head">
        <button
          type="button"
          className="harness-plugin-chip"
          onClick={() => {
            if (state.url) showHarnessStart();
            else urlInputRef.current?.focus();
          }}
          title={
            state.url
              ? t("Show plugin start page")
              : `${t(activePlugin?.title ?? "Harness")} — ${t("Harness")}`
          }
          aria-label={
            state.url
              ? `${t(activePlugin?.title ?? "Harness")} — ${t("Show plugin start page")}`
              : t("Harness")
          }
        >
          <ActiveIcon size={14} aria-hidden="true" />
          <span className="harness-plugin-chip-label">
            {t(activePlugin?.title ?? "Harness")}
          </span>
        </button>

        <div className="harness-nav" role="group" aria-label={t("Web view navigation")}>
          <button
            type="button"
            className="harness-icon-btn"
            onClick={harnessBack}
            disabled={!state.url || state.unavailable}
            title={t("Back")}
            aria-label={t("Back")}
          >
            <ArrowLeft size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="harness-icon-btn"
            onClick={harnessForward}
            disabled={!state.url || state.unavailable}
            title={t("Forward")}
            aria-label={t("Forward")}
          >
            <ArrowRight size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="harness-icon-btn"
            onClick={harnessReload}
            disabled={!state.url || state.unavailable}
            title={t("Reload")}
            aria-label={t("Reload")}
          >
            <RotateCw size={13} aria-hidden="true" />
          </button>
        </div>

        <form className="harness-url-form" onSubmit={submitAddress}>
          <input
            ref={urlInputRef}
            className="harness-url-input"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder={t("Enter a URL (docs, GitHub, any site)…")}
            aria-label={t("URL")}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
          />
        </form>

        <div className="harness-head-actions">
          <button
            type="button"
            className="harness-icon-btn"
            onClick={() => void openExternal(state.url)}
            disabled={!state.url}
            title={t("Open in browser")}
            aria-label={t("Open in browser")}
          >
            <ExternalLink size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="harness-icon-btn harness-close-btn"
            onClick={closeHarness}
            title={t("Close harness panel")}
            aria-label={t("Close harness panel")}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        {state.loading ? <span className="harness-progress" aria-hidden="true" /> : null}
      </header>

      {state.error ? (
        <div className="harness-banner" role="alert">
          <AlertTriangle size={14} className="harness-banner-icon" aria-hidden="true" />
          <span className="harness-banner-text">{t(state.error)}</span>
          {state.url ? (
            <button
              type="button"
              className="link-btn"
              onClick={() => void openExternal(state.url)}
            >
              {t("Open in browser")}
            </button>
          ) : null}
          {state.url ? (
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                clearHarnessError();
                retryHarness();
              }}
            >
              {t("Retry")}
            </button>
          ) : null}
          <button type="button" className="link-btn" onClick={clearHarnessError}>
            {t("Dismiss")}
          </button>
        </div>
      ) : null}

      <div className="harness-body">
        {state.url ? (
          <div className="harness-host" ref={hostRef} aria-label={t("Embedded web view")}>
            {state.unavailable ? (
              <div className="harness-fallback" role="status">
                <span className="harness-fallback-icon" aria-hidden="true">
                  <Monitor size={22} />
                </span>
                <div className="harness-fallback-title">
                  {t("Embedded web view opens in the desktop app")}
                </div>
                <p className="harness-fallback-text">
                  {t("Use Open in browser here, or retry in the desktop app.")}
                </p>
                <div className="harness-fallback-actions">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => void openExternal(state.url)}
                  >
                    <ExternalLink size={13} aria-hidden="true" /> {t("Open in browser")}
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={retryHarness}>
                    <RefreshCw size={13} aria-hidden="true" /> {t("Retry")}
                  </button>
                </div>
                {state.unavailableMessage ? (
                  <details className="harness-fallback-detail">
                    <summary>{t("Details")}</summary>
                    <code>{state.unavailableMessage}</code>
                  </details>
                ) : null}
              </div>
            ) : (
              <div className="harness-host-pending" aria-hidden="true">
                <LoaderCircle size={16} className={state.loading ? "spin" : ""} />
                <span>{t("Opening page…")}</span>
              </div>
            )}
          </div>
        ) : activePlugin ? (
          <HarnessStartPage
            plugin={activePlugin}
            plugins={plugins}
            onSelectPlugin={setHarnessPlugin}
            onOpenUrl={openHarnessUrl}
            onOpenExternal={(url) => void openExternal(url)}
          />
        ) : null}
      </div>
    </aside>
  );
}
