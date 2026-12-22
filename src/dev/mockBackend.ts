// Dev-only in-browser mock of the Tauri backend.
// Enable with `?mock=1` (or `?mock=noagents`) on the Vite dev server: `npm run dev` →
// http://localhost:1420/?mock=1. It installs a fake IPC layer *beneath* src/lib/ipc.ts
// (via @tauri-apps/api/mocks), so the production bundle and real Tauri mode are unaffected.

import { mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import type {
  AgentId,
  AgentInfo,
  AnnotationRecord,
  AskEvent,
  AskResult,
  Brief,
  Citation,
  EdgeInfo,
  EdgeKind,
  EntryHub,
  EntryPath,
  EntryPointFile,
  EntryPointsPayload,
  EntryRootKind,
  ExplainEvent,
  FileTreeNode,
  GraphStats,
  ImpactNode,
  ImpactResult,
  IndexProgress,
  IndexSummary,
  LoadedPrReview,
  MapPayload,
  ModuleLink,
  ModuleNode,
  NodeDetail,
  NodeInfo,
  NodeKind,
  NodeRef,
  PathResult,
  PredictedPath,
  ProjectInfo,
  SearchHit,
  Settings,
  SourceCode,
  TargetKind,
  ThreadDetail,
  ThreadInfo,
  ThreadMessage,
  WorktreeChangedFile,
  WorktreeInfo,
  WorktreeSyncResult,
} from "../types/wire";

/* -------------------------------------------------------------------------- */
/* Fixture source files                                                       */
/* -------------------------------------------------------------------------- */

interface SymSpec {
  name: string;
  kind: NodeKind;
  match: string;
  span: number;
  signature?: string;
  exported?: boolean;
  isAsync?: boolean;
  parent?: string;
  doc?: string;
  occurrence?: number;
}

interface FileSpec {
  path: string;
  language: string;
  lines: string[];
  symbols: SymSpec[];
  imports: string[];
}

const FILES: FileSpec[] = [
  {
    path: "src/main.tsx",
    language: "tsx",
    imports: ["src/app.tsx", "src/core/config.ts"],
    lines: [
      'import { mountApp } from "./app";',
      'import { loadSettings } from "./core/config";',
      "",
      'const entry = document.getElementById("root");',
      "",
      "export async function bootstrap(): Promise<void> {",
      "  const settings = await loadSettings();",
      '  if (!entry) throw new Error("Missing #root element");',
      "  mountApp(entry, settings);",
      "}",
      "",
      "void bootstrap();",
    ],
    symbols: [
      { name: "entry", kind: "constant", match: "const entry", span: 1 },
      {
        name: "bootstrap",
        kind: "function",
        match: "export async function bootstrap",
        span: 5,
        signature: "export async function bootstrap(): Promise<void>",
        exported: true,
        isAsync: true,
        doc: "Boots the desktop UI once the root element and settings are available.",
      },
    ],
  },
  {
    path: "src/app.tsx",
    language: "tsx",
    imports: [
      "src/core/graph.ts",
      "src/lib/search.ts",
      "src/ui/Inspector.tsx",
      "src/ui/GraphView.tsx",
      "src/core/config.ts",
    ],
    lines: [
      'import { GraphIndex } from "./core/graph";',
      'import { searchSymbols } from "./lib/search";',
      'import { renderInspector, BriefPanel } from "./ui/Inspector";',
      'import { GraphView } from "./ui/GraphView";',
      'import { loadSettings, saveSettings } from "./core/config";',
      "",
      "export interface AppState {",
      "  selectedId: string | null;",
      "  history: string[];",
      '  view: "graph" | "symbol" | "map" | "flow";',
      "}",
      "",
      "export function createStore(initial: AppState): AppState {",
      "  return { ...initial, history: [...initial.history] };",
      "}",
      "",
      "export async function mountApp(root: HTMLElement, settings: AppState): Promise<void> {",
      "  const store = createStore(settings);",
      "  const graph = new GraphIndex(store);",
      "  await graph.build();",
      "  GraphView(root, graph);",
      "  renderInspector(root, graph);",
      "}",
      "",
      "export function selectNode(state: AppState, id: string): AppState {",
      "  const next = { ...state, selectedId: id };",
      "  next.history = [...state.history, id];",
      "  return next;",
      "}",
      "",
      "export function goBack(state: AppState): AppState {",
      "  const history = state.history.slice(0, -1);",
      "  return { ...state, history, selectedId: history[history.length - 1] ?? null };",
      "}",
      "",
      "export function openCitation(state: AppState, nodeId: string): void {",
      "  const next = selectNode(state, nodeId);",
      '  saveSettings({ defaultAgent: "claude", lastSymbol: next.selectedId });',
      "  renderInspector(document.body, new GraphIndex(next));",
      "}",
    ],
    symbols: [
      { name: "AppState", kind: "interface", match: "export interface AppState", span: 5, exported: true, signature: "export interface AppState" },
      { name: "createStore", kind: "function", match: "export function createStore", span: 3, exported: true, signature: "export function createStore(initial: AppState): AppState" },
      {
        name: "mountApp",
        kind: "function",
        match: "export async function mountApp",
        span: 7,
        exported: true,
        isAsync: true,
        signature: "export async function mountApp(root: HTMLElement, settings: AppState): Promise<void>",
        doc: "Builds the graph index from the initial store, then wires the graph view and inspector.",
      },
      { name: "selectNode", kind: "function", match: "export function selectNode", span: 5, exported: true, signature: "export function selectNode(state: AppState, id: string): AppState" },
      { name: "goBack", kind: "function", match: "export function goBack", span: 4, exported: true, signature: "export function goBack(state: AppState): AppState" },
      { name: "openCitation", kind: "function", match: "export function openCitation", span: 5, exported: true, signature: "export function openCitation(state: AppState, nodeId: string): void" },
    ],
  },
  {
    path: "src/core/graph.ts",
    language: "ts",
    imports: ["src/lib/search.ts"],
    lines: [
      'import { searchSymbols } from "../lib/search";',
      "",
      "export class GraphIndex {",
      "  private nodes = new Map<string, unknown>();",
      "  private edges: Array<[string, string]> = [];",
      "",
      "  constructor(private readonly root: string) {}",
      "",
      "  async build(): Promise<void> {",
      '    const hits = await searchSymbols("");',
      "    for (const hit of hits) this.nodes.set(hit.id, hit);",
      "  }",
      "",
      "  resolveNode(id: string): unknown | null {",
      "    return this.nodes.get(id) ?? null;",
      "  }",
      "",
      "  addEdge(from: string, to: string): void {",
      "    this.edges.push([from, to]);",
      "  }",
      "}",
      "",
      "export function computeLayers(edges: Array<[string, string]>): Map<string, number> {",
      "  const layers = new Map<string, number>();",
      "  for (const [from, to] of edges) {",
      "    layers.set(to, Math.max(layers.get(to) ?? 0, (layers.get(from) ?? 0) + 1));",
      "  }",
      "  return layers;",
      "}",
      "",
      "export function shortestPath(edges: Array<[string, string]>, from: string, to: string): string[] {",
      "  const queue: string[] = [from];",
      "  const seen = new Set<string>([from]);",
      "  while (queue.length > 0) {",
      "    const current = queue.shift() as string;",
      "    if (current === to) return [from, to];",
      "    for (const [a, b] of edges) {",
      "      if (a === current && !seen.has(b)) {",
      "        seen.add(b);",
      "        queue.push(b);",
      "      }",
      "    }",
      "  }",
      "  return [];",
      "}",
    ],
    symbols: [
      { name: "GraphIndex", kind: "class", match: "export class GraphIndex", span: 19, exported: true, signature: "export class GraphIndex" },
      { name: "build", kind: "method", parent: "GraphIndex", match: "async build()", span: 4, isAsync: true, signature: "build(): Promise<void>" },
      { name: "resolveNode", kind: "method", parent: "GraphIndex", match: "resolveNode(id: string)", span: 3, signature: "resolveNode(id: string): unknown | null" },
      { name: "addEdge", kind: "method", parent: "GraphIndex", match: "addEdge(from: string", span: 3, signature: "addEdge(from: string, to: string): void" },
      { name: "computeLayers", kind: "function", match: "export function computeLayers", span: 7, exported: true, signature: "export function computeLayers(edges: Array<[string, string]>): Map<string, number>" },
      { name: "shortestPath", kind: "function", match: "export function shortestPath", span: 15, exported: true, signature: "export function shortestPath(edges: Array<[string, string]>, from: string, to: string): string[]" },
    ],
  },
  {
    path: "src/core/indexer.ts",
    language: "ts",
    imports: ["src/core/graph.ts"],
    lines: [
      'import { GraphIndex } from "./graph";',
      "",
      "export interface IndexHandle {",
      "  run(): Promise<number>;",
      "}",
      "",
      "export function indexProject(root: string): IndexHandle {",
      "  return {",
      "    async run(): Promise<number> {",
      "      const graph = new GraphIndex(root);",
      "      await graph.build();",
      "      return 42;",
      "    },",
      "  };",
      "}",
    ],
    symbols: [
      { name: "IndexHandle", kind: "interface", match: "export interface IndexHandle", span: 3, exported: true, signature: "export interface IndexHandle" },
      { name: "indexProject", kind: "function", match: "export function indexProject", span: 9, exported: true, signature: "export function indexProject(root: string): IndexHandle" },
      { name: "run", kind: "method", parent: "indexProject", match: "async run(): Promise<number>", span: 5, isAsync: true, signature: "run(): Promise<number>" },
    ],
  },
  {
    path: "src/core/index.ts",
    language: "ts",
    imports: ["src/core/graph.ts", "src/core/indexer.ts"],
    lines: [
      'import { GraphIndex, computeLayers, shortestPath } from "./graph";',
      'import { indexProject } from "./indexer";',
      "",
      "export async function rebuildIndex(root: string): Promise<number> {",
      "  const indexer = indexProject(root);",
      "  const count = await indexer.run();",
      "  return count;",
      "}",
      "",
      "export function summarize(index: GraphIndex): string {",
      "  const layers = computeLayers([]);",
      '  const path = shortestPath([], "a", "b");',
      "  return `${layers.size} layers, ${path.length} hops`;",
      "}",
      "",
      "export function warmCache(index: GraphIndex, root: string): void {",
      "  void rebuildIndex(root);",
      "  summarize(index);",
      "}",
    ],
    symbols: [
      { name: "rebuildIndex", kind: "function", match: "export async function rebuildIndex", span: 5, exported: true, isAsync: true, signature: "export async function rebuildIndex(root: string): Promise<number>" },
      { name: "summarize", kind: "function", match: "export function summarize", span: 5, exported: true, signature: "export function summarize(index: GraphIndex): string" },
      { name: "warmCache", kind: "function", match: "export function warmCache", span: 4, exported: true, signature: "export function warmCache(index: GraphIndex, root: string): void" },
    ],
  },
  {
    path: "src/core/agents/adapters.ts",
    language: "ts",
    imports: [],
    lines: [
      "export interface Adapter {",
      "  id: string;",
      "  buildArgs(prompt: string): string[];",
      "}",
      "",
      "export function claudeAdapter(id: string): string {",
      '  const args = ["-p", "--output-format", "stream-json", id];',
      '  return args.join(" ");',
      "}",
      "",
      "export function codexAdapter(id: string): string {",
      '  const args = ["exec", "--json", "--sandbox", "read-only", id];',
      '  return args.join(" ");',
      "}",
    ],
    symbols: [
      { name: "Adapter", kind: "interface", match: "export interface Adapter", span: 4, exported: true, signature: "export interface Adapter" },
      { name: "claudeAdapter", kind: "function", match: "export function claudeAdapter", span: 4, exported: true, signature: "export function claudeAdapter(id: string): string" },
      { name: "codexAdapter", kind: "function", match: "export function codexAdapter", span: 4, exported: true, signature: "export function codexAdapter(id: string): string" },
    ],
  },
  {
    path: "src/core/agents/runner.ts",
    language: "ts",
    imports: ["src/core/agents/adapters.ts", "src/lib/search.ts"],
    lines: [
      'import { claudeAdapter, codexAdapter } from "./adapters";',
      'import { searchSymbols } from "../../lib/search";',
      "",
      "export class AgentRunner {",
      "  constructor(private readonly adapterId: string) {}",
      "",
      "  async runExplain(targetId: string): Promise<string> {",
      "    const context = await searchSymbols(targetId);",
      '    return this.spawnCli("explain", targetId, context.length);',
      "  }",
      "",
      "  async runAsk(threadId: string, question: string): Promise<string> {",
      "    const hits = await searchSymbols(question);",
      '    return this.spawnCli("ask", threadId, hits.length);',
      "  }",
      "",
      "  private async spawnCli(mode: string, id: string, count: number): Promise<string> {",
      "    const adapter = claudeAdapter(id);",
      "    const fallback = codexAdapter(id);",
      "    return `${mode}:${id}:${count}:${adapter ?? fallback}`;",
      "  }",
      "}",
      "",
      "export function detectAgents(): string[] {",
      '  return ["claude", "codex"];',
      "}",
    ],
    symbols: [
      { name: "AgentRunner", kind: "class", match: "export class AgentRunner", span: 19, exported: true, signature: "export class AgentRunner" },
      { name: "runExplain", kind: "method", parent: "AgentRunner", match: "async runExplain(targetId", span: 4, isAsync: true, signature: "runExplain(targetId: string): Promise<string>" },
      { name: "runAsk", kind: "method", parent: "AgentRunner", match: "async runAsk(threadId", span: 4, isAsync: true, signature: "runAsk(threadId: string, question: string): Promise<string>" },
      { name: "spawnCli", kind: "method", parent: "AgentRunner", match: "async spawnCli(mode", span: 5, isAsync: true, signature: "spawnCli(mode: string, id: string, count: number): Promise<string>" },
      { name: "detectAgents", kind: "function", match: "export function detectAgents", span: 3, exported: true, signature: "export function detectAgents(): string[]" },
    ],
  },
  {
    path: "src/core/config.ts",
    language: "ts",
    imports: [],
    lines: [
      "export interface Settings {",
      "  defaultAgent: string | null;",
      "  lastSymbol?: string | null;",
      "}",
      "",
      "const DEFAULTS: Settings = { defaultAgent: null };",
      "",
      "export async function loadSettings(): Promise<Settings> {",
      '  const raw = localStorage.getItem("wecode.settings");',
      "  if (!raw) return { ...DEFAULTS };",
      "  return JSON.parse(raw) as Settings;",
      "}",
      "",
      "export async function saveSettings(next: Settings): Promise<void> {",
      '  localStorage.setItem("wecode.settings", JSON.stringify(next));',
      "}",
    ],
    symbols: [
      { name: "Settings", kind: "interface", match: "export interface Settings", span: 4, exported: true, signature: "export interface Settings" },
      { name: "DEFAULTS", kind: "constant", match: "const DEFAULTS", span: 1 },
      { name: "loadSettings", kind: "function", match: "export async function loadSettings", span: 5, exported: true, isAsync: true, signature: "export async function loadSettings(): Promise<Settings>" },
      { name: "saveSettings", kind: "function", match: "export async function saveSettings", span: 3, exported: true, isAsync: true, signature: "export async function saveSettings(next: Settings): Promise<void>" },
    ],
  },
  {
    path: "src/lib/ipc.ts",
    language: "ts",
    imports: [],
    lines: [
      "export async function invokeSearch(query: string): Promise<string[]> {",
      '  const raw = await callBackend("search_nodes", JSON.stringify({ query }));',
      "  return JSON.parse(raw) as string[];",
      "}",
      "",
      "export async function invokeExplain(targetId: string): Promise<string> {",
      '  const raw = await callBackend("explain_target", JSON.stringify({ targetId }));',
      "  return raw;",
      "}",
      "",
      "export async function callBackend(command: string, payload: string): Promise<string> {",
      '  console.debug("[ipc]", command, payload.length);',
      "  return `${command}:${payload.length}`;",
      "}",
      "",
      "export async function cancelRequest(requestId: string): Promise<void> {",
      '  await callBackend("cancel_explain", requestId);',
      "}",
    ],
    symbols: [
      { name: "invokeSearch", kind: "function", match: "export async function invokeSearch", span: 4, exported: true, isAsync: true, signature: "export async function invokeSearch(query: string): Promise<string[]>" },
      { name: "invokeExplain", kind: "function", match: "export async function invokeExplain", span: 4, exported: true, isAsync: true, signature: "export async function invokeExplain(targetId: string): Promise<string>" },
      { name: "callBackend", kind: "function", match: "export async function callBackend", span: 4, exported: true, isAsync: true, signature: "export async function callBackend(command: string, payload: string): Promise<string>" },
      { name: "cancelRequest", kind: "function", match: "export async function cancelRequest", span: 3, exported: true, isAsync: true, signature: "export async function cancelRequest(requestId: string): Promise<void>" },
    ],
  },
  {
    path: "src/lib/search.ts",
    language: "ts",
    imports: ["src/lib/ipc.ts"],
    lines: [
      'import { invokeSearch } from "./ipc";',
      "",
      "export interface SearchResult {",
      "  id: string;",
      "  name: string;",
      "  score: number;",
      "}",
      "",
      "export async function searchSymbols(query: string): Promise<SearchResult[]> {",
      "  const raw = await invokeSearch(query);",
      "  return raw.map((id, index) => ({ id, name: id, score: 1 / (index + 1) }));",
      "}",
      "",
      "export function rankHits(hits: SearchResult[], limit: number): SearchResult[] {",
      "  return [...hits].sort((a, b) => b.score - a.score).slice(0, limit);",
      "}",
    ],
    symbols: [
      { name: "SearchResult", kind: "interface", match: "export interface SearchResult", span: 5, exported: true, signature: "export interface SearchResult" },
      { name: "searchSymbols", kind: "function", match: "export async function searchSymbols", span: 4, exported: true, isAsync: true, signature: "export async function searchSymbols(query: string): Promise<SearchResult[]>" },
      { name: "rankHits", kind: "function", match: "export function rankHits", span: 3, exported: true, signature: "export function rankHits(hits: SearchResult[], limit: number): SearchResult[]" },
    ],
  },
  {
    path: "src/ui/Inspector.tsx",
    language: "tsx",
    imports: ["src/lib/ipc.ts", "src/lib/search.ts", "src/app.tsx"],
    lines: [
      'import { invokeExplain, cancelRequest } from "../lib/ipc";',
      'import { rankHits, searchSymbols } from "../lib/search";',
      'import { openCitation } from "../app";',
      "",
      "export function BriefPanel(targetId: string): string {",
      "  const requestId = crypto.randomUUID();",
      "  void invokeExplain(targetId);",
      "  return requestId;",
      "}",
      "",
      "export function renderInspector(root: HTMLElement, graph: unknown): void {",
      '  const panel = BriefPanel("root");',
      '  root.setAttribute("data-brief", panel);',
      "  void graph;",
      "}",
      "",
      "export async function AskPanel(threadId: string, question: string): Promise<string> {",
      "  return invokeExplain(`${threadId}:${question}`);",
      "}",
      "",
      "export function chooseCitation(nodeId: string): void {",
      "  const hits = searchSymbols(nodeId);",
      "  void hits.then((list) => rankHits(list, 5));",
      '  openCitation({ selectedId: nodeId, history: [], view: "graph" }, nodeId);',
      "}",
      "",
      "export function stopGeneration(requestId: string): void {",
      "  void cancelRequest(requestId);",
      "}",
    ],
    symbols: [
      { name: "BriefPanel", kind: "function", match: "export function BriefPanel", span: 5, exported: true, signature: "export function BriefPanel(targetId: string): string" },
      { name: "renderInspector", kind: "function", match: "export function renderInspector", span: 5, exported: true, signature: "export function renderInspector(root: HTMLElement, graph: unknown): void" },
      { name: "AskPanel", kind: "function", match: "export async function AskPanel", span: 3, exported: true, isAsync: true, signature: "export async function AskPanel(threadId: string, question: string): Promise<string>" },
      { name: "chooseCitation", kind: "function", match: "export function chooseCitation", span: 5, exported: true, signature: "export function chooseCitation(nodeId: string): void" },
      { name: "stopGeneration", kind: "function", match: "export function stopGeneration", span: 3, exported: true, signature: "export function stopGeneration(requestId: string): void" },
    ],
  },
  {
    path: "src/ui/GraphView.tsx",
    language: "tsx",
    imports: ["src/core/graph.ts", "src/app.tsx"],
    lines: [
      'import { computeLayers } from "../core/graph";',
      'import { selectNode, goBack } from "../app";',
      "",
      "export function GraphView(root: HTMLElement, graph: unknown): void {",
      "  const layers = computeLayers([]);",
      '  root.setAttribute("data-layers", String(layers.size));',
      '  focusNode(root, "root");',
      "  void graph;",
      "}",
      "",
      "export function focusNode(root: HTMLElement, id: string): void {",
      '  root.setAttribute("data-focus", id);',
      "}",
      "",
      "export function refocusSelection(state: unknown, id: string): void {",
      "  selectNode(state as never, id);",
      "  goBack(state as never);",
      "}",
    ],
    symbols: [
      { name: "GraphView", kind: "function", match: "export function GraphView", span: 6, exported: true, signature: "export function GraphView(root: HTMLElement, graph: unknown): void" },
      { name: "focusNode", kind: "function", match: "export function focusNode", span: 3, exported: true, signature: "export function focusNode(root: HTMLElement, id: string): void" },
      { name: "refocusSelection", kind: "function", match: "export function refocusSelection", span: 4, exported: true, signature: "export function refocusSelection(state: unknown, id: string): void" },
    ],
  },
  {
    path: "src/features/pr/conflict/coordinator.ts",
    language: "ts",
    imports: ["src/core/graph.ts", "src/lib/ipc.ts"],
    lines: [
      'import { computeLayers, shortestPath } from "../../../core/graph";',
      'import { callBackend } from "../../../lib/ipc";',
      "",
      "export interface DirtySubgraph {",
      "  paths: string[];",
      "  impactedSymbols: number;",
      "}",
      "",
      "export async function computeDirtySubgraph(modifiedPaths: string[]): Promise<DirtySubgraph> {",
      '  const raw = await callBackend("dirty_subgraph", JSON.stringify(modifiedPaths));',
      '  const layers = computeLayers([["a", "b"]]);',
      '  const chain = shortestPath([["a", "b"]], "a", "b");',
      "  void raw;",
      "  return { paths: modifiedPaths, impactedSymbols: layers.size + chain.length };",
      "}",
    ],
    symbols: [
      {
        name: "DirtySubgraph",
        kind: "interface",
        match: "export interface DirtySubgraph",
        span: 4,
        exported: true,
        signature: "export interface DirtySubgraph",
      },
      {
        name: "computeDirtySubgraph",
        kind: "function",
        match: "export async function computeDirtySubgraph",
        span: 7,
        exported: true,
        isAsync: true,
        signature: "export async function computeDirtySubgraph(modifiedPaths: string[]): Promise<DirtySubgraph>",
        doc: "Computes 1-hop and 2-hop impacted graph symbols when multiple agents modify overlapping paths.",
      },
    ],
  },
  {
    path: "src/features/pr/review/checklist/pathWatcher.ts",
    language: "ts",
    imports: ["src/features/pr/conflict/coordinator.ts", "src/lib/search.ts"],
    lines: [
      'import { computeDirtySubgraph } from "../../conflict/coordinator";',
      'import { searchSymbols } from "../../../../lib/search";',
      "",
      "export async function watchReviewPaths(prNumber: number, paths: string[]): Promise<number> {",
      "  const dirty = await computeDirtySubgraph(paths);",
      "  const hits = await searchSymbols(String(prNumber));",
      "  return dirty.impactedSymbols + hits.length;",
      "}",
      "",
      "export function scorePathRisk(dependents: number): string {",
      '  if (dependents > 4) return "high";',
      '  if (dependents > 1) return "medium";',
      '  return "low";',
      "}",
    ],
    symbols: [
      {
        name: "watchReviewPaths",
        kind: "function",
        match: "export async function watchReviewPaths",
        span: 5,
        exported: true,
        isAsync: true,
        signature: "export async function watchReviewPaths(prNumber: number, paths: string[]): Promise<number>",
        doc: "Tracks reviewed file paths and computes symbol blast radius during PR review.",
      },
      {
        name: "scorePathRisk",
        kind: "function",
        match: "export function scorePathRisk",
        span: 5,
        exported: true,
        signature: "export function scorePathRisk(dependents: number): string",
      },
    ],
  },
  {
    path: "tests/graph.test.ts",
    language: "ts",
    imports: ["src/core/graph.ts", "src/core/agents/runner.ts"],
    lines: [
      'import { computeLayers, shortestPath } from "../src/core/graph";',
      'import { detectAgents, AgentRunner } from "../src/core/agents/runner";',
      "",
      "export async function runGraphTests(): Promise<void> {",
      '  const runner = new AgentRunner("claude");',
      '  await runner.runExplain("mountApp");',
      "  detectAgents();",
      '  const layers = computeLayers([["a", "b"]]);',
      '  const path = shortestPath([["a", "b"]], "a", "b");',
      '  if (layers.size === 0 || path.length === 0) throw new Error("graph test failed");',
      "}",
      "",
      "export function testRunner(): void {",
      "  void runGraphTests();",
      "}",
    ],
    symbols: [
      { name: "runGraphTests", kind: "function", match: "export async function runGraphTests", span: 8, exported: true, isAsync: true, signature: "export async function runGraphTests(): Promise<void>" },
      { name: "testRunner", kind: "function", match: "export function testRunner", span: 3, exported: true, signature: "export function testRunner(): void" },
    ],
  },
];

/**
 * Call/reference edges keyed by qualified name (methods use `Class.method`).
 * File-level module calls use the `file:<path>` key; the optional 4th item selects
 * which occurrence of the target name to report as the call line.
 */
const CALL_EDGES: Array<[string, string, EdgeKind, number?]> = [
  ["file:src/main.tsx", "bootstrap", "calls", 1],
  ["bootstrap", "loadSettings", "calls"],
  ["bootstrap", "mountApp", "calls"],
  ["mountApp", "createStore", "calls"],
  ["mountApp", "GraphIndex", "instantiates"],
  ["mountApp", "GraphIndex.build", "calls"],
  ["mountApp", "GraphView", "calls"],
  ["mountApp", "renderInspector", "calls"],
  ["openCitation", "selectNode", "calls"],
  ["openCitation", "saveSettings", "calls"],
  ["openCitation", "renderInspector", "calls"],
  ["GraphIndex.build", "searchSymbols", "calls"],
  ["GraphIndex.resolveNode", "GraphIndex.build", "references"],
  ["rebuildIndex", "indexProject", "calls"],
  ["rebuildIndex", "indexProject.run", "calls"],
  ["indexProject", "GraphIndex", "instantiates"],
  ["indexProject.run", "GraphIndex", "instantiates"],
  ["indexProject.run", "GraphIndex.build", "calls"],
  ["summarize", "computeLayers", "calls"],
  ["summarize", "shortestPath", "calls"],
  ["warmCache", "rebuildIndex", "calls"],
  ["warmCache", "summarize", "calls"],
  ["AgentRunner.runExplain", "searchSymbols", "calls"],
  ["AgentRunner.runExplain", "AgentRunner.spawnCli", "calls"],
  ["AgentRunner.runAsk", "searchSymbols", "calls"],
  ["AgentRunner.runAsk", "AgentRunner.spawnCli", "calls"],
  ["AgentRunner.spawnCli", "claudeAdapter", "calls"],
  ["AgentRunner.spawnCli", "codexAdapter", "calls"],
  ["invokeSearch", "callBackend", "calls"],
  ["invokeExplain", "callBackend", "calls"],
  ["cancelRequest", "callBackend", "calls"],
  ["searchSymbols", "invokeSearch", "calls"],
  ["BriefPanel", "invokeExplain", "calls"],
  ["renderInspector", "BriefPanel", "calls"],
  ["AskPanel", "invokeExplain", "calls"],
  ["chooseCitation", "searchSymbols", "calls"],
  ["chooseCitation", "rankHits", "calls"],
  ["chooseCitation", "openCitation", "calls"],
  ["stopGeneration", "cancelRequest", "calls"],
  ["GraphView", "computeLayers", "calls"],
  ["GraphView", "focusNode", "calls"],
  ["refocusSelection", "selectNode", "calls"],
  ["refocusSelection", "goBack", "calls"],
  ["computeDirtySubgraph", "callBackend", "calls"],
  ["computeDirtySubgraph", "computeLayers", "calls"],
  ["computeDirtySubgraph", "shortestPath", "calls"],
  ["watchReviewPaths", "computeDirtySubgraph", "calls"],
  ["watchReviewPaths", "searchSymbols", "calls"],
  ["runGraphTests", "AgentRunner", "instantiates"],
  ["runGraphTests", "AgentRunner.runExplain", "calls"],
  ["runGraphTests", "detectAgents", "calls"],
  ["runGraphTests", "computeLayers", "calls"],
  ["runGraphTests", "shortestPath", "calls"],
  ["testRunner", "runGraphTests", "calls"],
  ["file:tests/graph.test.ts", "testRunner", "calls"],
];

/* -------------------------------------------------------------------------- */
/* Graph builder                                                              */
/* -------------------------------------------------------------------------- */

function hashId(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c + i * 31;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return (h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")).slice(0, 16);
}

function baseName(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(idx + 1) : path;
}

function dirName(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx > 0 ? path.slice(0, idx) : "";
}

/** Mirrors the backend's test-file path heuristic (.test. / .spec. / __tests__). */
function isTestPath(filePath: string): boolean {
  const path = filePath.replace(/\\/g, "/");
  return /(^|\/)__tests__\//.test(path) || /\.(test|spec)\./.test(path);
}

function findLine(lines: string[], match: string, occurrence = 0): number {
  let seen = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes(match)) {
      if (seen === occurrence) return i + 1;
      seen++;
    }
  }
  return 1;
}

