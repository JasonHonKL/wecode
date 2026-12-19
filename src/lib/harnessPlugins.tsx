// Plugin registry for the Harness side panel. Any feature can register a plugin
// exposing web shortcuts or curated links; all plugins share the embedded web view.

import { BookOpenText, Globe2, type LucideIcon } from "lucide-react";

export interface HarnessPluginLink {
  title: string;
  url: string;
  hint?: string;
}

export interface HarnessPlugin {
  id: string;
  title: string;
  icon: LucideIcon;
  description: string;
  kind: "web" | "links";
  initialUrl?: string;
  links?: HarnessPluginLink[];
}

const registry = new Map<string, HarnessPlugin>();

/** Register (or replace) a Harness plugin. Call before the panel mounts for best results. */
export function registerHarnessPlugin(plugin: HarnessPlugin): void {
  if (!plugin || typeof plugin.id !== "string" || !plugin.id.trim()) return;
  if (typeof plugin.title !== "string" || !plugin.title.trim()) return;
  registry.set(plugin.id, { ...plugin, id: plugin.id.trim(), title: plugin.title.trim() });
}

export function getHarnessPlugins(): HarnessPlugin[] {
  return [...registry.values()];
}

export function getHarnessPlugin(id: string | null | undefined): HarnessPlugin | undefined {
  if (!id) return undefined;
  return registry.get(id);
}

/* -------------------------------- built-ins -------------------------------- */

registerHarnessPlugin({
  id: "web",
  title: "Web / Docs",
  icon: Globe2,
  description:
    "Open any http(s) page — docs, GitHub, or a site you’re working on — right beside your code.",
  kind: "web",
  links: [
    { title: "React docs", url: "https://react.dev/", hint: "react.dev" },
    { title: "Tauri docs", url: "https://v2.tauri.app/", hint: "v2.tauri.app" },
    {
      title: "TypeScript handbook",
      url: "https://www.typescriptlang.org/docs/handbook/intro.html",
      hint: "typescriptlang.org",
    },
    { title: "MDN Web Docs", url: "https://developer.mozilla.org/", hint: "developer.mozilla.org" },
    { title: "GitHub", url: "https://github.com/", hint: "github.com" },
    { title: "opencode docs", url: "https://opencode.ai/docs/", hint: "opencode.ai" },
  ],
});

registerHarnessPlugin({
  id: "docs",
  title: "Guides",
  icon: BookOpenText,
  description: "Curated guides and references for the stack this app is built on.",
  kind: "links",
  links: [
    { title: "React 19 docs", url: "https://react.dev/learn", hint: "Components, hooks, and patterns" },
    { title: "Tauri v2 docs", url: "https://v2.tauri.app/start/", hint: "Desktop shell and APIs" },
    { title: "CodeMirror docs", url: "https://codemirror.net/docs/", hint: "Editor primitives and extensions" },
    { title: "Shiki docs", url: "https://shiki.style/", hint: "Syntax highlighting themes and langs" },
    { title: "@xyflow/react", url: "https://reactflow.dev/", hint: "Graph canvas and viewport" },
    { title: "opencode docs", url: "https://opencode.ai/docs/", hint: "Agent CLI reference" },
  ],
});
