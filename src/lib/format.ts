// Small pure formatting / utility helpers shared across the UI.

import type { IndexProgress, NodeKind } from "../types/wire";
import { t } from "../i18n";
import { getUiLanguage } from "./appSettings";

export function errMsg(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error) {
    const m = (error as { message?: unknown }).message;
    if (typeof m === "string" && m.trim()) return m;
  }
  if (error === null || error === undefined) return t("Unknown error");
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export function genRequestId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") {
    try {
      return c.randomUUID();
    } catch {
      // fall through to manual generation
    }
  }
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") {
    c.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex
    .slice(8, 10)
    .join("")}-${hex.slice(10, 16).join("")}`;
}

export function formatNumber(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "0";
  return Math.round(n).toLocaleString("en-US");
}

export function formatBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(2) : s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  return `${m}m ${String(rem).padStart(2, "0")}s`;
}

/** Accepts unix seconds or milliseconds; returns milliseconds. */
export function toMillis(ts: number | null | undefined): number | null {
  if (ts == null || !Number.isFinite(ts) || ts <= 0) return null;
  return ts > 1e12 ? ts : ts * 1000;
}

function locale(): string {
  return getUiLanguage() === "zh" ? "zh-CN" : "en-US";
}

export function formatRelativeTime(ts: number | null | undefined, now: number = Date.now()): string {
  const ms = toMillis(ts);
  if (ms == null) return t("unknown");
  const diff = now - ms;
  if (diff < 45_000) return t("just now");
  const min = Math.floor(diff / 60_000);
  if (min < 60) return t("{n} min ago", { n: min });
  const h = Math.floor(min / 60);
  if (h < 24) return t("{n} h ago", { n: h });
  const d = Math.floor(h / 24);
  if (d < 30) return t("{n} d ago", { n: d });
  return new Date(ms).toLocaleDateString(locale(), {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function formatTimestamp(ts: number | null | undefined): string {
  const ms = toMillis(ts);
  if (ms == null) return t("unknown");
  return new Date(ms).toLocaleString(locale(), {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function basename(path: string | null | undefined): string {
  if (!path) return "";
  const clean = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export function dirname(path: string | null | undefined): string {
  if (!path) return "";
  const clean = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx > 0 ? clean.slice(0, idx) : idx === 0 ? "/" : "";
}

/** Truncates a path from the left, keeping the filename and as many parent folders as fit. */
export function shortenPath(path: string, max = 34): string {
  if (!path) return "";
  if (path.length <= max) return path;
  const parts = path.split("/");
  const file = parts[parts.length - 1] ?? path;
  if (file.length >= max - 1) return `…${file.slice(file.length - (max - 1))}`;
  let out = file;
  for (let i = parts.length - 2; i >= 0; i--) {
    const next = `${parts[i]}/${out}`;
    if (next.length + 2 > max) break;
    out = next;
  }
  return `…/${out}`;
}

export function truncate(text: string, max: number): string {
  if (!text) return "";
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

export function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

export function pluralize(n: number, singular: string, plural?: string): string {
  return `${formatNumber(n)} ${n === 1 ? singular : (plural ?? `${singular}s`)}`;
}

const KIND_LABELS: Record<string, string> = {
  file: "file",
  class: "class",
  interface: "interface",
  enum: "enum",
  type_alias: "type alias",
  function: "function",
  method: "method",
  property: "property",
  field: "field",
  constant: "constant",
  variable: "variable",
  namespace: "namespace",
  folder: "folder",
};

export function kindLabel(kind: NodeKind | string): string {
  const label = KIND_LABELS[kind];
  if (label) return t(label);
  return String(kind).replace(/_/g, " ");
}

export function phaseLabel(phase: IndexProgress["phase"] | string): string {
  switch (phase) {
    case "scanning":
      return t("Scanning files");
    case "extracting":
      return t("Extracting symbols");
    case "resolving":
      return t("Resolving references");
    case "done":
      return t("Finishing up");
    case "error":
      return t("Indexing failed");
    default:
      return String(phase);
  }
}

const AGENT_NAMES: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "opencode",
};

export function agentDisplayName(id: string | null | undefined, names?: Record<string, string>): string {
  if (!id) return t("Agent");
  return names?.[id] ?? AGENT_NAMES[id] ?? id;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to legacy path
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