interface Graph {
  nodes: Map<string, NodeInfo>;
  edges: EdgeInfo[];
  idByKey: Map<string, string>;
  fileNodeId: Map<string, string>;
  fileLines: Map<string, string[]>;
  codeFor: (node: NodeInfo) => string;
}

function buildGraph(): Graph {
  const nodes = new Map<string, NodeInfo>();
  const edges: EdgeInfo[] = [];
  const idByKey = new Map<string, string>();
  const fileNodeId = new Map<string, string>();
  const fileLines = new Map<string, string[]>();
  const now = Math.floor(Date.now() / 1000);
  const addNode = (n: NodeInfo) => nodes.set(n.id, n);

  const fileByPath = new Map(FILES.map((f) => [f.path, f]));

  for (const file of FILES) {
    fileLines.set(file.path, file.lines);
    const fileQn = file.path;
    const id = hashId(`${file.path}::${fileQn}::file`);
    fileNodeId.set(file.path, id);
    addNode({
      id,
      kind: "file",
      name: baseName(file.path),
      qualifiedName: fileQn,
      filePath: file.path,
      startLine: 1,
      endLine: file.lines.length,
      signature: null,
      isExported: false,
      language: file.language,
      docstring: null,
      startColumn: 1,
      endColumn: 1,
      isAsync: false,
      updatedAt: now,
    });
    idByKey.set(`file:${file.path}`, id);
  }

  for (const file of FILES) {
    const fid = fileNodeId.get(file.path) as string;
    const parentByKey = new Map<string, string>();
    for (const spec of file.symbols) {
      const qualifiedName = spec.parent ? `${spec.parent}.${spec.name}` : spec.name;
      const id = hashId(`${file.path}::${qualifiedName}::${spec.kind}`);
      const startLine = findLine(file.lines, spec.match, spec.occurrence ?? 0);
      const endLine = Math.min(file.lines.length, startLine + spec.span - 1);
      addNode({
        id,
        kind: spec.kind,
        name: spec.name,
        qualifiedName,
        filePath: file.path,
        startLine,
        endLine,
        signature: spec.signature ?? (spec.parent ? `${spec.parent}.${spec.name}` : spec.name),
        isExported: Boolean(spec.exported),
        language: file.language,
        docstring: spec.doc ?? null,
        startColumn: 1,
        endColumn: 1,
        isAsync: Boolean(spec.isAsync),
        updatedAt: now,
      });
      idByKey.set(qualifiedName, id);
      if (spec.parent) parentByKey.set(spec.parent, idByKey.get(spec.parent) ?? fid);
      const container = spec.parent ? parentByKey.get(spec.parent) ?? fid : fid;
      edges.push({ source: container, target: id, kind: "contains", line: startLine, column: 1, confidence: 1, provenance: "tree-sitter" });
      if (spec.exported) {
        edges.push({ source: fid, target: id, kind: "exports", line: startLine, column: 1, confidence: 1, provenance: "tree-sitter" });
        if (spec.kind === "class") {
          // Methods are exported transitively through the class.
        }
      }
    }
    for (const targetPath of file.imports) {
      const tid = fileNodeId.get(targetPath);
      if (!tid || !fileByPath.has(targetPath)) continue;
      const line = findLine(file.lines, "import", 0);
      edges.push({ source: fid, target: tid, kind: "imports", line, column: 1, confidence: 0.9, provenance: "tree-sitter" });
    }
  }

  for (const [fromKey, toKey, kind, occurrence] of CALL_EDGES) {
    const source = idByKey.get(fromKey);
    const target = idByKey.get(toKey);
    if (!source || !target) continue;
    const srcNode = nodes.get(source) as NodeInfo;
    const tgtNode = nodes.get(target) as NodeInfo;
    const srcLines = fileLines.get(srcNode.filePath) ?? [];
    const line = findLine(srcLines, tgtNode.name, occurrence ?? 0);
    // Make sure the reported call line sits inside the calling symbol's span when possible.
    const clamped = line >= srcNode.startLine && line <= srcNode.endLine ? line : srcNode.startLine + 1;
    edges.push({ source, target, kind, line: Math.min(clamped, srcNode.endLine), column: 1, confidence: 0.9, provenance: "tree-sitter" });
  }

  const codeFor = (node: NodeInfo): string => {
    const lines = fileLines.get(node.filePath) ?? [];
    return lines.slice(Math.max(0, node.startLine - 1), Math.max(0, node.endLine)).join("\n");
  };

  return { nodes, edges, idByKey, fileNodeId, fileLines, codeFor };
}

const toRef = (n: NodeInfo): NodeRef => ({
  id: n.id,
  kind: n.kind,
  name: n.name,
  qualifiedName: n.qualifiedName,
  filePath: n.filePath,
  startLine: n.startLine,
  endLine: n.endLine,
  signature: n.signature ?? null,
  isExported: n.isExported,
});

/* -------------------------------------------------------------------------- */
/* Mock backend                                                               */
/* -------------------------------------------------------------------------- */

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function installMockBackend(): void {
  const graph = buildGraph();
  const params = new URLSearchParams(window.location.search);
  const noAgents = params.get("mock") === "noagents";

  let project: ProjectInfo | null = null;
  let indexedAt: number | null = null;
  let revision = 0;
  let settings: Settings = { defaultAgent: "claude" };
  const annotations = new Map<string, AnnotationRecord>();
  const threads = new Map<string, { info: ThreadInfo; messages: ThreadMessage[] }>();
  const cancelled = new Set<string>();
  const mockWorktrees: WorktreeInfo[] = [
    {
      path: "/Users/demo/acme-web",
      relativePath: ".",
      branch: "main",
      head: "f671df9",
      isMain: true,
      dirtyFiles: 0,
    },
    {
      path: "/Users/demo/acme-web/.worktrees/graph-cache",
      relativePath: ".worktrees/graph-cache",
      branch: "agent/graph-cache",
      head: "8a12c3d",
      isMain: false,
      dirtyFiles: 4,
    },
    {
      path: "/Users/demo/acme-web/.worktrees/cli-stream",
      relativePath: ".worktrees/cli-stream",
      branch: "agent/cli-stream",
      head: "9b44e1a",
      isMain: false,
      dirtyFiles: 3,
    },
    {
      path: "/Users/demo/acme-web/.worktrees/ui-overlay",
      relativePath: ".worktrees/ui-overlay",
      branch: "agent/ui-overlay",
      head: "c730f2b",
      isMain: false,
      dirtyFiles: 4,
    },
  ];
  const MODELS: Record<string, string | null> = { claude: "claude-sonnet-4-5", codex: "gpt-5-codex", opencode: null };

  const agents: AgentInfo[] = noAgents
    ? [
        { id: "claude", name: "Claude Code", installed: false, version: null, path: null },
        { id: "codex", name: "Codex", installed: false, version: null, path: null },
        { id: "opencode", name: "opencode", installed: false, version: null, path: null },
      ]
    : [
        { id: "claude", name: "Claude Code", installed: true, version: "2.1.0", path: "/usr/local/bin/claude" },
        { id: "codex", name: "Codex", installed: true, version: "0.48.0", path: "/opt/homebrew/bin/codex" },
        { id: "opencode", name: "opencode", installed: false, version: null, path: null },
      ];

  const emitExplain = (e: ExplainEvent) => {
    void emit("explain:event", e);
  };
  const emitAsk = (e: AskEvent) => {
    void emit("ask:event", e);
  };

  const contentHashFor = (targetKind: TargetKind, targetId: string, rev = revision): string => {
    if (targetKind === "folder") return hashId(`folder:${targetId}:${rev}`);
    const node = graph.nodes.get(targetId);
    if (!node) return hashId(`missing:${targetId}:${rev}`);
    return hashId(`${graph.codeFor(node)}:${rev}`);
  };

  const incomingOf = (id: string) => graph.edges.filter((e) => e.target === id);
  const outgoingOf = (id: string) => graph.edges.filter((e) => e.source === id);

  const detailFor = (id: string): NodeDetail => {
    const node = graph.nodes.get(id);
    if (!node) throw new Error(`Node not found: ${id}`);
    const incoming = incomingOf(id)
      .map((edge) => ({ edge, node: graph.nodes.get(edge.source) }))
      .filter((r): r is { edge: EdgeInfo; node: NodeInfo } => Boolean(r.node))
      .map((r) => ({ edge: r.edge, node: toRef(r.node) }));
    const outgoing = outgoingOf(id)
      .map((edge) => ({ edge, node: graph.nodes.get(edge.target) }))
      .filter((r): r is { edge: EdgeInfo; node: NodeInfo } => Boolean(r.node))
      .map((r) => ({ edge: r.edge, node: toRef(r.node) }));
    return {
      node,
      code: graph.codeFor(node),
      fileNodeId: graph.fileNodeId.get(node.filePath) ?? null,
      incoming,
      outgoing,
    };
  };

  /* ---------------------------- brief generation --------------------------- */

  const extractParams = (signature: string | null | undefined): string[] => {
    if (!signature) return [];
    const open = signature.indexOf("(");
    const close = signature.lastIndexOf(")");
    if (open < 0 || close <= open + 1) return [];
    const inner = signature.slice(open + 1, close);
    return inner
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part && !part.startsWith("{"))
      .map((part) => part.split(/[:=?\s]/)[0]?.replace(/^\.\.\./, "").trim() ?? "")
      .filter((name) => name.length > 0)
      .slice(0, 4);
  };

  const buildNodeBrief = (node: NodeInfo, targetId: string): Brief => {
    const detail = detailFor(targetId);
    const callers = detail.incoming.filter((r) => r.edge.kind !== "contains" && r.edge.kind !== "exports");
    const callees = detail.outgoing.filter((r) => r.edge.kind !== "contains" && r.edge.kind !== "exports");
    const memberOf = detail.incoming.find((r) => r.edge.kind === "contains");
    const members = detail.outgoing.filter((r) => r.edge.kind === "contains");
    const callerNames = Array.from(new Set(callers.map((c) => c.node.name)));
    const calleeNames = Array.from(new Set(callees.map((c) => c.node.name)));
    const params = extractParams(node.signature);
    const kind = node.kind;
    const isType = kind === "class" || kind === "interface" || kind === "enum" || kind === "type_alias";
    const isFile = kind === "file";

    let purpose: string;
    if (isFile) {
      const exported = detail.outgoing.filter((r) => r.edge.kind === "exports").map((r) => r.node.name);
      purpose = `${node.filePath} is a ${node.language} module that defines ${exported.length ? exported.join(", ") : "internal helpers"}${callerNames.length ? ` and is used by ${callerNames.slice(0, 3).join(", ")}` : ""}. It groups ${members.length} top-level symbols into one unit of change.`;
    } else if (isType) {
      purpose = `${node.name} is a ${kind.replace("_", " ")} declared in ${node.filePath}. It shapes the data that ${callerNames.length ? callerNames.slice(0, 3).join(", ") : "the surrounding module"} passes around, acting as the contract between callers and implementations.`;
    } else {
      const role = memberOf && memberOf.edge.kind === "contains" && memberOf.node.kind !== "file" ? ` a ${kind} on ${memberOf.node.name}` : ` a ${kind}`;
      purpose = `${node.name} is${role} in ${node.filePath}. ${callerNames.length ? `It is invoked by ${callerNames.slice(0, 3).join(", ")}` : "It is not called anywhere else in the indexed graph"}${calleeNames.length ? ` and delegates work to ${calleeNames.slice(0, 3).join(", ")}` : ""}.`;
    }
    if (node.docstring) purpose = `${node.docstring} ${purpose}`;

    const inputs = params.length
      ? params.map((p) => ({
          name: p,
          meaning: `Value supplied by callers of ${node.name}; validated or forwarded inside the ${kind}.`,
          source: callers.length ? `${callers[0].node.name} (${callers[0].node.filePath})` : null,
        }))
      : [
          {
            name: isFile ? "module imports" : "call context",
            meaning: isFile
              ? "Bindings pulled in from other modules before this file's symbols run."
              : "Reads surrounding module state and imported helpers rather than explicit arguments.",
            source: node.filePath,
          },
        ];

    const outputs = isType
      ? `Exports the ${node.name} ${kind.replace("_", " ")} so other modules can type values that flow through ${calleeNames.length ? calleeNames.slice(0, 2).join(" and ") : "this layer"}.`
      : calleeNames.length
        ? `Returns the result of ${calleeNames.slice(0, 3).join(", ")}${callerNames.length ? `, which ${callerNames.slice(0, 2).join(" and ")} then consume` : ""}.`
        : `Produces a value derived from its inputs; ${callerNames.length ? `${callerNames.slice(0, 2).join(" and ")} rely on that result` : "no downstream consumers are resolved in the graph"}.`;

    const sideEffects: string[] = [];
    if (calleeNames.some((n) => /callBackend|spawnCli|invokeExplain|saveSettings|cancelRequest/i.test(n))) {
      sideEffects.push(`Triggers external I/O through ${calleeNames.filter((n) => /callBackend|spawnCli|invokeExplain|saveSettings|cancelRequest/i.test(n)).join(", ")}.`);
    }
    if (/store|state/i.test(node.name) || calleeNames.includes("createStore") || calleeNames.includes("selectNode")) {
      sideEffects.push("Mutates or clones shared application state; callers observe the updated store.");
    }
    if (isFile && members.length > 6) {
      sideEffects.push("Importing this module evaluates top-level declarations and any side effects they register.");
    }

    const steps: string[] = [];
    if (isFile) {
      steps.push(`Declares ${members.length} top-level symbols, ${detail.outgoing.filter((r) => r.edge.kind === "exports").length} of which are exported.`);
      steps.push(`Imports ${detail.outgoing.filter((r) => r.edge.kind === "imports").length} sibling modules to satisfy internal calls.`);
      steps.push(`Symbols in this file are referenced from ${new Set(callers.map((c) => c.node.filePath)).size} other files.`);
    } else {
      steps.push(`Receives ${params.length ? params.join(", ") : "no explicit parameters"} when called.`);
      if (calleeNames.length) {
        steps.push(`Calls into ${calleeNames.slice(0, 4).join(", ")} to do the actual work.`);
      }
      if (members.length) {
        steps.push(`Exposes ${members.slice(0, 5).map((m) => m.node.name).join(", ")}${members.length > 5 ? ` and ${members.length - 5} more` : ""} as members.`);
      }
      steps.push(`Returns control to ${callerNames.length ? callerNames.slice(0, 2).join(" and ") : "its caller"} with the computed result.`);
    }

    const caveats: string[] = [];
    if (callers.length === 0 && !isFile) {
      caveats.push("No callers are resolved in the index — this may be an entry point, an exported API, or reached only through dynamic dispatch.");
    }
    if (callees.some((c) => c.edge.confidence < 1)) {
      caveats.push("Some edges rely on name-based resolution (confidence below 1.0); re-exports or aliases can hide real call sites.");
    }
    if (node.isAsync) {
      caveats.push("Asynchronous: callers must await the result or handle the returned promise.");
    }
    if (caveats.length === 0) {
      caveats.push("Static analysis only — runtime wiring such as dependency injection or string-keyed lookups is not reflected here.");
    }

    const citations: Citation[] = [
      { nodeId: node.id, file: node.filePath, startLine: node.startLine, endLine: node.endLine, label: node.name },
    ];
    for (const c of callers.slice(0, 2)) {
      citations.push({ nodeId: c.node.id, file: c.node.filePath, startLine: c.node.startLine, endLine: c.node.endLine, label: `${c.edge.kind} caller` });
    }
    for (const c of callees.slice(0, 2)) {
      citations.push({ nodeId: c.node.id, file: c.node.filePath, startLine: c.node.startLine, endLine: c.node.endLine, label: `${c.edge.kind} target` });
    }
    citations.push({ file: node.filePath, startLine: 1, endLine: 3, label: "module header" });

    return {
      purpose,
      inputs,
      outputs,
      sideEffects,
      steps,
      caveats,
      citations,
      confidence: callerNames.length + calleeNames.length >= 2 ? "high" : "medium",
    };
  };

  const buildFolderBrief = (folder: string): Brief => {
    const payload = buildMap(2);
    const mod = payload.modules.find((m) => m.path === folder);
    const label = folder === "." ? "The project root" : folder;
    const external = payload.links.filter((l) => l.source === folder || l.target === folder);
    const usedBy = external.filter((l) => l.target === folder);
    const uses = external.filter((l) => l.source === folder);
    const files = mod?.files ?? [];
    const sample = files.slice(0, 3).map((f) => f.name);
    const purpose = mod
      ? `${label} is a module of ${mod.fileCount} files and ${mod.symbolCount} symbols${usedBy.length ? `, depended on by ${mod.dependents} other module${mod.dependents === 1 ? "" : "s"}` : " with no incoming module dependencies"}. It concentrates ${files.length > 3 ? `${sample.slice(0, 2).join(", ")} and similar files` : sample.join(", ") || "project files"}, making it a natural boundary for understanding or refactoring.`
      : `${label} groups part of the codebase; no module summary was resolved at the current map depth.`;
    const inputs: Brief["inputs"] = uses.slice(0, 3).map((l) => ({
      name: l.target,
      meaning: `Imported by this module through ${l.count} edge${l.count === 1 ? "" : "s"} (${Object.keys(l.kinds).join(", ")}).`,
      source: l.pairs[0]?.from ?? l.source,
    }));
    if (inputs.length === 0) {
      inputs.push({ name: "—", meaning: "No outgoing module dependencies detected at this depth.", source: null });
    }
    const outputs = usedBy.length
      ? `Exposes symbols consumed by ${usedBy.map((l) => l.source).join(", ")} through ${usedBy.reduce((sum, l) => sum + l.count, 0)} cross-module edges.`
      : "Acts as an entry layer: nothing else in the indexed graph depends on it yet.";
    const sideEffects: string[] = [];
    if (files.some((f) => /runner|ipc|config/.test(f.name))) {
      sideEffects.push("Contains modules that perform I/O or spawn local agent processes (runner, ipc, config).");
    }
    const steps: string[] = [
      `Load or change the ${mod?.fileCount ?? files.length} files in this folder, starting with ${sample[0] ?? "the entry file"}.`,
      uses.length ? `Keep its dependencies on ${uses.map((l) => l.target).slice(0, 3).join(", ")} in mind.` : "It has no outgoing dependencies at this depth, so it is safe to read bottom-up.",
      `Validate edits with the ${folder.startsWith("tests") || folder === "." ? "test suite" : "callers"} — ${usedBy.length} module${usedBy.length === 1 ? "" : "s"} import from here.`,
    ];
    const caveats = [
      "Folder summaries aggregate files at the selected map depth; re-run with another depth to see finer-grained modules.",
      "Mock brief generated in browser preview mode.",
    ];
    const citations: Citation[] = files.slice(0, 3).map((f) => {
      const fid = graph.fileNodeId.get(f.path);
      const fnode = fid ? graph.nodes.get(fid) : null;
      return {
        nodeId: fid ?? null,
        file: f.path,
        startLine: 1,
        endLine: Math.min(6, fnode?.endLine ?? 6),
        label: f.name,
      };
    });
    return { purpose, inputs, outputs, sideEffects, steps, caveats, citations, confidence: mod ? "medium" : "low" };
  };

  const buildBrief = (targetKind: TargetKind, targetId: string): Brief => {
    if (targetKind === "folder") return buildFolderBrief(targetId);
    const node = graph.nodes.get(targetId);
    if (!node) throw new Error(`Unknown explain target: ${targetId}`);
    return buildNodeBrief(node, targetId);
  };

  const makeRecord = (targetKind: TargetKind, targetId: string, agent: AgentId, brief: Brief, rev = revision): AnnotationRecord => ({
    id: `ann-${hashId(`${targetKind}:${targetId}:${rev}:${agent}`)}`,
    targetKind,
    targetId,
    kind: targetKind === "node" ? "brief" : "folder_summary",
    contentHash: contentHashFor(targetKind, targetId, rev),
    payload: brief,
    agent,
    model: MODELS[agent] ?? null,
    createdAt: Math.floor(Date.now() / 1000),
    fresh: true,
  });

  const seed = () => {
    const mountApp = graph.idByKey.get("mountApp");
    if (mountApp) {
      const brief = buildBrief("node", mountApp);
      const rec = makeRecord("node", mountApp, "claude", brief, 0);
      rec.createdAt = Math.floor(Date.now() / 1000) - 300;
      annotations.set(`node:${mountApp}`, rec);
    }
    const briefPanel = graph.idByKey.get("BriefPanel");
    if (briefPanel) {
      const brief = buildBrief("node", briefPanel);
      const rec = makeRecord("node", briefPanel, "codex", brief, 0);
      rec.createdAt = Math.floor(Date.now() / 1000) - 86400;
      // Seeded stale: hash from an older revision so `fresh` is false until regenerated.
      rec.contentHash = contentHashFor("node", briefPanel, -1);
      annotations.set(`node:${briefPanel}`, rec);
    }
    // A pre-existing thread on mountApp so the Ask panel has content to render.
    if (mountApp) {
      const tid = hashId("thread:mountApp:1");
      const t0 = Math.floor(Date.now() / 1000) - 240;
      const userMsg: ThreadMessage = {
        id: hashId("msg:1:user"),
        threadId: tid,
        role: "user",
        content: "Why does mounting create the store before building the graph?",
        citations: [],
        createdAt: t0,
      };
      const answer = [
        "`mountApp` creates the store before doing anything else so every later step shares one state object.",
        "",
        "- **Store first** — `createStore(initial)` clones the history array so navigation is not shared between mounts.",
        "- **Graph next** — `new GraphIndex(store)` followed by `await graph.build()` indexes the symbols the UI will display.",
        "- **Render last** — `GraphView` and `renderInspector` receive the same graph instance, so a selection made in the graph is visible to the inspector.",
        "",
        "```ts",
        "const store = createStore(settings);",
        "const graph = new GraphIndex(store);",
        "await graph.build();",
        "```",
        "",
        "In short: state is created once, the graph reads from it, and the UI is wired against that graph.",
      ].join("\n");
      const assistantMsg: ThreadMessage = {
        id: hashId("msg:1:assistant"),
        threadId: tid,
        role: "assistant",
        content: answer,
        citations: [
          { nodeId: mountApp, file: "src/app.tsx", startLine: 18, endLine: 24, label: "mountApp" },
          { nodeId: graph.idByKey.get("createStore") ?? null, file: "src/app.tsx", startLine: 14, endLine: 16, label: "createStore" },
        ],
        createdAt: t0 + 8,
      };
      threads.set(tid, {
        info: {
          id: tid,
          targetKind: "node",
          targetId: mountApp,
          title: "Why does mounting create the store first?",
          agent: "claude",
          sessionId: null,
          createdAt: t0,
          updatedAt: t0 + 8,
        },
        messages: [userMsg, assistantMsg],
      });
    }
  };

  /* ------------------------------- index ---------------------------------- */

  const runIndex = async (): Promise<IndexSummary> => {
    const total = FILES.length;
    const progress = (p: IndexProgress) => {
      void emit("index:progress", p);
    };
    progress({ phase: "scanning", current: 0, total: 0, currentFile: null, message: "Walking project files" });
    await sleep(260);
    for (let i = 0; i < total; i++) {
      progress({ phase: "extracting", current: i + 1, total, currentFile: FILES[i].path, message: null });
      await sleep(70);
    }
    progress({ phase: "resolving", current: 0, total: 0, currentFile: null, message: "Resolving imports and call sites" });
    await sleep(460);
    progress({ phase: "done", current: total, total, currentFile: null, message: "Index complete" });
    revision += 1;
    indexedAt = Math.floor(Date.now() / 1000);
    if (project) project = { ...project, indexed: true };
    return {
      filesIndexed: total,
      filesSkipped: 2,
      nodes: graph.nodes.size,
      edges: graph.edges.length,
      unresolved: 3,
      durationMs: 2050,
      errors: ["src/ui/legacy.tsx: skipped (excluded by .gitignore)"],
    };
  };

  /* -------------------------------- stats --------------------------------- */

  const stats = (): GraphStats => {
    const nodesByKind: Record<string, number> = {};
    for (const n of graph.nodes.values()) nodesByKind[n.kind] = (nodesByKind[n.kind] ?? 0) + 1;
    const edgesByKind: Record<string, number> = {};
    for (const e of graph.edges) edgesByKind[e.kind] = (edgesByKind[e.kind] ?? 0) + 1;
    return {
      files: FILES.length,
      nodes: graph.nodes.size,
      edges: graph.edges.length,
      nodesByKind,
      edgesByKind,
      lastIndexedAt: indexedAt,
      dbSizeBytes: 528384,
    };
  };

  const requireProject = () => {
    if (!project) throw new Error("No project is open");
    return project;
  };

  /* -------------------------------- search -------------------------------- */

  const search = (query: string, limit: number): SearchHit[] => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const hits: SearchHit[] = [];
    for (const n of graph.nodes.values()) {
      const name = n.name.toLowerCase();
      const qn = n.qualifiedName.toLowerCase();
      const fp = n.filePath.toLowerCase();
      let score = 0;
      if (name === q) score = 4;
      else if (name.startsWith(q)) score = 2.6;
      else if (name.includes(q)) score = 1.8;
      if (n.kind === "file" && fp === q) score = Math.max(score, 4);
      if (qn.includes(q)) score = Math.max(score, 1.1);
      if (fp.includes(q) && n.kind === "file") score = Math.max(score, 1.3);
      if (n.signature && n.signature.toLowerCase().includes(q)) score = Math.max(score, 0.6);
      if (score > 0) hits.push({ node: toRef(n), score });
    }
    hits.sort((a, b) => b.score - a.score || a.node.name.length - b.node.name.length || a.node.name.localeCompare(b.node.name));
    return hits.slice(0, Math.max(1, limit));
  };

  /* ------------------------------- impact --------------------------------- */

  const impact = (id: string, depth: number, direction: "incoming" | "outgoing"): ImpactResult => {
    const rootNode = graph.nodes.get(id);
    if (!rootNode) throw new Error(`Node not found: ${id}`);
    const maxDepth = Math.min(3, Math.max(1, depth));
    const used = graph.edges.filter((e) => e.kind !== "contains" && e.kind !== "exports");
    const adj = new Map<string, EdgeInfo[]>();
    for (const e of used) {
      const from = direction === "incoming" ? e.target : e.source;
      const list = adj.get(from);
      if (list) list.push(e);
      else adj.set(from, [e]);
    }
    const depthOf = new Map<string, number>([[id, 0]]);
    let frontier = [id];
    const foundNodes: ImpactNode[] = [];
    for (let d = 1; d <= maxDepth; d++) {
      const next: string[] = [];
      for (const cur of frontier) {
        for (const e of adj.get(cur) ?? []) {
          const other = direction === "incoming" ? e.source : e.target;
          if (depthOf.has(other)) continue;
          depthOf.set(other, d);
          const n = graph.nodes.get(other);
          if (!n) continue;
          foundNodes.push({ node: toRef(n), depth: d });
          next.push(other);
        }
      }
      frontier = next;
      if (frontier.length === 0) break;
    }
    const visited = new Set<string>([id, ...foundNodes.map((n) => n.node.id)]);
    const edges = used.filter((e) => visited.has(e.source) && visited.has(e.target) && depthOf.has(e.source) && depthOf.has(e.target));
    foundNodes.sort((a, b) => a.depth - b.depth || a.node.name.localeCompare(b.node.name));
    return { root: toRef(rootNode), direction, nodes: foundNodes, edges, truncated: false };
  };

  /* ------------------------------ path search ------------------------------ */

  const findPath = (fromId: string, toId: string, maxDepth: number): PathResult | null => {
    const from = graph.nodes.get(fromId);
    const to = graph.nodes.get(toId);
    if (!from || !to) throw new Error("Unknown symbol in path request");
    const used = graph.edges.filter((e) => e.kind !== "contains" && e.kind !== "exports");
    if (fromId === toId) return { from: toRef(from), to: toRef(to), nodes: [toRef(from)], edges: [] };
    const outgoing = new Map<string, EdgeInfo[]>();
    for (const e of used) {
      const list = outgoing.get(e.source);
      if (list) list.push(e);
      else outgoing.set(e.source, [e]);
    }
    const limit = Math.max(1, maxDepth);
    const prev = new Map<string, { node: string; edge: EdgeInfo }>();
    const seen = new Set<string>([fromId]);
    let frontier = [fromId];
    for (let d = 1; d <= limit && frontier.length; d++) {
      const next: string[] = [];
      for (const cur of frontier) {
        for (const e of outgoing.get(cur) ?? []) {
          if (seen.has(e.target)) continue;
          seen.add(e.target);
          prev.set(e.target, { node: cur, edge: e });
          if (e.target === toId) {
            const nodes: NodeRef[] = [];
            const edges: EdgeInfo[] = [];
            let cursor = toId;
            while (cursor !== fromId) {
              const n = graph.nodes.get(cursor);
              const p = prev.get(cursor);
              if (!n || !p) return null;
              nodes.unshift(toRef(n));
              edges.unshift(p.edge);
              cursor = p.node;
            }
            nodes.unshift(toRef(from));
            return { from: toRef(from), to: toRef(to), nodes, edges };
          }
          next.push(e.target);
        }
      }
      frontier = next;
    }
    return null;
  };

  /* --------------------------- entry points & paths ------------------------ */

  const ENTRY_TRAVERSAL_KINDS = new Set<EdgeKind>(["calls", "references", "instantiates"]);
  const ENTRY_REACH_KINDS = new Set<EdgeKind>(["calls", "references", "instantiates", "imports"]);
  const ROOT_KIND_RANK: Record<EntryRootKind, number> = { test: 0, "top-level": 1, root: 2 };

  /** Incoming traversal edges (calls / references / instantiates) with an existing source node. */
  const traversalIncoming = (id: string): EdgeInfo[] =>
    graph.edges.filter(
      (e) => e.target === id && ENTRY_TRAVERSAL_KINDS.has(e.kind) && graph.nodes.has(e.source),
    );

  /** Distinct non-file nodes reachable from a file node within depth 4 over calls/references/instantiates/imports. */
  const reachableCount = (fromId: string): number => {
    const seen = new Set<string>([fromId]);
    const reached = new Set<string>();
    let frontier: string[] = [fromId];
    for (let depth = 1; depth <= 4 && frontier.length > 0; depth++) {
      const next: string[] = [];
      for (const cur of frontier) {
        for (const e of graph.edges) {
          if (e.source !== cur || !ENTRY_REACH_KINDS.has(e.kind)) continue;
          if (seen.has(e.target)) continue;
          seen.add(e.target);
          const n = graph.nodes.get(e.target);
          if (!n) continue;
          if (n.kind !== "file") reached.add(n.id);
          next.push(e.target);
        }
      }
      frontier = next;
    }
    return reached.size;
  };

  const entryPoints = (limit: number): EntryPointsPayload => {
    const cap = Math.max(1, Math.min(50, Math.round(limit) || 8));
    const topLevel: EntryPointFile[] = [];
    const tests: EntryPointFile[] = [];
    for (const f of graph.nodes.values()) {
      if (f.kind !== "file") continue;
      const callCount = outgoingOf(f.id).filter((e) => e.kind === "calls").length;
      const entry: EntryPointFile = { node: toRef(f), callCount, reaches: reachableCount(f.id) };
      if (isTestPath(f.filePath)) tests.push(entry);
      else if (callCount > 0) topLevel.push(entry);
    }
    const byFile = (a: EntryPointFile, b: EntryPointFile) =>
      b.callCount - a.callCount ||
      b.reaches - a.reaches ||
      a.node.name.localeCompare(b.node.name) ||
      a.node.filePath.localeCompare(b.node.filePath);
    topLevel.sort(byFile);
    tests.sort(byFile);

    const hubs: EntryHub[] = [];
    for (const n of graph.nodes.values()) {
      if (n.kind === "file") continue;
      const dependents = new Set<string>();
      for (const e of graph.edges) {
        if (e.target !== n.id || !ENTRY_TRAVERSAL_KINDS.has(e.kind)) continue;
        if (e.source === n.id || !graph.nodes.has(e.source)) continue;
        dependents.add(e.source);
      }
      if (dependents.size > 0) hubs.push({ node: toRef(n), dependents: dependents.size });
    }
    hubs.sort(
      (a, b) =>
        b.dependents - a.dependents ||
        a.node.name.localeCompare(b.node.name) ||
        a.node.filePath.localeCompare(b.node.filePath) ||
        a.node.id.localeCompare(b.node.id),
    );

    return {
      topLevel: topLevel.slice(0, cap),
      tests: tests.slice(0, cap),
      hubs: hubs.slice(0, cap),
    };
  };

  /** Reverse BFS from the target over incoming calls/references/instantiates to upstream entry roots. */
  const entryPaths = (targetId: string, maxPaths: number): EntryPath[] => {
    const target = graph.nodes.get(targetId);
    if (!target) return [];
    const cap = Math.max(1, Math.min(20, Math.round(maxPaths) || 6));
    const targetRef = toRef(target);
    const rootKinds = new Map<string, EntryRootKind>();
    const nextOf = new Map<string, { next: string; edge: EdgeInfo }>();

    if (target.kind === "file") {
      rootKinds.set(target.id, isTestPath(target.filePath) ? "test" : "top-level");
    } else if (traversalIncoming(target.id).length === 0) {
      rootKinds.set(target.id, isTestPath(target.filePath) ? "test" : "root");
    } else {
      const visited = new Set<string>([target.id]);
      const queue: string[] = [target.id];
      let head = 0;
      while (head < queue.length) {
        const cur = queue[head++];
        for (const e of traversalIncoming(cur)) {
          const src = graph.nodes.get(e.source);
          if (!src || src.id === target.id) continue;
          if (src.kind === "file") {
            // File nodes are terminal roots: module-level code or a test file.
            if (!nextOf.has(src.id)) nextOf.set(src.id, { next: cur, edge: e });
            if (!rootKinds.has(src.id)) {
              rootKinds.set(src.id, isTestPath(src.filePath) ? "test" : "top-level");
            }
            continue;
          }
          if (visited.has(src.id)) continue;
          visited.add(src.id);
          nextOf.set(src.id, { next: cur, edge: e });
          if (traversalIncoming(src.id).length === 0) {
            rootKinds.set(src.id, isTestPath(src.filePath) ? "test" : "root");
            continue;
          }
          queue.push(src.id);
        }
      }
    }

    const results: EntryPath[] = [];
    for (const [rootId, rootKind] of rootKinds) {
      const rootNode = graph.nodes.get(rootId);
      if (!rootNode) continue;
      if (rootId === target.id) {
        results.push({
          entry: targetRef,
          rootKind,
          path: { from: targetRef, to: targetRef, nodes: [targetRef], edges: [] },
        });
        continue;
      }
      const nodes: NodeRef[] = [];
      const edges: EdgeInfo[] = [];
      let cursor = rootId;
      let guard = 0;
      while (cursor !== target.id && guard <= graph.nodes.size + 2) {
        guard += 1;
        const curNode = graph.nodes.get(cursor);
        const step = nextOf.get(cursor);
        if (!curNode || !step) {
          cursor = "";
          break;
        }
        nodes.push(toRef(curNode));
        edges.push(step.edge);
        cursor = step.next;
      }
      if (cursor !== target.id || nodes.length === 0) continue;
      nodes.push(targetRef);
      const entryRef = nodes[0];
      results.push({
        entry: entryRef,
        rootKind,
        path: { from: entryRef, to: targetRef, nodes, edges },
      });
    }

    results.sort(
      (a, b) =>
        ROOT_KIND_RANK[a.rootKind] - ROOT_KIND_RANK[b.rootKind] ||
        a.path.nodes.length - b.path.nodes.length ||
        a.entry.name.localeCompare(b.entry.name) ||
        a.entry.filePath.localeCompare(b.entry.filePath) ||
        a.entry.id.localeCompare(b.entry.id),
    );
    return results.slice(0, cap);
  };

  const fileNodeFor = (filePath: string): NodeRef | null => {
    const norm = String(filePath ?? "")
      .replace(/\\/g, "/")
      .replace(/^\.\//, "");
    const id = graph.fileNodeId.get(norm);
    if (!id) return null;
    const node = graph.nodes.get(id);
    return node ? toRef(node) : null;
  };

  /* --------------------------------- map ---------------------------------- */

  const modulePathFor = (filePath: string, depth: number): string => {
    const dir = dirName(filePath);
    if (!dir) return ".";
    const parts = dir.split("/").slice(0, depth);
    return parts.join("/") || ".";
  };

  const buildMap = (depth: number): MapPayload => {
    const mods = new Map<string, { files: Set<string>; symbols: number }>();
    for (const file of FILES) {
      const mp = modulePathFor(file.path, depth);
      let entry = mods.get(mp);
      if (!entry) {
        entry = { files: new Set(), symbols: 0 };
        mods.set(mp, entry);
      }
      entry.files.add(file.path);
      entry.symbols += file.symbols.length;
    }
    const links = new Map<string, ModuleLink>();
    for (const e of graph.edges) {
      if (e.kind === "contains" || e.kind === "exports") continue;
      const a = graph.nodes.get(e.source);
      const b = graph.nodes.get(e.target);
      if (!a || !b) continue;
      const sm = modulePathFor(a.filePath, depth);
      const tm = modulePathFor(b.filePath, depth);
      if (sm === tm) continue;
      const key = `${sm}->${tm}`;
      let link = links.get(key);
      if (!link) {
        link = { source: sm, target: tm, count: 0, declared: 0, kinds: {}, pairs: [] };
        links.set(key, link);
      }
      link.count += 1;
      link.kinds[e.kind] = (link.kinds[e.kind] ?? 0) + 1;
      const exists = link.pairs.some((p) => p.from === a.filePath && p.to === b.filePath && p.kind === e.kind);
      if (!exists) {
        link.pairs.push({ from: a.filePath, to: b.filePath, kind: e.kind });
        link.declared += 1;
      }
    }
    const dependents = new Map<string, number>();
    for (const l of links.values()) dependents.set(l.target, (dependents.get(l.target) ?? 0) + 1);
    const modules: ModuleNode[] = Array.from(mods.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([path, entry]) => ({
        id: `mod:${path}`,
        label: path === "." ? "project root" : path,
        path,
        fileCount: entry.files.size,
        symbolCount: entry.symbols,
        dependents: dependents.get(path) ?? 0,
        files: Array.from(entry.files)
          .sort()
          .map((p) => ({ path: p, name: baseName(p) })),
      }));
    const linkList = Array.from(links.values()).sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target));
    return {
      root: project?.root ?? "/Users/demo/acme-web",
      depth,
      modules,
      links: linkList,
      totalFiles: FILES.length,
      excludedUncertain: 0,
    };
  };

  /* ------------------------------ file tree ------------------------------- */

  const fileTree = (): FileTreeNode[] => {
    const rootChildren: FileTreeNode[] = [];
    const dirMap = new Map<string, FileTreeNode>();
    const ensureDir = (path: string): FileTreeNode => {
      const existing = dirMap.get(path);
      if (existing) return existing;
      const parentPath = dirName(path);
      const node: FileTreeNode = {
        path,
        name: baseName(path),
        isDir: true,
        children: [],
        nodeCount: 0,
      };
      dirMap.set(path, node);
      if (parentPath) ensureDir(parentPath).children.push(node);
      else rootChildren.push(node);
      return node;
    };
    for (const file of FILES) {
      const parent = dirName(file.path);
      const parentNode = parent ? ensureDir(parent) : null;
      const symCount = file.symbols.length;
      const fnode: FileTreeNode = {
        path: file.path,
        name: baseName(file.path),
        isDir: false,
        children: [],
        nodeCount: symCount,
      };
      if (parentNode) parentNode.children.push(fnode);
      else rootChildren.push(fnode);
    }
    const sum = (n: FileTreeNode): number => {
      if (!n.isDir) return n.nodeCount;
      n.nodeCount = n.children.reduce((s, c) => s + sum(c), 0);
      return n.nodeCount;
    };
    const root: FileTreeNode = {
      path: ".",
      name: project?.name ?? "project",
      isDir: true,
      children: rootChildren.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1)),
      nodeCount: 0,
    };
    sum(root);
    return [root];
  };

  /* ------------------------------- explain -------------------------------- */

  const runExplain = async (args: Record<string, unknown>): Promise<AnnotationRecord> => {
    const requestId = String(args.requestId ?? "");
    const targetKind = (args.targetKind === "folder" ? "folder" : "node") as TargetKind;
    const targetId = String(args.targetId ?? "");
    const agent = (String(args.agent ?? "claude") as AgentId) ?? "claude";
    const force = Boolean(args.force);
    const key = `${targetKind}:${targetId}`;
    const existing = annotations.get(key);
    const agentInfo = agents.find((a) => a.id === agent);
    if (!agentInfo || !agentInfo.installed) {
      emitExplain({ requestId, type: "error", message: `${agent} is not installed` });
      throw new Error(`${agent} is not installed`);
    }
    emitExplain({ requestId, type: "status", message: existing && existing.fresh && !force ? "Using cached brief" : "Reading graph context" });
    await sleep(120);
    if (existing && existing.fresh && !force) {
      emitExplain({ requestId, type: "done", record: existing });
      return existing;
    }
    emitExplain({ requestId, type: "status", message: `Waiting for ${agentInfo.name}` });
    const brief = buildBrief(targetKind, targetId);
    const raw = JSON.stringify(brief, null, 2);
    const chunkSize = 48;
    for (let i = 0; i < raw.length; i += chunkSize) {
      if (cancelled.has(requestId)) {
        cancelled.delete(requestId);
        emitExplain({ requestId, type: "error", message: "Cancelled by user" });
        throw new Error("Cancelled by user");
      }
      emitExplain({ requestId, type: "chunk", delta: raw.slice(i, i + chunkSize) });
      await sleep(26);
    }
    if (cancelled.has(requestId)) {
      cancelled.delete(requestId);
      emitExplain({ requestId, type: "error", message: "Cancelled by user" });
      throw new Error("Cancelled by user");
    }
    emitExplain({ requestId, type: "status", message: "Saving brief" });
    await sleep(140);
    const record = makeRecord(targetKind, targetId, agent, brief);
    annotations.set(key, record);
    emitExplain({ requestId, type: "done", record });
    return record;
  };

  /* --------------------------------- ask ---------------------------------- */

  const runAsk = async (args: Record<string, unknown>): Promise<AskResult> => {
    const requestId = String(args.requestId ?? "");
    const threadIdArg = typeof args.threadId === "string" ? args.threadId : null;
    const targetKind = (args.targetKind === "folder" ? "folder" : "node") as TargetKind;
    const targetId = String(args.targetId ?? "");
    const question = String(args.question ?? "");
    const agent = String(args.agent ?? "claude") as AgentId;
    const agentInfo = agents.find((a) => a.id === agent);
    if (!agentInfo || !agentInfo.installed) {
      emitAsk({ requestId, type: "error", message: `${agent} is not installed` });
      throw new Error(`${agent} is not installed`);
    }
    const now = Math.floor(Date.now() / 1000);
    let thread = threadIdArg ? threads.get(threadIdArg) : undefined;
    if (!thread) {
      const id = hashId(`thread:${targetKind}:${targetId}:${requestId}`);
      thread = {
        info: {
          id,
          targetKind,
          targetId,
          title: question.length > 46 ? `${question.slice(0, 45)}…` : question,
          agent,
          sessionId: null,
          createdAt: now,
          updatedAt: now,
        },
        messages: [],
      };
      threads.set(id, thread);
    }
    const targetNode = targetKind === "node" ? graph.nodes.get(targetId) : undefined;
    const targetName = targetNode?.name ?? (targetId === "." ? project?.name ?? "the project" : targetId);
    const detail = targetKind === "node" && targetNode ? detailFor(targetNode.id) : null;
    const callers = detail ? detail.incoming.filter((r) => r.edge.kind !== "contains" && r.edge.kind !== "exports") : [];
    const callees = detail ? detail.outgoing.filter((r) => r.edge.kind !== "contains" && r.edge.kind !== "exports") : [];
    const calleeNames = Array.from(new Set(callees.map((c) => c.node.name)));
    const callerNames = Array.from(new Set(callers.map((c) => c.node.name)));

    emitAsk({ requestId, type: "status", message: "Reading the target context" });
    await sleep(140);
    emitAsk({ requestId, type: "status", message: `${agentInfo.name} is thinking` });

    const answer = [
      `Short answer: **${targetName}** ${targetKind === "folder" ? "is best understood as a module boundary rather than a single unit." : "works as a thin coordinator around its callees."} Here is how it relates to your question:`,
      "",
      `> ${question.replace(/\n+/g, " ")}`,
      "",
      targetKind === "node"
        ? `- **Who calls it:** ${callerNames.length ? callerNames.slice(0, 4).map((n) => `\`${n}\``).join(", ") : "nothing else in the index"}.`
        : `- **What it contains:** ${(buildMap(2).modules.find((m) => m.path === targetId)?.files ?? []).slice(0, 4).map((f) => `\`${f.name}\``).join(", ") || "indexed files"}.`,
      targetKind === "node"
        ? `- **What it calls:** ${calleeNames.length ? calleeNames.slice(0, 4).map((n) => `\`${n}\``).join(", ") : "no resolved outgoing calls"}.`
        : "- **How to explore it:** open the Map view and click this module to see its dependencies.",
      `- **Where to look:** \`${targetNode?.filePath ?? targetId}\`${targetNode ? ` lines ${targetNode.startLine}–${targetNode.endLine}` : ""}.`,
      "",
      "```ts",
      targetNode
        ? (targetNode.signature ?? `// ${targetNode.name}`)
        : `// module: ${targetId}`,
      "// Generated by the browser mock backend — no real model was called.",
      "```",
      "",
      targetKind === "node"
        ? callerNames.length
          ? `If you change \`${targetName}\`, re-check ${callerNames.slice(0, 3).map((n) => `\`${n}\``).join(" and ")} first — they are the closest callers in the graph.`
          : `Nothing in the indexed graph calls \`${targetName}\` yet, so changes are low-risk for callers — look at its exported contract instead.`
        : `Start from the most depended-on file in \`${targetId}\` and follow its imports downward.`,
    ].join("\n");

    const chunks = answer.match(/[\s\S]{1,36}/g) ?? [answer];
    for (const chunk of chunks) {
      if (cancelled.has(requestId)) {
        cancelled.delete(requestId);
        emitAsk({ requestId, type: "error", message: "Cancelled by user" });
        throw new Error("Cancelled by user");
      }
      emitAsk({ requestId, type: "chunk", delta: chunk });
      await sleep(22);
    }
    if (cancelled.has(requestId)) {
      cancelled.delete(requestId);
      emitAsk({ requestId, type: "error", message: "Cancelled by user" });
      throw new Error("Cancelled by user");
    }

    const userMsg: ThreadMessage = {
      id: hashId(`msg:${thread.info.id}:${now}:user:${thread.messages.length}`),
      threadId: thread.info.id,
      role: "user",
      content: question,
      citations: [],
      createdAt: now,
    };
    const citations: Citation[] = [];
    if (targetNode) {
      citations.push({ nodeId: targetNode.id, file: targetNode.filePath, startLine: targetNode.startLine, endLine: targetNode.endLine, label: targetNode.name });
    }
    for (const c of callers.slice(0, 1)) {
      citations.push({ nodeId: c.node.id, file: c.node.filePath, startLine: c.node.startLine, endLine: c.node.endLine, label: "caller" });
    }
    const reply: ThreadMessage = {
      id: hashId(`msg:${thread.info.id}:${now}:assistant:${thread.messages.length}`),
      threadId: thread.info.id,
      role: "assistant",
      content: answer,
      citations,
      createdAt: now + 1,
    };
    thread.messages.push(userMsg, reply);
    thread.info = { ...thread.info, agent, updatedAt: now + 1 };
    threads.set(thread.info.id, thread);
    emitAsk({ requestId, type: "done", thread: thread.info, reply });
    return { thread: thread.info, reply };
  };

  /* ------------------------------ IPC router ------------------------------- */

  seed();

  mockIPC(
    async (cmd, payload) => {
      const args = (payload ?? {}) as Record<string, unknown>;
      switch (cmd) {
        case "get_project":
          return project;
        case "open_project": {
          const path = String(args.path ?? "/Users/demo/acme-web").replace(/\/+$/, "");
          const base = baseName(path) || "project";
          project = { root: path, name: base, indexed: false };
          indexedAt = null;
          return project;
        }
        case "index_project":
          return runIndex();
        case "get_stats": {
          requireProject();
          return stats();
        }
        case "search_nodes": {
          requireProject();
          return search(String(args.query ?? ""), Number(args.limit ?? 30));
        }
        case "get_node": {
          requireProject();
          return detailFor(String(args.id ?? ""));
        }
        case "get_source": {
          requireProject();
          const path = String(args.path ?? "");
          const lines = graph.fileLines.get(path);
          if (!lines) throw new Error(`Cannot read source: ${path}`);
          return {
            path,
            content: lines.join("\n"),
            language: FILES.find((f) => f.path === path)?.language ?? "ts",
            startLine: 1,
            endLine: lines.length,
            totalLines: lines.length,
          } satisfies SourceCode;
        }
        case "get_impact": {
          requireProject();
          return impact(String(args.id ?? ""), Number(args.depth ?? 2), args.direction === "outgoing" ? "outgoing" : "incoming");
        }
        case "find_path": {
          requireProject();
          return findPath(String(args.from ?? ""), String(args.to ?? ""), Number(args.maxDepth ?? 8));
        }
        case "get_map": {
          requireProject();
          return buildMap(Number(args.depth ?? 2));
        }
        case "get_file_tree": {
          requireProject();
          return fileTree();
        }
        case "get_file_node": {
          requireProject();
          return fileNodeFor(String(args.filePath ?? ""));
        }
        case "get_entry_points": {
          requireProject();
          return entryPoints(Number(args.limit ?? 8));
        }
        case "get_entry_paths": {
          requireProject();
          return entryPaths(String(args.targetId ?? ""), Number(args.maxPaths ?? 6));
        }
        case "detect_agents":
          return agents;
        case "get_settings":
          return settings;
        case "set_settings": {
          const next = (args.settings ?? {}) as Settings;
          settings = { ...settings, ...next };
          return settings;
        }
        case "get_annotation": {
          requireProject();
          const targetKind = (args.targetKind === "folder" ? "folder" : "node") as TargetKind;
          const targetId = String(args.targetId ?? "");
          const rec = annotations.get(`${targetKind}:${targetId}`);
          if (!rec) return null;
          return { ...rec, fresh: rec.contentHash === contentHashFor(targetKind, targetId) } satisfies AnnotationRecord;
        }
        case "explain_target":
          requireProject();
          return runExplain(args);
        case "cancel_explain": {
          const requestId = String(args.requestId ?? "");
          cancelled.add(requestId);
          return null;
        }
        case "list_threads": {
          requireProject();
          const targetKind = args.targetKind === "folder" ? "folder" : "node";
          const targetId = String(args.targetId ?? "");
          return Array.from(threads.values())
            .filter((t) => t.info.targetKind === targetKind && t.info.targetId === targetId)
            .map((t) => t.info)
            .sort((a, b) => b.updatedAt - a.updatedAt);
        }
        case "get_thread": {
          requireProject();
          const id = String(args.threadId ?? "");
          const t = threads.get(id);
          if (!t) throw new Error(`Thread not found: ${id}`);
          return { thread: t.info, messages: t.messages } satisfies ThreadDetail;
        }
        case "ask_question":
          requireProject();
          return runAsk(args);
        case "delete_thread": {
          requireProject();
          const id = String(args.threadId ?? "");
          if (!threads.has(id)) throw new Error(`Thread not found: ${id}`);
          threads.delete(id);
          return null;
        }
        case "list_worktrees":
          return mockWorktrees;
        case "create_agent_worktree": {
          const slug = String(args.slug ?? "agent-task")
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, "-")
            .replace(/^-|-$/g, "") || "agent-task";
          const branch = String(args.branch ?? `agent/${slug}`);
          const rel = `.worktrees/${slug}`;
          const info: WorktreeInfo = {
            path: `${project?.root ?? "/Users/demo/acme-web"}/${rel}`,
            relativePath: rel,
            branch,
            head: hashId(`${slug}:${Date.now()}`).slice(0, 7),
            isMain: false,
            dirtyFiles: 0,
          };
          mockWorktrees.push(info);
          return info;
        }
        case "get_worktree_diff": {
          const list: WorktreeChangedFile[] = [];
          return list;
        }
        case "commit_and_push_worktree": {
          await sleep(320);
          const wtPath = String(args.worktreePath ?? "");
          const push = Boolean(args.push);
          const createPr = Boolean(args.createPr);
          const wt = mockWorktrees.find((w) => w.relativePath === wtPath || w.path === wtPath);
          const branch = wt?.branch ?? "agent/feature";
          if (wt) wt.dirtyFiles = 0;
          const commitHash = hashId(`${wtPath}:${Date.now()}`).slice(0, 7);
          return {
            committed: true,
            commitHash,
            pushed: push,
            branch,
            prUrl: createPr ? `https://github.com/JasonHonKL/wecode/pull/new/${branch}` : null,
            summary: createPr
              ? `Committed (${commitHash}), pushed ${branch}, and opened PR.`
              : push
                ? `Committed (${commitHash}) & pushed ${branch} from ${wtPath}.`
                : `Committed (${commitHash}) in worktree ${wtPath}.`,
          } satisfies WorktreeSyncResult;
        }
        case "predict_prompt_paths": {
          const prompt = String(args.prompt ?? "").toLowerCase();
          const limit = Number(args.limit ?? 5);
          const stop = new Set([
            "the", "and", "for", "with", "that", "this", "from", "into", "when", "make",
            "add", "update", "fix", "modify", "change", "create", "new", "file", "function",
            "please", "help", "should", "need", "want", "agent", "work",
          ]);
          const tokens = Array.from(
            new Set(
              prompt
                .split(/[^a-z0-9_/]+/)
                .filter((t) => t.length >= 3 && !stop.has(t)),
            ),
          );
          const byFile = new Map<string, { score: number; symbols: string[]; reason: string }>();
          for (const tok of tokens) {
            for (const hit of search(tok, 10)) {
              const cur = byFile.get(hit.node.filePath) ?? {
                score: 0,
                symbols: [],
                reason: `Matches "${tok}" in code graph`,
              };
              cur.score += hit.score;
              if (
                hit.node.kind !== "file" &&
                !cur.symbols.includes(hit.node.name) &&
                cur.symbols.length < 3
              ) {
                cur.symbols.push(hit.node.name);
              }
              byFile.set(hit.node.filePath, cur);
            }
          }
          // Sensible fallback suggestions if prompt uses high-level concepts
          if (byFile.size === 0 && prompt.trim().length > 2) {
            byFile.set("src/core/config.ts", {
              score: 3,
              symbols: ["loadSettings", "saveSettings"],
              reason: "Core configuration & persistence boundary",
            });
            byFile.set("src/lib/ipc.ts", {
              score: 2.5,
              symbols: ["callBackend"],
              reason: "Shared backend IPC bridge",
            });
          }
          return Array.from(byFile.entries())
            .sort((a, b) => b[1].score - a[1].score)
            .slice(0, Math.max(1, limit))
            .map(([path, v]): PredictedPath => ({
              path,
              reason: v.reason,
              symbols: v.symbols,
              confidence: v.score >= 3 ? "high" : "medium",
            }));
        }
        case "load_pull_request": {
          await sleep(220);
          return {
            id: "pr-1",
            number: 1,
            title: "feat: multi-agent worktree Project Map, PR path review & compact nested explorer",
            author: "JasonHonKL",
            baseBranch: "main",
            headBranch: "feat/agent-pr-paths",
            summary:
              "Implements the Multi-Agent Worktree Project Map, PR Path Review, and Compact Nested File Explorer in an isolated worktree.",
            url: "https://github.com/JasonHonKL/wecode/pull/1",
            source: "github",
            sections: [
              {
                id: "pr-step-1",
                shortLabel: "Step 1",
                title: "1. Core Backend, IPC & Shared Logic",
                rationale: "Highest impact contracts and git worktree commands — review first.",
                risk: "high",
                reviewerAgent: "Graph",
                paths: [
                  {
                    path: "src-tauri/src/worktree.rs",
                    status: "added",
                    purpose: "Adds real git worktree & GitHub PR loader commands",
                    reviewNote: "Check path canonicalization prevents escaping .worktrees/.",
                    symbols: ["list_worktrees", "create_agent_worktree", "commit_and_push_worktree", "load_pull_request"],
                    operations: [
                      { op: "add", kind: "function", name: "create_agent_worktree", signature: "pub fn create_agent_worktree(...)", summary: "Creates isolated .worktrees/<slug> branch." },
                      { op: "add", kind: "function", name: "commit_and_push_worktree", signature: "pub fn commit_and_push_worktree(...)", summary: "Commits, pushes & opens PR from worktree." },
                      { op: "add", kind: "function", name: "load_pull_request", signature: "pub fn load_pull_request(...)", summary: "Loads GitHub PR or local git diff with graph symbols." },
                    ],
                    additions: 521,
                    deletions: 0,
                  },
                  {
                    path: "src/lib/agentWorkspace.ts",
                    status: "added",
                    purpose: "Shared store for agents, sub-agents, prompts & PR review",
                    reviewNote: "Verify overlap detection rolls up cleanly to parent folders.",
                    symbols: ["launchAgentWithWorktree", "syncAgentWorktreeGit", "loadLivePrReview"],
                    operations: [
                      { op: "add", kind: "function", name: "loadLivePrReview", signature: "loadLivePrReview(prRef?): Promise<PrReviewSession>", summary: "Loads real PR review into Project Map & panel." },
                    ],
                    additions: 947,
                    deletions: 0,
                  },
                  {
                    path: "src/lib/tree.ts",
                    status: "modified",
                    purpose: "Single-child folder chain compaction & nested path filter",
                    reviewNote: "Verify clicking intermediate segments selects the right folder.",
                    symbols: ["compactTreeNodes", "filterTreeNodes"],
                    operations: [
                      { op: "add", kind: "function", name: "compactTreeNodes", signature: "compactTreeNodes(nodes, enableCompact)", summary: "Folds nested single-child dirs onto one row." },
                    ],
                    additions: 118,
                    deletions: 7,
                  },
                ],
              },
              {
                id: "pr-step-2",
                shortLabel: "Step 2",
                title: "2. UI Views & Interactive Panels",
                rationale: "Project Map, Agents & PR panel, and Explorer sidebar.",
                risk: "medium",
                reviewerAgent: "Graph",
                paths: [
                  {
                    path: "src/components/views/AgentPlanGraphView.tsx",
                    status: "added",
                    purpose: "Whole-repo Project Map with file-grouped agent tags & zoom-in blueprint",
                    reviewNote: "Check fitView and zoom-in back navigation.",
                    symbols: ["AgentPlanGraphView", "FolderMapCard", "BlueprintFnCard"],
                    operations: [
                      { op: "add", kind: "function", name: "AgentPlanGraphView", signature: "AgentPlanGraphView(props)", summary: "Renders full Project Map + folder function zoom." },
                    ],
                    additions: 1108,
                    deletions: 0,
                  },
                  {
                    path: "src/components/AgentWatchPanel.tsx",
                    status: "added",
                    purpose: "Right panel for Agents, Prompts, Predicted Paths & PR Review",
                    reviewNote: "Confirm Load PR bar handles GitHub URLs and empty input cleanly.",
                    symbols: ["AgentWatchPanel"],
                    operations: [
                      { op: "add", kind: "function", name: "AgentWatchPanel", signature: "AgentWatchPanel(props)", summary: "Renders Agents & PR tabs with worktree actions." },
                    ],
                    additions: 854,
                    deletions: 0,
                  },
                ],
              },
            ],
          } satisfies LoadedPrReview;
        }
        case "plugin:dialog|open":
          return "/Users/demo/acme-web";
        default:
          throw new Error(`Mock backend does not implement command "${cmd}"`);
      }
    },
    { shouldMockEvents: true },
  );

}
