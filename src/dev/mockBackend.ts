// Dev-only in-browser mock of the Tauri backend.
// Enable with `?mock=1` (or `?mock=noagents`) on the Vite dev server: `npm run dev` →
// http://localhost:1420/?mock=1. It installs a fake IPC layer *beneath* src/lib/ipc.ts
// (via @tauri-apps/api/mocks), so the production bundle and real Tauri mode are unaffected.

import { mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { matchesAnyGlob } from "../lib/rules";
import type {
  AgentEvent,
  AgentId,
  AgentInfo,
  AgentRun,
  AnnotationRecord,
  AskEvent,
  AskResult,
  Brief,
  CallFlowPayload,
  Citation,
  DiffLine,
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
  LearnEvent,
  LearnModule,
  IndexSummary,
  ManagerChatReply,
  ManagerEvent,
  ManagerTask,
  MapPayload,
  ModuleLink,
  ModuleNode,
  NodeDetail,
  NodeInfo,
  NodeKind,
  NodeRef,
  OpenPullRequest,
  PathResult,
  PredictedPath,
  ProjectInfo,
  ReviewCommit,
  ReviewDiffPayload,
  ReviewFileSource,
  ReviewOverviewPayload,
  ReviewRule,
  ReviewRules,
  ReviewValidation,
  RuleHit,
  RuleResult,
  SearchHit,
  Settings,
  SourceCode,
  SymbolChange,
  SymbolChangeKind,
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
    // Nested single-child folder chain (features → checkout → billing) exercises the
    // sidebar's compact directory rows.
    path: "src/features/checkout/billing/invoice.ts",
    language: "ts",
    imports: [],
    lines: [
      "export interface InvoiceLine {",
      "  label: string;",
      "  amount: number;",
      "}",
      "",
      "export function formatInvoice(lines: InvoiceLine[]): string {",
      '  return lines.map((line) => `${line.label}: ${line.amount}`).join(", ");',
      "}",
    ],
    symbols: [
      { name: "InvoiceLine", kind: "interface", match: "export interface InvoiceLine", span: 4, exported: true, signature: "export interface InvoiceLine" },
      { name: "formatInvoice", kind: "function", match: "export function formatInvoice", span: 3, exported: true, signature: "export function formatInvoice(lines: InvoiceLine[]): string" },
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
  // Persist settings across reloads like the real backend does (dev convenience, e.g. UI language).
  const MOCK_SETTINGS_KEY = "wecode.mock.settings";
  const loadMockSettings = (): Settings => {
    try {
      const raw = window.localStorage.getItem(MOCK_SETTINGS_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === "object") return parsed as Settings;
      }
    } catch {
      // ignore malformed / unavailable storage
    }
    return { defaultAgent: "claude" };
  };
  let settings: Settings = loadMockSettings();
  const annotations = new Map<string, AnnotationRecord>();
  const threads = new Map<string, { info: ThreadInfo; messages: ThreadMessage[] }>();
  const cancelled = new Set<string>();
  const mockOpenPrs: OpenPullRequest[] = [
    {
      number: 148,
      title: "feat(agents): incremental graph layer cache & dirty subgraph diff",
      headBranch: "agent/graph-cache",
      baseBranch: "main",
      author: "JasonHonKL",
      url: "https://github.com/JasonHonKL/wecode/pull/148",
      isDraft: false,
      updatedAt: "2026-12-19T08:00:00Z",
      reviewDecision: null,
      mergeStateStatus: "CLEAN",
      worktreePath: "/Users/demo/acme-web/.worktrees/graph-cache",
      files: [
        { path: "src/core/graph.ts", additions: 48, deletions: 14 },
        { path: "src/core/index.ts", additions: 22, deletions: 6 },
        { path: "tests/graph.test.ts", additions: 31, deletions: 4 },
      ],
    },
    {
      number: 151,
      title: "feat(ui): live agent badges on Project Map & conflict warning",
      headBranch: "agent/ui-overlay",
      baseBranch: "main",
      author: "JasonHonKL",
      url: "https://github.com/JasonHonKL/wecode/pull/151",
      isDraft: true,
      updatedAt: "2026-12-19T07:40:00Z",
      reviewDecision: null,
      mergeStateStatus: "BLOCKED",
      worktreePath: "/Users/demo/acme-web/.worktrees/ui-overlay",
      files: [
        { path: "src/ui/GraphView.tsx", additions: 41, deletions: 18 },
        { path: "src/features/pr/review/checklist/pathWatcher.ts", additions: 86, deletions: 0 },
      ],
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
  const emitAgent = (e: AgentEvent) => {
    void emit("agent:event", e);
  };
  const emitManager = (e: ManagerEvent) => {
    void emit("manager:event", e);
  };
  const emitLearn = (e: LearnEvent) => {
    void emit("learn:event", e);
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

  const FLOW_EDGE_KINDS = new Set<EdgeKind>(["calls", "instantiates"]);

  /**
   * Branching outgoing call flow from `startId` over calls + instantiates, mirroring the
   * core command: root at depth 0, min-depth BFS, deterministic ordering, truncated when
   * deeper calls remain or the node cap is reached.
   */
  const callFlow = (startId: string, depth: number, maxNodes: number): CallFlowPayload => {
    const rootNode = graph.nodes.get(startId);
    if (!rootNode) throw new Error(`Node not found: ${startId}`);
    const maxDepth = Math.max(1, Math.min(6, Math.round(depth) || 3));
    const cap = Math.max(1, Math.min(500, Math.round(maxNodes) || 150));
    const rootRef = toRef(rootNode);

    const flowEdges = graph.edges.filter(
      (e) =>
        FLOW_EDGE_KINDS.has(e.kind) &&
        e.source !== e.target &&
        graph.nodes.has(e.source) &&
        graph.nodes.has(e.target),
    );
    const nodeKey = (id: string): string => {
      const n = graph.nodes.get(id) as NodeInfo;
      return `${n.name}\u0000${n.filePath}\u0000${id}`;
    };
    const outgoing = new Map<string, EdgeInfo[]>();
    for (const e of flowEdges) {
      const list = outgoing.get(e.source);
      if (list) list.push(e);
      else outgoing.set(e.source, [e]);
    }
    for (const list of outgoing.values()) {
      list.sort(
        (a, b) =>
          nodeKey(a.target).localeCompare(nodeKey(b.target)) ||
          a.kind.localeCompare(b.kind) ||
          (a.line ?? 0) - (b.line ?? 0),
      );
    }

    const depthById = new Map<string, number>([[startId, 0]]);
    const discovered: string[] = [startId];
    let frontier: string[] = [startId];
    let truncated = false;

    for (let d = 1; d <= maxDepth && frontier.length > 0; d++) {
      const next: string[] = [];
      for (const cur of frontier) {
        for (const e of outgoing.get(cur) ?? []) {
          if (depthById.has(e.target)) continue;
          if (depthById.size >= cap) {
            truncated = true;
            continue;
          }
          depthById.set(e.target, d);
          discovered.push(e.target);
          next.push(e.target);
        }
      }
      frontier = next;
    }

    // Depth-limit truncation: an outgoing flow edge from a visited node to an unvisited one.
    if (!truncated) {
      for (const id of discovered) {
        for (const e of outgoing.get(id) ?? []) {
          if (!depthById.has(e.target)) {
            truncated = true;
            break;
          }
        }
        if (truncated) break;
      }
    }

    const others = discovered
      .slice(1)
      .map((id) => ({ id, depth: depthById.get(id) as number }))
      .sort((a, b) => {
        const na = graph.nodes.get(a.id) as NodeInfo;
        const nb = graph.nodes.get(b.id) as NodeInfo;
        return (
          a.depth - b.depth ||
          na.name.localeCompare(nb.name) ||
          na.filePath.localeCompare(nb.filePath) ||
          a.id.localeCompare(b.id)
        );
      });

    const nodes: ImpactNode[] = [
      { node: rootRef, depth: 0 },
      ...others.map((o) => ({ node: toRef(graph.nodes.get(o.id) as NodeInfo), depth: o.depth })),
    ];

    const visitedEdges = flowEdges
      .filter((e) => depthById.has(e.source) && depthById.has(e.target))
      .sort(
        (a, b) =>
          nodeKey(a.source).localeCompare(nodeKey(b.source)) ||
          nodeKey(a.target).localeCompare(nodeKey(b.target)) ||
          a.kind.localeCompare(b.kind) ||
          (a.line ?? 0) - (b.line ?? 0),
      );

    return { root: rootRef, depth: maxDepth, nodes, edges: visitedEdges, truncated };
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

  /* --------------------------- worktrees & review -------------------------- */

  interface MockWorktreeSpec {
    relativePath: string;
    branch: string;
    head: string;
    dirtyFiles: number;
    base: string;
    /** Branch changes vs base; null simulates a worktree with no detectable base branch. */
    files: WorktreeChangedFile[] | null;
  }

  // Agent runs (Manager-spawned or manual) + their worktrees/logs. Persisted to
  // localStorage so old records survive a dev reload like the real backend store.
  const AGENT_RUNS_KEY = "wecode.mock.agentRuns";
  const loadStoredAgentRuns = (): { runs: AgentRun[]; logs: Record<string, string> } => {
    try {
      const raw = window.localStorage.getItem(AGENT_RUNS_KEY);
      if (!raw) return { runs: [], logs: {} };
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return { runs: [], logs: {} };
      const obj = parsed as { runs?: unknown; logs?: unknown };
      const runs = Array.isArray(obj.runs)
        ? obj.runs.filter(
            (r): r is AgentRun =>
              Boolean(r && typeof r === "object" && typeof (r as AgentRun).id === "string"),
          )
        : [];
      const logs =
        obj.logs && typeof obj.logs === "object"
          ? (obj.logs as Record<string, string>)
          : {};
      return { runs, logs };
    } catch {
      return { runs: [], logs: {} };
    }
  };
  const storedAgentState = loadStoredAgentRuns();
  const agentRuns: AgentRun[] = storedAgentState.runs.map((run) => {
    if (run.status !== "running" && run.status !== "queued") return run;
    return {
      ...run,
      status: "cancelled",
      finishedAt: run.finishedAt ?? Date.now(),
      error: run.error ?? "Stopped when the window reloaded",
    };
  });
  const agentRunLogs = new Map<string, string>();
  for (const [id, text] of Object.entries(storedAgentState.logs)) {
    if (typeof text === "string") agentRunLogs.set(id, text);
  }
  for (const run of agentRuns) if (!agentRunLogs.has(run.id)) agentRunLogs.set(run.id, "");
  const stoppedRunIds = new Set<string>();
  const persistAgentRuns = (): void => {
    try {
      const logs: Record<string, string> = {};
      for (const [id, text] of agentRunLogs) logs[id] = text;
      window.localStorage.setItem(AGENT_RUNS_KEY, JSON.stringify({ runs: agentRuns, logs }));
    } catch {
      // localStorage can be unavailable — keep the in-memory store.
    }
  };
  if (storedAgentState.runs.length > 0) persistAgentRuns();

  const MOCK_WORKTREES: MockWorktreeSpec[] = [
    {
      relativePath: ".worktrees/agent-pr-paths",
      branch: "feat/agent-pr-paths",
      head: "8f6833b",
      dirtyFiles: 0,
      base: "main",
      files: [
        { path: "README.md", status: "deleted", additions: 0, deletions: 12 },
        { path: "src/core/graph.ts", status: "modified", additions: 18, deletions: 6 },
        { path: "src/lib/search.ts", status: "modified", additions: 9, deletions: 3 },
        { path: "src/ui/Inspector.tsx", status: "added", additions: 24, deletions: 0 },
      ],
    },
    {
      relativePath: ".worktrees/fix-flow-camera",
      branch: "fix/flow-camera",
      head: "c41d2a9",
      dirtyFiles: 2,
      base: "main",
      files: [
        { path: "src/app.tsx", status: "modified", additions: 6, deletions: 2 },
        { path: "src/core/agents/runner.ts", status: "modified", additions: 3, deletions: 1 },
        // Not part of the mock graph — exercises the "not in the current index" note.
        { path: "src/ui/Camera.tsx", status: "added", additions: 31, deletions: 0 },
      ],
    },
    {
      relativePath: ".worktrees/graph-export",
      branch: "experiment/graph-export",
      head: "2b9e1d0",
      dirtyFiles: 1,
      base: "main",
      files: null,
    },
    {
      relativePath: ".worktrees/graph-cache",
      branch: "agent/graph-cache",
      head: "8a12c3d",
      dirtyFiles: 4,
      base: "main",
      files: [
        { path: "src/core/graph.ts", status: "modified", additions: 48, deletions: 14 },
        { path: "src/core/index.ts", status: "modified", additions: 22, deletions: 6 },
        { path: "tests/graph.test.ts", status: "modified", additions: 31, deletions: 4 },
      ],
    },
    {
      relativePath: ".worktrees/cli-stream",
      branch: "agent/cli-stream",
      head: "9b44e1a",
      dirtyFiles: 3,
      base: "main",
      files: [
        { path: "src/core/agents/runner.ts", status: "modified", additions: 35, deletions: 8 },
        { path: "src/core/agents/adapters.ts", status: "modified", additions: 18, deletions: 5 },
        { path: "src/lib/ipc.ts", status: "modified", additions: 12, deletions: 2 },
      ],
    },
    {
      relativePath: ".worktrees/ui-overlay",
      branch: "agent/ui-overlay",
      head: "c730f2b",
      dirtyFiles: 4,
      base: "main",
      files: [
        { path: "src/ui/GraphView.tsx", status: "modified", additions: 28, deletions: 6 },
        { path: "src/ui/Inspector.tsx", status: "modified", additions: 15, deletions: 4 },
        { path: "src/features/checkout/billing/invoice.ts", status: "modified", additions: 10, deletions: 2 },
      ],
    },
  ];

  const createdWorktrees: WorktreeInfo[] = [];
  const DEFAULT_PROJECT_ROOT = "/Users/demo/acme-web";

  const worktreeInfoList = (): WorktreeInfo[] => {
    const root = (requireProject().root || DEFAULT_PROJECT_ROOT).replace(/\/+$/, "") || DEFAULT_PROJECT_ROOT;
    const main: WorktreeInfo = {
      path: root,
      relativePath: ".",
      branch: "main",
      head: "4b2f1c8",
      isMain: true,
      dirtyFiles: 0,
    };
    const linked: WorktreeInfo[] = MOCK_WORKTREES.map((spec) => ({
      path: `${root}/${spec.relativePath}`,
      relativePath: spec.relativePath,
      branch: spec.branch,
      head: spec.head,
      isMain: false,
      dirtyFiles: spec.dirtyFiles,
    }));
    const extra: WorktreeInfo[] = createdWorktrees.map((w) => ({ ...w }));
    for (const run of agentRuns) {
      if (!run.worktreePath) continue;
      if (extra.some((w) => w.path === run.worktreePath)) continue;
      if (linked.some((w) => w.path === run.worktreePath)) continue;
      const relativePath = run.worktreePath.startsWith(`${root}/`)
        ? run.worktreePath.slice(root.length + 1)
        : `.worktrees/${run.slug}`;
      extra.push({
        path: run.worktreePath,
        relativePath,
        branch: run.branch,
        head: hashId(`${run.id}:${run.worktreePath}`).slice(0, 7),
        isMain: false,
        dirtyFiles: run.status === "succeeded" || run.status === "failed" ? 2 : 0,
      });
    }
    return [main, ...linked, ...extra];
  };

  /** Accepts either an absolute worktree path or its project-relative ".worktrees/<slug>" form. */
  const findWorktree = (worktreePath: string): WorktreeInfo | undefined => {
    const infos = worktreeInfoList();
    return infos.find((w) => w.path === worktreePath) ?? infos.find((w) => w.relativePath === worktreePath);
  };

  const agentRunSpecFor = (info: WorktreeInfo): MockWorktreeSpec | undefined => {
    const run = agentRuns.find((r) => r.worktreePath === info.path);
    if (!run) return undefined;
    const hay = `${run.title} ${run.prompt}`.toLowerCase();
    const files: WorktreeChangedFile[] = [
      { path: "src/lib/search.ts", status: "modified", additions: 18, deletions: 4 },
    ];
    if (/doc|flow|readme|guide/.test(hay)) {
      files.push({ path: "docs/flow.md", status: "added", additions: 36, deletions: 0 });
    } else if (/test/.test(hay)) {
      files.push({ path: "src/lib/search.test.ts", status: "added", additions: 42, deletions: 0 });
    } else {
      files.push({ path: "src/ui/Inspector.tsx", status: "modified", additions: 12, deletions: 3 });
    }
    return {
      relativePath: info.relativePath,
      branch: info.branch,
      head: info.head,
      dirtyFiles: files.length,
      base: "main",
      files,
    };
  };

  const worktreeSpecFor = (info: WorktreeInfo): MockWorktreeSpec | undefined =>
    MOCK_WORKTREES.find((spec) => spec.relativePath === info.relativePath) ??
    agentRunSpecFor(info);

  const MOCK_REVIEW_BRANCHES = [
    "experiment/graph-export",
    "feat/agent-pr-paths",
    "fix/flow-camera",
    "main",
    "origin/feat/agent-pr-paths",
    "origin/main",
  ];

  const reviewBranchesFor = (info: WorktreeInfo): string[] => {
    const locals = MOCK_REVIEW_BRANCHES.filter((b) => !b.includes("/") || !b.startsWith("origin/"));
    const remotes = MOCK_REVIEW_BRANCHES.filter((b) => b.startsWith("origin/"));
    const looksLocal = (b: string) => !b.startsWith("origin/");
    const sortedLocals = [...new Set(locals.filter(looksLocal))].sort((a, b) => a.localeCompare(b));
    const sortedRemotes = [...new Set(remotes)].sort((a, b) => a.localeCompare(b));
    const own = info.branch?.trim();
    const out = [...sortedLocals, ...sortedRemotes];
    if (own && !out.includes(own)) out.unshift(own);
    return out;
  };

  const mockCommit = (shortHash: string, subject: string, author: string, minutesAgo: number): ReviewCommit => ({
    hash: `${shortHash}${"0123456789abcdef0123456789abcdef0123456789".slice(shortHash.length)}`,
    shortHash,
    subject,
    author,
    date: Date.now() - minutesAgo * 60_000,
  });

  const reviewCommitsFor = (info: WorktreeInfo, baseArg: string): ReviewCommit[] => {
    let list: ReviewCommit[];
    if (info.relativePath.includes("agent-pr-paths")) {
      list = [
        mockCommit("8f6833b", "Add renderDiffPreview fixture for review", "Maya Chen", 38),
        mockCommit("2b9e1d4", "Handle non-positive limits in rankHits", "Leo Park", 126),
        mockCommit("c41d2a8", "Record edges when building the review index", "Maya Chen", 1540),
      ];
    } else if (info.relativePath.includes("fix-flow-camera")) {
      list = [
        mockCommit("c41d2a9", "Keep the Flow camera on the requested view", "Priya Nair", 55),
        mockCommit("9a4f2c1", "Normalize CLI output in AgentRunner.spawnCli", "Priya Nair", 290),
      ];
    } else if (info.relativePath.includes("graph-export")) {
      list = [];
    } else {
      const run = agentRuns.find((r) => r.worktreePath === info.path);
      if (run) {
        const ageMin = Math.max(1, Math.round((Date.now() - (run.finishedAt ?? run.createdAt)) / 60_000));
        list = [
          mockCommit(hashId(`${run.id}:head`).slice(0, 7), `feat: ${run.title}`, "WeCode Agent", ageMin),
          mockCommit(hashId(`${run.id}:base`).slice(0, 7), `chore: prepare ${run.slug} worktree`, "WeCode Agent", ageMin + 12),
        ];
      } else {
        const slug = info.relativePath.replace(/^\.worktrees\//, "").replace(/[-_]+/g, " ").trim() || "changes";
        list = [
          mockCommit(hashId(`${info.path}:commit`).slice(0, 7), `feat: ${slug}`, "WeCode Agent", 20),
        ];
      }
    }
    // Non-default bases show a different subset so base switches are visible in the UI.
    if (baseArg === "experiment/graph-export") return list.slice(0, Math.min(1, list.length));
    if (baseArg && baseArg !== "main" && baseArg !== "origin/main" && baseArg !== "master") {
      return list.slice(0, Math.min(2, list.length));
    }
    return list;
  };

  const predictPaths = (prompt: string, limit: number): PredictedPath[] => {
    const q = prompt.toLowerCase();
    const all: PredictedPath[] = [
      {
        path: "src/core/graph.ts",
        reason: q.includes("review")
          ? "Review flow reads the graph index when listing symbols for changed files."
          : "Graph building and symbol lookup live here.",
        symbols: ["GraphIndex", "computeLayers"],
        confidence: "high",
      },
      {
        path: "src/app.tsx",
        reason: "Wires views, selection state and file/symbol navigation.",
        symbols: ["mountApp", "selectNode"],
        confidence: "medium",
      },
      {
        path: "src/lib/search.ts",
        reason: "Symbol search fuels the palette and sidebar filters.",
        symbols: ["searchSymbols", "rankHits"],
        confidence: "medium",
      },
    ];
    const cap = Math.max(1, Math.min(20, Math.round(limit) || 5));
    return all.slice(0, cap);
  };

  /* ------------------------- symbol-level review data ---------------------- */

  const normalizeWorktreePath = (value: string): string =>
    value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");

  const mustRef = (key: string): NodeRef => {
    const id = graph.idByKey.get(key);
    const node = id ? graph.nodes.get(id) : undefined;
    if (!node) throw new Error(`Mock fixture node missing: ${key}`);
    return toRef(node);
  };

  const edgeBetween = (fromKey: string, toKey: string, kind: EdgeKind): EdgeInfo | null => {
    const source = graph.idByKey.get(fromKey);
    const target = graph.idByKey.get(toKey);
    if (!source || !target) return null;
    return (
      graph.edges.find(
        (e) => e.source === source && e.target === target && e.kind === kind,
      ) ?? null
    );
  };

  const collectEdges = (
    pairs: Array<[string, string, EdgeKind]>,
  ): EdgeInfo[] =>
    pairs
      .map(([from, to, kind]) => edgeBetween(from, to, kind))
      .filter((e): e is EdgeInfo => Boolean(e));

  const dCtx = (oldLine: number, newLine: number, text: string): DiffLine => ({
    kind: "ctx",
    text,
    oldLine,
    newLine,
  });
  const dAdd = (newLine: number, text: string): DiffLine => ({
    kind: "add",
    text,
    newLine,
    oldLine: null,
  });
  const dDel = (oldLine: number, text: string): DiffLine => ({
    kind: "del",
    text,
    oldLine,
    newLine: null,
  });
  const makeChange = (
    node: NodeRef,
    change: SymbolChangeKind,
    diff: DiffLine[],
  ): SymbolChange => ({
    node,
    change,
    additions: diff.filter((l) => l.kind === "add").length,
    deletions: diff.filter((l) => l.kind === "del").length,
    diff,
  });

  const buildAgentPrOverview = (): ReviewOverviewPayload => {
    const graphBuild = mustRef("GraphIndex.build");
    const rankHits = mustRef("rankHits");
    const searchSymbols = mustRef("searchSymbols");
    const mountApp = mustRef("mountApp");
    const indexRun = mustRef("indexProject.run");
    const chooseCitation = mustRef("chooseCitation");

    const addedInspector: NodeRef = {
      id: hashId("worktree:feat/agent-pr-paths:src/ui/Inspector.tsx:renderDiffPreview"),
      kind: "function",
      name: "renderDiffPreview",
      qualifiedName: "renderDiffPreview",
      filePath: "src/ui/Inspector.tsx",
      startLine: 32,
      endLine: 39,
      signature: "export function renderDiffPreview(lines: DiffLine[]): string",
      isExported: true,
    };
    const deletedLegacy: NodeRef = {
      id: hashId("base:feat/agent-pr-paths:src/core/graph.ts:legacyLayerSort"),
      kind: "function",
      name: "legacyLayerSort",
      qualifiedName: "legacyLayerSort",
      filePath: "src/core/graph.ts",
      startLine: 45,
      endLine: 50,
      signature: "function legacyLayerSort(ids: string[]): string[]",
      isExported: false,
    };

    const symbols: SymbolChange[] = [
      makeChange(graphBuild, "modified", [
        dCtx(9, 9, "  async build(): Promise<void> {"),
        dDel(10, '    const hits = await searchSymbols("");'),
        dAdd(10, '    const hits = await searchSymbols("", { includeTests: true });'),
        dAdd(11, "    this.lastBuildAt = Date.now();"),
        dCtx(11, 12, "    for (const hit of hits) this.nodes.set(hit.id, hit);"),
        dAdd(13, "    this.edges = hits.flatMap((hit) => hit.edges ?? []);"),
        dCtx(12, 14, "  }"),
      ]),
      makeChange(deletedLegacy, "deleted", [
        dDel(45, "function legacyLayerSort(ids: string[]): string[] {"),
        dDel(46, "  return [...ids].sort((a, b) => {"),
        dDel(47, '    const depth = (id: string) => id.split(".").length;'),
        dDel(48, "    return depth(a) - depth(b) || a.localeCompare(b);"),
        dDel(49, "  });"),
        dDel(50, "}"),
      ]),
      makeChange(rankHits, "modified", [
        dCtx(14, 14, "export function rankHits(hits: SearchResult[], limit: number): SearchResult[] {"),
        dDel(15, "  return [...hits].sort((a, b) => b.score - a.score).slice(0, limit);"),
        dAdd(15, "  if (limit <= 0) return [];"),
        dAdd(16, "  return [...hits].sort((a, b) => b.score - a.score).slice(0, limit);"),
        dCtx(16, 17, "}"),
      ]),
      makeChange(addedInspector, "added", [
        dAdd(32, "export function renderDiffPreview(lines: DiffLine[]): string {"),
        dAdd(33, "  const out: string[] = [];"),
        dAdd(34, "  for (const line of lines) {"),
        dAdd(35, '    const mark = line.kind === "add" ? "+" : line.kind === "del" ? "−" : " ";'),
        dAdd(36, "    out.push(`${mark} ${line.text}`);"),
        dAdd(37, "  }"),
        dAdd(38, '  return out.join("\\n");'),
        dAdd(39, "}"),
      ]),
    ];

    const files = [...(MOCK_WORKTREES[0].files ?? [])].sort((a, b) => a.path.localeCompare(b.path));
    const edges = collectEdges([
      ["mountApp", "GraphIndex.build", "calls"],
      ["indexProject.run", "GraphIndex.build", "calls"],
      ["GraphIndex.build", "searchSymbols", "calls"],
      ["chooseCitation", "rankHits", "calls"],
    ]);

    return {
      base: MOCK_WORKTREES[0].base,
      files,
      symbols,
      neighbors: [mountApp, indexRun, searchSymbols, chooseCitation],
      edges,
    };
  };

  const buildFixFlowOverview = (): ReviewOverviewPayload => {
    const mountApp = mustRef("mountApp");
    const spawnCli = mustRef("AgentRunner.spawnCli");
    const bootstrap = mustRef("bootstrap");
    const createStore = mustRef("createStore");
    const graphIndex = mustRef("GraphIndex");
    const graphView = mustRef("GraphView");
    const renderInspector = mustRef("renderInspector");
    const runExplain = mustRef("AgentRunner.runExplain");
    const runAsk = mustRef("AgentRunner.runAsk");
    const claudeAdapter = mustRef("claudeAdapter");
    const codexAdapter = mustRef("codexAdapter");

    const symbols: SymbolChange[] = [
      makeChange(mountApp, "modified", [
        dCtx(17, 17, "export async function mountApp(root: HTMLElement, settings: AppState): Promise<void> {"),
        dCtx(18, 18, "  const store = createStore(settings);"),
        dAdd(19, "  const view = readInitialView();"),
        dCtx(19, 20, "  const graph = new GraphIndex(store);"),
        dCtx(20, 21, "  await graph.build();"),
        dDel(21, "  GraphView(root, graph);"),
        dAdd(22, "  GraphView(root, graph, view);"),
        dCtx(22, 23, "  renderInspector(root, graph);"),
        dCtx(23, 24, "}"),
      ]),
      makeChange(spawnCli, "modified", [
        dCtx(17, 17, "  private async spawnCli(mode: string, id: string, count: number): Promise<string> {"),
        dDel(18, "    const adapter = claudeAdapter(id);"),
        dAdd(18, "    const adapter = claudeAdapter(id, { mode });"),
        dCtx(19, 19, "    const fallback = codexAdapter(id);"),
        dDel(20, "    return `${mode}:${id}:${count}:${adapter ?? fallback}`;"),
        dAdd(20, "    const output = adapter || fallback;"),
        dAdd(21, "    return `${mode}:${id}:${count}:${output.trim()}`;"),
        dCtx(21, 22, "  }"),
      ]),
    ];

    const files = [...(MOCK_WORKTREES[1].files ?? [])].sort((a, b) => a.path.localeCompare(b.path));
    const edges = collectEdges([
      ["bootstrap", "mountApp", "calls"],
      ["mountApp", "createStore", "calls"],
      ["mountApp", "GraphIndex", "instantiates"],
      ["mountApp", "GraphView", "calls"],
      ["mountApp", "renderInspector", "calls"],
      ["AgentRunner.runExplain", "AgentRunner.spawnCli", "calls"],
      ["AgentRunner.runAsk", "AgentRunner.spawnCli", "calls"],
      ["AgentRunner.spawnCli", "claudeAdapter", "calls"],
      ["AgentRunner.spawnCli", "codexAdapter", "calls"],
    ]);

    return {
      base: MOCK_WORKTREES[1].base,
      files,
      symbols,
      neighbors: [
        bootstrap,
        createStore,
        graphIndex,
        graphView,
        renderInspector,
        runExplain,
        runAsk,
        claudeAdapter,
        codexAdapter,
      ],
      edges,
    };
  };

  const AGENT_PR_OVERVIEW = buildAgentPrOverview();
  const FIX_FLOW_OVERVIEW = buildFixFlowOverview();

  const overviewFor = (info: WorktreeInfo, baseOverride?: unknown): ReviewOverviewPayload => {
    if (info.isMain) {
      throw new Error("Cannot compare the main worktree — pick a linked worktree under .worktrees/<name>.");
    }
    const spec = worktreeSpecFor(info);
    const baseArg = typeof baseOverride === "string" ? baseOverride.trim() : "";
    if (!spec) {
      return { base: baseArg || "main", files: [], symbols: [], neighbors: [], edges: [] };
    }
    if (spec.files === null) {
      throw new Error("No base branch found (looked for main and master). Create a main or master branch, then refresh.");
    }
    const files = [...spec.files].sort((a, b) => a.path.localeCompare(b.path));
    const template =
      spec.relativePath === ".worktrees/agent-pr-paths"
        ? AGENT_PR_OVERVIEW
        : spec.relativePath === ".worktrees/fix-flow-camera"
          ? FIX_FLOW_OVERVIEW
          : null;
    if (!template) {
      // Fallback for ad-hoc / agent-run worktrees: reuse symbols for changed files when known.
      const fileSet = new Set(files.map((f) => f.path));
      const symbols = AGENT_PR_OVERVIEW.symbols.filter((sym) => fileSet.has(sym.node.filePath));
      const keptIds = new Set(symbols.map((sym) => sym.node.id));
      const neighbors = AGENT_PR_OVERVIEW.neighbors.filter(
        (n) => keptIds.has(n.id) || fileSet.has(n.filePath),
      );
      const edges = AGENT_PR_OVERVIEW.edges.filter(
        (e) => keptIds.has(e.source) && keptIds.has(e.target),
      );
      return {
        base: baseArg || spec.base,
        files,
        symbols: [...symbols],
        neighbors: [...neighbors],
        edges: [...edges],
      };
    }
    // Choosing an older base (experiment/graph-export) demonstrates a reduced diff.
    if (baseArg === "experiment/graph-export") {
      const reducedFiles = files.slice(0, Math.min(files.length, 2));
      const keptSymbols = template.symbols.filter((sym) => sym.change !== "deleted").slice(0, 2);
      const keptIds = new Set(keptSymbols.map((sym) => sym.node.id));
      const reducedEdges = template.edges.filter(
        (e) => keptIds.has(e.source) && keptIds.has(e.target),
      );
      const relevantNeighborIds = new Set<string>();
      for (const e of reducedEdges) {
        relevantNeighborIds.add(e.source);
        relevantNeighborIds.add(e.target);
      }
      const reducedNeighbors = template.neighbors.filter((n) =>
        relevantNeighborIds.has(n.id) || keptIds.has(n.id),
      );
      return {
        base: baseArg,
        files: reducedFiles,
        symbols: keptSymbols,
        neighbors: reducedNeighbors,
        edges: reducedEdges,
      };
    }
    return {
      base: baseArg || spec.base,
      files,
      symbols: [...template.symbols],
      neighbors: [...template.neighbors],
      edges: [...template.edges],
    };
  };

  /* --------------------------- mock review sources ------------------------- */

  const INSPECTOR_WORKTREE_LINES = [
    'import { invokeExplain, cancelRequest } from "../lib/ipc";',
    'import { rankHits, searchSymbols } from "../lib/search";',
    'import { openCitation } from "../app";',
    'import type { DiffLine } from "../types/wire";',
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
    "",
    "export function renderDiffPreview(lines: DiffLine[]): string {",
    "  const out: string[] = [];",
    "  for (const line of lines) {",
    '    const mark = line.kind === "add" ? "+" : line.kind === "del" ? "−" : " ";',
    "    out.push(`${mark} ${line.text}`);",
    "  }",
    '  return out.join("\\n");',
    "}",
  ];

  const RUNNER_WORKTREE_LINES = [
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
    "    const adapter = claudeAdapter(id, { mode });",
    "    const fallback = codexAdapter(id);",
    "    const output = adapter || fallback;",
    "    return `${mode}:${id}:${count}:${output.trim()}`;",
    "  }",
    "}",
    "",
    "export function detectAgents(): string[] {",
    '  return ["claude", "codex"];',
    "}",
  ];

  const README_BASE_LINES = [
    "# acme-web",
    "",
    "A small TypeScript workspace used to demo WeCode.",
    "",
    "## Getting started",
    "",
    "1. Install dependencies: `npm install`",
    "2. Start the app: `npm start`",
    "3. Open http://localhost:3000",
    "",
    "## Scripts",
    "- `npm test` — run the graph tests",
  ];

  const MOCK_REVIEW_SOURCES: Record<string, { content: string; language: string }> = {
    "src/core/graph.ts": {
      language: "ts",
      content: `import { searchSymbols } from "../lib/search";

export class GraphIndex {
  private nodes = new Map<string, unknown>();
  private edges: Array<[string, string]> = [];
  private lastBuildAt = 0;

  constructor(private readonly root: string) {}

  async build(): Promise<void> {
    const hits = await searchSymbols("", { includeTests: true });
    this.lastBuildAt = Date.now();
    for (const hit of hits) this.nodes.set(hit.id, hit);
    this.edges = hits.flatMap((hit) => hit.edges ?? []);
  }

  resolveNode(id: string): unknown | null {
    return this.nodes.get(id) ?? null;
  }

  addEdge(from: string, to: string): void {
    this.edges.push([from, to]);
  }
}

export function computeLayers(edges: Array<[string, string]>): Map<string, number> {
  const layers = new Map<string, number>();
  for (const [from, to] of edges) {
    layers.set(to, Math.max(layers.get(to) ?? 0, (layers.get(from) ?? 0) + 1));
  }
  return layers;
}

export function shortestPath(edges: Array<[string, string]>, from: string, to: string): string[] {
  const queue: string[] = [from];
  const seen = new Set<string>([from]);
  while (queue.length > 0) {
    const current = queue.shift() as string;
    if (current === to) return [from, to];
    for (const [a, b] of edges) {
      if (a === current && !seen.has(b)) {
        seen.add(b);
        queue.push(b);
      }
    }
  }
  return [];
}`,
    },
    "src/lib/search.ts": {
      language: "ts",
      content: `import { invokeSearch } from "./ipc";

export interface SearchResult {
  id: string;
  name: string;
  score: number;
  edges?: Array<[string, string]>;
}

export interface SearchOptions {
  includeTests?: boolean;
}

export async function searchSymbols(
  query: string,
  options: SearchOptions = {},
): Promise<SearchResult[]> {
  const raw = await invokeSearch(query);
  const filtered = options.includeTests
    ? raw
    : raw.filter((id) => !id.includes(".test."));
  return filtered.map((id, index) => ({
    id,
    name: id,
    score: 1 / (index + 1),
  }));
}

export function rankHits(hits: SearchResult[], limit: number): SearchResult[] {
  if (limit <= 0) return [];
  return [...hits].sort((a, b) => b.score - a.score).slice(0, limit);
}`,
    },
    "src/ui/Inspector.tsx": {
      language: "tsx",
      content: INSPECTOR_WORKTREE_LINES.join("\n"),
    },
    "src/app.tsx": {
      language: "tsx",
      content: `import { GraphIndex } from "./core/graph";
import { searchSymbols } from "./lib/search";
import { renderInspector, BriefPanel } from "./ui/Inspector";
import { GraphView } from "./ui/GraphView";
import { loadSettings, saveSettings } from "./core/config";

export interface AppState {
  selectedId: string | null;
  history: string[];
  view: "graph" | "symbol" | "map" | "flow";
}

export function createStore(initial: AppState): AppState {
  return { ...initial, history: [...initial.history] };
}

export async function mountApp(root: HTMLElement, settings: AppState): Promise<void> {
  const store = createStore(settings);
  const view = readInitialView();
  const graph = new GraphIndex(store);
  await graph.build();
  GraphView(root, graph, view);
  renderInspector(root, graph);
}

function readInitialView(): AppState["view"] {
  const raw = new URLSearchParams(location.search).get("view");
  return raw === "symbol" || raw === "map" || raw === "flow" ? raw : "graph";
}

export function selectNode(state: AppState, id: string): AppState {
  const next = { ...state, selectedId: id };
  next.history = [...state.history, id];
  return next;
}`,
    },
    "src/core/agents/runner.ts": {
      language: "ts",
      content: RUNNER_WORKTREE_LINES.join("\n"),
    },
    "src/ui/Camera.tsx": {
      language: "tsx",
      content: `import { useEffect, useRef, useState } from "react";

export interface CameraState {
  x: number;
  y: number;
  scale: number;
}

export function useCamera(initial: CameraState): CameraState {
  const [camera, setCamera] = useState(initial);
  const frameRef = useRef<number | null>(null);

  useEffect(() => {
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      frameRef.current = requestAnimationFrame(() => {
        setCamera((prev) => ({
          ...prev,
          scale: Math.min(1.6, Math.max(0.4, prev.scale * (event.deltaY < 0 ? 1.08 : 0.92))),
        }));
      });
    };
    window.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      window.removeEventListener("wheel", onWheel);
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    };
  }, []);

  return camera;
}`,
    },
  };

  const MOCK_BASE_SOURCES: Record<string, { content: string; language: string }> = {
    "README.md": { content: README_BASE_LINES.join("\n"), language: "markdown" },
  };

  /* --------------------------- change explanations ------------------------- */

  const changeAnnotations = new Map<string, AnnotationRecord>();
  const transientChangeFailureOnce = new Set<string>();
  const changeKey = (
    worktreePath: string,
    symbolId: string,
    language?: unknown,
    base?: string | null,
  ): string =>
    `${worktreePath}::${symbolId}::${typeof language === "string" ? language : ""}::${base ?? ""}`;

  const changeHashFor = (
    info: WorktreeInfo,
    symbol: SymbolChange,
    base?: string | null,
  ): string =>
    hashId(
      [
        info.path,
        info.head,
        base ?? "",
        symbol.node.id,
        symbol.change,
        symbol.additions,
        symbol.deletions,
        JSON.stringify(symbol.diff),
      ].join("|"),
    );

  const purposeForChange = (info: WorktreeInfo, symbol: SymbolChange): string => {
    const node = symbol.node;
    const key = `${node.filePath}:${node.name}`;
    switch (key) {
      case "src/core/graph.ts:build":
        return "This change updates GraphIndex.build so the worktree index can include test symbols and keep its edge list in sync after a build. It now passes { includeTests: true } to searchSymbols, records when the build finished, and copies any returned edges onto the index so later lookups see them.";
      case "src/lib/search.ts:rankHits":
        return "This change hardens rankHits so a non-positive limit returns an empty list instead of slicing from the end of the array. Normal ordering by score and the limit behavior stay the same for existing callers such as chooseCitation.";
      case "src/ui/Inspector.tsx:renderDiffPreview":
        return "This change adds renderDiffPreview to src/ui/Inspector.tsx, a small formatting helper that turns review diff lines into signed preview text. It is new in this worktree, so nothing in the current index calls it yet.";
      case "src/core/graph.ts:legacyLayerSort":
        return "This change removes legacyLayerSort from src/core/graph.ts, retiring the old depth-based sorting helper. Nothing else in the diff calls it, which suggests layer ordering now lives in computeLayers or at the call site.";
      case "src/app.tsx:mountApp":
        return "This change updates mountApp so the initial view is read from the URL and passed into GraphView. Store creation and graph building stay the same, while the view can now start on the requested screen.";
      case "src/core/agents/runner.ts:spawnCli":
        return "This change updates AgentRunner.spawnCli so CLI output is normalized before it is returned to runExplain and runAsk. It also forwards the mode to claudeAdapter so the adapter can tailor its arguments per call.";
      default: {
        const word =
          symbol.change === "added"
            ? "adds"
            : symbol.change === "deleted"
              ? "removes"
              : "updates";
        return `This change ${word} ${node.qualifiedName || node.name} in ${node.filePath} as part of ${info.relativePath}. The diff keeps surrounding behavior intact and adjusts only the lines shown under “What changed”.`;
      }
    }
  };

  const buildChangeBrief = (
    info: WorktreeInfo,
    overview: ReviewOverviewPayload,
    symbol: SymbolChange,
  ): Brief => {
    const node = symbol.node;
    const focusId = node.id;
    const neighborById = new Map<string, NodeRef>();
    for (const n of overview.neighbors) neighborById.set(n.id, n);

    const callers: NodeRef[] = [];
    const callees: NodeRef[] = [];
    let touchEdges = 0;
    for (const e of overview.edges) {
      if (e.target === focusId && neighborById.has(e.source)) {
        touchEdges += 1;
        const n = neighborById.get(e.source) as NodeRef;
        if (!callers.some((c) => c.id === n.id)) callers.push(n);
      } else if (e.source === focusId && neighborById.has(e.target)) {
        touchEdges += 1;
        const n = neighborById.get(e.target) as NodeRef;
        if (!callees.some((c) => c.id === n.id)) callees.push(n);
      }
    }

    const addedLines = symbol.diff.filter((l) => l.kind === "add");
    const removedLines = symbol.diff.filter((l) => l.kind === "del");
    const firstAdd = addedLines[0]?.text.trim() ?? "";
    const firstDel = removedLines[0]?.text.trim() ?? "";
    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

    const steps: string[] = [];
    if (symbol.change === "added") {
      steps.push(`Adds ${plural(addedLines.length, "line")} defining ${node.name} in ${node.filePath}.`);
      steps.push(
        firstAdd
          ? `The new implementation starts with “${firstAdd}” and follows the surrounding file style.`
          : "The new symbol follows the surrounding file style.",
      );
      steps.push("No existing callers are rewired in this diff — the symbol is new to this worktree.");
    } else if (symbol.change === "deleted") {
      steps.push(`Removes ${plural(removedLines.length, "line")} that made up ${node.name} in ${node.filePath}.`);
      steps.push(
        firstDel
          ? `The deleted logic started with “${firstDel}”.`
          : "The deleted logic is no longer referenced by this diff.",
      );
      steps.push("No other changed symbol in this worktree calls it, so callers should be unaffected in the indexed graph.");
    } else {
      if (addedLines.length > 0) {
        steps.push(
          `Adds ${plural(addedLines.length, "line")} in ${node.filePath}: ${firstAdd ? `“${firstAdd}”` : "new logic"}.`,
        );
      }
      if (removedLines.length > 0) {
        steps.push(
          `Replaces ${plural(removedLines.length, "line")}: ${firstDel ? `“${firstDel}”` : "older logic"}.`,
        );
      }
      if (callees.length > 0) {
        steps.push(
          `Continues to call ${callees
            .slice(0, 3)
            .map((n) => n.name)
            .join(", ")}${
            callees.length > 3 ? ` and ${callees.length - 3} more` : ""
          }, with updated arguments/return handling shown in the diff.`,
        );
      } else if (callers.length > 0) {
        steps.push(
          `Existing callers (${callers
            .slice(0, 3)
            .map((n) => n.name)
            .join(", ")}) keep the same entry point into ${node.name}.`,
        );
      }
    }

    const caveats: string[] = [];
    if (callers.length > 0) {
      caveats.push(
        `Callers that depend on the previous behavior should be re-checked: ${callers
          .slice(0, 3)
          .map((n) => n.name)
          .join(", ")}.`,
      );
    }
    if (callees.length > 0) {
      caveats.push(
        `This symbol calls ${callees
          .slice(0, 3)
          .map((n) => n.name)
          .join(", ")} — confirm the updated arguments and return value still match.`,
      );
    }
    if (symbol.change === "deleted") {
      caveats.push(
        "Deleting a symbol can break callers outside the indexed graph, such as dynamic references, tests, or downstream packages.",
      );
    } else if (symbol.change === "added") {
      caveats.push(
        "The new symbol has no indexed callers yet — add tests or wire it into its intended call site.",
      );
    } else if (removedLines.length > 0) {
      caveats.push(
        `Review the ${plural(removedLines.length, "removed line")} carefully — behavior around the replaced logic may change.`,
      );
    }
    if (caveats.length === 0) {
      caveats.push("Static review only — run the relevant tests after pulling these changes.");
    }

    const citations: Citation[] = [
      {
        nodeId: node.id,
        file: node.filePath,
        startLine: node.startLine,
        endLine: node.endLine,
        label: node.name,
      },
    ];
    const related = callers[0] ?? callees[0];
    if (related) {
      citations.push({
        nodeId: related.id,
        file: related.filePath,
        startLine: related.startLine,
        endLine: related.endLine,
        label: `${callers[0] ? "caller" : "callee"} · ${related.name}`,
      });
    }

    const changeKeyName = `${node.filePath}:${node.name}`;
    const paramNames = extractParams(node.signature);
    let inputs: Brief["inputs"];
    if (changeKeyName === "src/core/graph.ts:build") {
      inputs = [
        {
          name: "searchSymbols",
          meaning:
            "Returns symbol hits (and optional edges) for the query; now called with includeTests: true.",
          source: "src/lib/search.ts",
        },
        {
          name: "this.root",
          meaning: "The graph root captured by the constructor; unchanged by this diff.",
          source: "mountApp (src/app.tsx)",
        },
      ];
    } else if (paramNames.length > 0) {
      inputs = paramNames.map((param) => ({
        name: param,
        meaning: `Value passed into ${node.name} by its callers; the change keeps its role in the updated logic.`,
        source: callers[0] ? `${callers[0].name} (${callers[0].filePath})` : node.filePath,
      }));
    } else {
      inputs = [
        {
          name: "call context",
          meaning: `State read by ${node.name} from its module and callers before the updated logic runs.`,
          source: callers[0] ? `${callers[0].name} (${callers[0].filePath})` : node.filePath,
        },
      ];
    }

    const outputsByKey: Record<string, string> = {
      "src/core/graph.ts:build":
        "Resolves once nodes and edges are populated and lastBuildAt is recorded.",
      "src/lib/search.ts:rankHits":
        "Returns a new array with at most limit hits ordered by descending score; empty when limit ≤ 0.",
      "src/ui/Inspector.tsx:renderDiffPreview":
        "Returns the preview text with one signed line per diff entry, joined by newlines.",
      "src/core/graph.ts:legacyLayerSort":
        "Previously returned a sorted copy of the input ids; no remaining symbol in this diff calls it.",
      "src/app.tsx:mountApp":
        "Resolves after the store, graph, view and inspector are wired for the requested initial view.",
      "src/core/agents/runner.ts:spawnCli":
        "Returns the normalized mode:id:count:output string to runExplain and runAsk.",
    };
    const outputs =
      outputsByKey[changeKeyName] ??
      (callers.length > 0
        ? `Returns the updated result of ${node.name} to ${callers
            .slice(0, 3)
            .map((c) => c.name)
            .join(", ")}.`
        : `Returns the value produced by ${node.name}; no indexed callers consume it yet.`);

    return {
      purpose: `${purposeForChange(info, symbol)} Compared with ${overview.base}.`,
      inputs,
      outputs,
      sideEffects: [],
      steps: steps.slice(0, 4),
      caveats: caveats.slice(0, 3),
      citations,
      confidence: touchEdges >= 2 ? "high" : "medium",
    };
  };

  const runExplainChange = async (args: Record<string, unknown>): Promise<AnnotationRecord> => {
    const requestId = String(args.requestId ?? "");
    const worktreePath = String(args.worktreePath ?? "");
    const symbolId = String(args.symbolId ?? "");
    const agent = (String(args.agent ?? "claude") as AgentId) ?? "claude";
    const languageArg = typeof args.language === "string" ? args.language : "";
    const force = Boolean(args.force);
    const info = findWorktree(worktreePath);
    if (!info) {
      emitExplain({ requestId, type: "error", message: `Worktree not found: ${worktreePath}` });
      throw new Error(`Worktree not found: ${worktreePath}`);
    }
    const overview = overviewFor(info, args.baseBranch);
    const baseKey = overview.base;
    const symbol = overview.symbols.find((s) => s.node.id === symbolId);
    if (!symbol) {
      emitExplain({ requestId, type: "error", message: `Changed symbol not found: ${symbolId}` });
      throw new Error(`Changed symbol not found: ${symbolId}`);
    }
    const agentInfo = agents.find((a) => a.id === agent);
    if (!agentInfo || !agentInfo.installed) {
      emitExplain({ requestId, type: "error", message: `${agent} is not installed` });
      throw new Error(`${agent} is not installed`);
    }

    const key = changeKey(worktreePath, symbolId, languageArg, baseKey);
    const hash = changeHashFor(info, symbol, baseKey);
    const existing = changeAnnotations.get(key);
    if (existing && existing.fresh && existing.contentHash === hash && !force) {
      emitExplain({ requestId, type: "status", message: "Using cached explanation" });
      await sleep(120);
      emitExplain({ requestId, type: "done", record: existing });
      return existing;
    }

    // One simulated transient failure for the added Inspector symbol so the batch
    // "retry failed" flow can be exercised in mock mode.
    if (
      symbol.change === "added" &&
      symbol.node.filePath === "src/ui/Inspector.tsx" &&
      !transientChangeFailureOnce.has(key)
    ) {
      transientChangeFailureOnce.add(key);
      emitExplain({ requestId, type: "status", message: "Waiting for agent output" });
      await sleep(200);
      const message = "Agent returned no content for renderDiffPreview (mock transient failure)";
      emitExplain({ requestId, type: "error", message });
      throw new Error(message);
    }

    emitExplain({ requestId, type: "status", message: "Reading the change diff" });
    await sleep(220);
    emitExplain({ requestId, type: "status", message: `Asking ${agentInfo.name}…` });

    const brief = buildChangeBrief(info, overview, symbol);
    const raw = JSON.stringify(brief, null, 2);
    const chunkSize = 48;
    for (let i = 0; i < raw.length; i += chunkSize) {
      if (cancelled.has(requestId)) {
        cancelled.delete(requestId);
        emitExplain({ requestId, type: "error", message: "Cancelled by user" });
        throw new Error("Cancelled by user");
      }
      emitExplain({ requestId, type: "chunk", delta: raw.slice(i, i + chunkSize) });
      await sleep(24);
    }
    if (cancelled.has(requestId)) {
      cancelled.delete(requestId);
      emitExplain({ requestId, type: "error", message: "Cancelled by user" });
      throw new Error("Cancelled by user");
    }

    emitExplain({ requestId, type: "status", message: "Saving explanation" });
    await sleep(120);
    const record: AnnotationRecord = {
      id: `chg-${hashId(`${key}:${hash}:${agent}`)}`,
      targetKind: "node",
      targetId: symbolId,
      kind: "brief",
      contentHash: hash,
      payload: brief,
      agent,
      model:
        typeof args.model === "string" && args.model.trim()
          ? args.model.trim()
          : MODELS[agent] ?? null,
      createdAt: Math.floor(Date.now() / 1000),
      fresh: true,
    };
    changeAnnotations.set(key, record);
    emitExplain({ requestId, type: "done", record });
    return record;
  };

  /* ---------------------- review rules & deterministic checks -------------- */

  const defaultReviewRules = (): ReviewRule[] => [
    {
      id: "builtin-conflict-markers",
      title: "No merge conflict markers",
      kind: "no_pattern",
      enabled: true,
      pattern: "^(<{7}|={7}|>{7})",
      paths: null,
      prompt: null,
      builtin: true,
    },
    {
      id: "builtin-debug-leftovers",
      title: "No leftover debug statements",
      kind: "no_pattern",
      enabled: true,
      pattern: "console\\.log\\(|\\bdebugger\\b|\\bdbg!\\(",
      paths: null,
      prompt: null,
      builtin: true,
    },
    {
      id: "builtin-secrets",
      title: "No obvious secrets",
      kind: "no_pattern",
      enabled: true,
      pattern:
        "AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{36}|-----BEGIN [A-Z ]*PRIVATE KEY-----",
      paths: null,
      prompt: null,
      builtin: true,
    },
    {
      id: "rule-agent-tests",
      title: "Every new exported function has a test",
      kind: "agent",
      enabled: true,
      pattern: null,
      paths: null,
      prompt: "Every new exported function has a test",
      builtin: false,
    },
    {
      id: "rule-agent-types",
      title: "Avoid `any`; keep types strict and explain risky changes",
      kind: "agent",
      enabled: true,
      pattern: null,
      paths: null,
      prompt: "Avoid `any`; keep types strict and explain risky changes",
      builtin: false,
    },
  ];

  const cloneRule = (rule: ReviewRule): ReviewRule => ({
    ...rule,
    paths: rule.paths ? [...rule.paths] : rule.paths ?? null,
  });

  let savedReviewRules: ReviewRule[] | null = null;
  const getCurrentReviewRules = (): ReviewRule[] =>
    (savedReviewRules ?? defaultReviewRules()).map(cloneRule);

  const normalizeAndValidateRules = (rawRules: ReviewRule[]): ReviewRule[] => {
    if (!Array.isArray(rawRules)) throw new Error("Rules payload is missing.");
    return rawRules.map((raw, index) => {
      if (!raw || typeof raw !== "object") throw new Error(`Rule ${index + 1} is invalid.`);
      const id = String(raw.id ?? "").trim();
      if (!id) throw new Error(`Rule ${index + 1} is missing an id.`);
      const kind = raw.kind;
      if (
        kind !== "no_pattern" &&
        kind !== "forbid_path" &&
        kind !== "require_path" &&
        kind !== "agent"
      ) {
        throw new Error(`Rule ${index + 1} has an unknown kind.`);
      }
      const title = String(raw.title ?? "").trim();
      if (!title) throw new Error(`Rule ${index + 1} needs a non-empty title.`);
      const enabled = Boolean(raw.enabled);
      const builtin = Boolean(raw.builtin);
      if (kind === "no_pattern") {
        const pattern = String(raw.pattern ?? "").trim();
        if (!pattern) throw new Error(`Add a regex pattern for “${title}”.`);
        try {
          new RegExp(pattern);
        } catch (e) {
          throw new Error(
            `Invalid pattern for “${title}”: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        return { id, title, kind, enabled, pattern, paths: null, prompt: null, builtin };
      }
      if (kind === "forbid_path" || kind === "require_path") {
        const paths = Array.isArray(raw.paths)
          ? raw.paths.map((p) => String(p ?? "").trim()).filter(Boolean)
          : [];
        if (paths.length === 0) throw new Error(`Add at least one path glob for “${title}”.`);
        return { id, title, kind, enabled, pattern: null, paths, prompt: null, builtin };
      }
      const prompt = String(raw.prompt ?? "").trim();
      if (!prompt) throw new Error(`Add a prompt for the agent rule “${title}”.`);
      return { id, title, kind: "agent", enabled, pattern: null, paths: null, prompt, builtin };
    });
  };

  const addedLineEntries = (
    overview: ReviewOverviewPayload,
  ): Array<{ file: string; line: number; text: string }> => {
    const out: Array<{ file: string; line: number; text: string }> = [];
    for (const sym of overview.symbols) {
      for (const line of sym.diff) {
        if (line.kind !== "add") continue;
        out.push({
          file: sym.node.filePath,
          line: line.newLine ?? sym.node.startLine,
          text: line.text,
        });
      }
    }
    return out;
  };

  const evaluateRule = (
    info: WorktreeInfo,
    overview: ReviewOverviewPayload,
    rule: ReviewRule,
    mode: "deterministic" | "full",
  ): RuleResult => {
    const base = { id: rule.id, title: rule.title, kind: rule.kind };

    if (rule.kind === "agent") {
      if (mode === "deterministic") {
        return {
          ...base,
          status: "skipped",
          message: "Skipped — agent rules need a coding agent.",
          hits: [],
        };
      }
      const prompt = rule.prompt ?? rule.title ?? "";
      if (rule.id === "rule-agent-tests" || /test/i.test(prompt)) {
        if (info.relativePath.includes("fix-flow-camera")) {
          return {
            ...base,
            status: "fail",
            message: "No tests cover the updated mountApp or AgentRunner.spawnCli behavior.",
            hits: [],
          };
        }
        if (/fail/i.test(info.relativePath)) {
          return {
            ...base,
            status: "fail",
            message: "The agent found new behavior without matching tests.",
            hits: [],
          };
        }
        if (info.relativePath.includes("agent-pr-paths")) {
          return {
            ...base,
            status: "warn",
            message: "No test added for the new `renderDiffPreview` export.",
            hits: [],
          };
        }
        return {
          ...base,
          status: "pass",
          message: "The agent found tests covering the new behavior.",
          hits: [],
        };
      }
      if (rule.id === "rule-agent-types" || /types?|\bany\b/i.test(prompt)) {
        if (info.relativePath.includes("fix-flow-camera")) {
          return {
            ...base,
            status: "warn",
            message:
              "AgentRunner.spawnCli output is typed as string; confirm the new template output is never undefined and document the change.",
            hits: [],
          };
        }
        if (/fail/i.test(info.relativePath)) {
          return {
            ...base,
            status: "warn",
            message: "One changed helper uses a loose return type; explain it or tighten it.",
            hits: [],
          };
        }
        return {
          ...base,
          status: "pass",
          message: "No new `any` types found; the changed symbols keep explicit types.",
          hits: [],
        };
      }
      if (info.relativePath.includes("fix-flow-camera")) {
        return {
          ...base,
          status: "warn",
          message: `The agent flagged “${rule.title}” for a closer look in this worktree.`,
          hits: [],
        };
      }
      return {
        ...base,
        status: "pass",
        message: `The agent reviewed the change against “${rule.title}” and found no problems.`,
        hits: [],
      };
    }

    if (rule.kind === "no_pattern") {
      let pattern: RegExp;
      try {
        pattern = new RegExp(rule.pattern ?? "");
      } catch {
        return {
          ...base,
          status: "fail",
          message: "Rule pattern is not a valid regular expression.",
          hits: [],
        };
      }
      // Simulated leftover debug statements for fix/flow-camera so the override flow is easy to try.
      if (
        rule.id === "builtin-debug-leftovers" &&
        info.relativePath.includes("fix-flow-camera")
      ) {
        const hits: RuleHit[] = [
          { file: "src/core/agents/runner.ts", line: 42, text: 'console.log("spawn", cmd)' },
          { file: "src/app.tsx", line: 28, text: "debugger" },
        ];
        return {
          ...base,
          status: "fail",
          message: `Found ${hits.length} debug statements in added lines.`,
          hits,
        };
      }
      const hits: RuleHit[] = [];
      for (const entry of addedLineEntries(overview)) {
        if (pattern.test(entry.text)) {
          hits.push({ file: entry.file, line: entry.line, text: entry.text.trim() });
          if (hits.length >= 20) break;
        }
      }
      if (hits.length > 0) {
        return {
          ...base,
          status: "fail",
          message: `Found ${hits.length} matching added line${hits.length === 1 ? "" : "s"}.`,
          hits,
        };
      }
      const passMessage =
        rule.id === "builtin-conflict-markers"
          ? "No conflict markers found in added lines."
          : rule.id === "builtin-debug-leftovers"
            ? "No debug statements found in added lines."
            : rule.id === "builtin-secrets"
              ? "No obvious secrets found in added lines."
              : "No added lines matched.";
      return { ...base, status: "pass", message: passMessage, hits: [] };
    }

    const paths = rule.paths ?? [];
    const changed = overview.files.map((f) => f.path);
    if (rule.kind === "forbid_path") {
      const hits: RuleHit[] = [];
      for (const file of changed) {
        if (matchesAnyGlob(file, paths)) {
          hits.push({
            file,
            line: 1,
            text: `Changed file matches forbidden path (${paths.join(", ")})`,
          });
        }
      }
      if (hits.length > 0) {
        return {
          ...base,
          status: "fail",
          message: `Changed files match a forbidden path: ${hits.map((h) => h.file).join(", ")}.`,
          hits,
        };
      }
      return {
        ...base,
        status: "pass",
        message: "No changed files match the forbidden paths.",
        hits: [],
      };
    }

    const matched = changed.find((file) => matchesAnyGlob(file, paths));
    if (!matched) {
      return {
        ...base,
        status: "fail",
        message: `None of the changed files match the required paths (${paths.join(", ")}).`,
        hits: [],
      };
    }
    return {
      ...base,
      status: "pass",
      message: `Changed files include ${matched}.`,
      hits: [],
    };
  };

  const validationFor = (
    info: WorktreeInfo,
    baseOverride: unknown,
    mode: "deterministic" | "full",
  ): ReviewValidation => {
    const overview = overviewFor(info, baseOverride);
    const enabledRules = getCurrentReviewRules().filter((r) => r.enabled);
    const results = enabledRules.map((rule) => evaluateRule(info, overview, rule, mode));
    return {
      worktreePath: info.path,
      base: overview.base,
      head: info.head,
      passed: !results.some((r) => r.status === "fail"),
      runAt: Math.floor(Date.now() / 1000),
      results,
    };
  };

  /* -------------------- PR-level overview explanation ---------------------- */

  const prOverviewAnnotations = new Map<string, AnnotationRecord>();
  const prOverviewKey = (worktreePath: string, language: unknown, base: string): string =>
    `${worktreePath}::${typeof language === "string" ? language : ""}::${base}`;

  const prOverviewHashFor = (info: WorktreeInfo, overview: ReviewOverviewPayload): string =>
    hashId(
      [
        info.path,
        info.head,
        overview.base,
        overview.files.map((f) => `${f.path}:${f.status}:${f.additions}:${f.deletions}`).join(","),
        overview.symbols.map((s) => `${s.node.id}:${s.change}:${s.additions}:${s.deletions}`).join(","),
      ].join("|"),
    );

  const buildPrOverviewBrief = (info: WorktreeInfo, overview: ReviewOverviewPayload): Brief => {
    const isFix = info.relativePath.includes("fix-flow-camera");
    const purpose = isFix
      ? `Compared to ${overview.base}, this PR fixes the Flow camera interaction by reading the initial view from the URL on mount and normalizing CLI output in AgentRunner.spawnCli. Together these changes make the camera start on the right screen and keep agent runs consistent across modes.`
      : `Compared to ${overview.base}, this PR adds multi-agent worktrees, a project map, and PR path review so developers can hand work to local coding agents and understand each change before opening a pull request. It also streamlines how changed symbols are reviewed, explained, and validated.`;
    const steps = isFix
      ? [
          "Reads the initial view in mountApp and passes it into GraphView so the camera opens on the requested screen.",
          "Forwards the agent mode into claudeAdapter and trims the combined CLI output in AgentRunner.spawnCli.",
          "Adds a reusable useCamera hook in src/ui/Camera.tsx for wheel-driven zoom on the Flow canvas.",
        ]
      : [
          "Adds symbol-level change detection (GraphIndex.build and rankHits) so Review can compare branches against their merge-base.",
          "Introduces Review with a graph-first focus view, one-click explanations, validation rules, and a Create PR wizard.",
          "Adds renderDiffPreview in src/ui/Inspector.tsx to render signed diff previews for review.",
        ];
    const caveats = isFix
      ? [
          "The camera hook listens for wheel events on window — verify nested scroll areas still behave as expected.",
          "AgentRunner.spawnCli now trims output; callers that relied on trailing whitespace should be updated.",
        ]
      : [
          "Worktree review indexes each linked worktree, so very large branches can take a few seconds before the graph appears.",
          "Agent explanations require a local coding agent to be installed and selected.",
        ];
    const sideEffects = isFix
      ? ["Registers a window-level wheel listener while useCamera is mounted."]
      : ["Runs a local worktree indexing pass when a worktree is opened or refreshed."];
    const citations: Citation[] = isFix
      ? [
          {
            nodeId: overview.symbols.find((s) => s.node.name === "mountApp")?.node.id ?? null,
            file: "src/app.tsx",
            startLine: 17,
            endLine: 24,
            label: "mountApp",
          },
          {
            nodeId: overview.symbols.find((s) => s.node.name === "spawnCli")?.node.id ?? null,
            file: "src/core/agents/runner.ts",
            startLine: 17,
            endLine: 22,
            label: "AgentRunner.spawnCli",
          },
          { file: "src/ui/Camera.tsx", startLine: 1, endLine: 26, label: "useCamera" },
        ]
      : [
          {
            nodeId: overview.symbols.find((s) => s.node.name === "build")?.node.id ?? null,
            file: "src/core/graph.ts",
            startLine: 9,
            endLine: 15,
            label: "GraphIndex.build",
          },
          {
            nodeId: overview.symbols.find((s) => s.node.name === "rankHits")?.node.id ?? null,
            file: "src/lib/search.ts",
            startLine: 14,
            endLine: 18,
            label: "rankHits",
          },
          { file: "src/ui/Inspector.tsx", startLine: 32, endLine: 39, label: "renderDiffPreview" },
        ];
    return {
      purpose,
      inputs: [
        {
          name: "worktree",
          meaning: "Linked git worktree under .worktrees/ whose branch changes are reviewed.",
          source: info.relativePath,
        },
        {
          name: "base branch",
          meaning: "Branch the worktree is compared against (merge-base).",
          source: overview.base,
        },
      ],
      outputs: isFix
        ? "A mounted app with URL-driven initial view, consistent CLI spawn output, and a reusable camera hook."
        : "A reviewable PR workflow with graph diffing, explanations, validation rules, and PR creation.",
      sideEffects,
      steps,
      caveats,
      citations,
      confidence: "medium",
    };
  };

  const runExplainPrOverview = async (args: Record<string, unknown>): Promise<AnnotationRecord> => {
    const requestId = String(args.requestId ?? "");
    const worktreePath = String(args.worktreePath ?? "");
    const agent = (String(args.agent ?? "claude") as AgentId) ?? "claude";
    const languageArg = typeof args.language === "string" ? args.language : "";
    const force = Boolean(args.force);
    const info = findWorktree(worktreePath);
    if (!info) {
      emitExplain({ requestId, type: "error", message: `Worktree not found: ${worktreePath}` });
      throw new Error(`Worktree not found: ${worktreePath}`);
    }
    const overview = overviewFor(info, args.baseBranch);
    const agentInfo = agents.find((a) => a.id === agent);
    if (!agentInfo || !agentInfo.installed) {
      emitExplain({ requestId, type: "error", message: `${agent} is not installed` });
      throw new Error(`${agent} is not installed`);
    }
    const key = prOverviewKey(worktreePath, languageArg, overview.base);
    const hash = prOverviewHashFor(info, overview);
    const existing = prOverviewAnnotations.get(key);
    if (existing && existing.fresh && existing.contentHash === hash && !force) {
      emitExplain({ requestId, type: "status", message: "Using cached PR explanation" });
      await sleep(120);
      emitExplain({ requestId, type: "done", record: existing });
      return existing;
    }
    emitExplain({ requestId, type: "status", message: "Reading the PR diff" });
    await sleep(240);
    emitExplain({ requestId, type: "status", message: `Asking ${agentInfo.name}…` });

    const brief = buildPrOverviewBrief(info, overview);
    const raw = JSON.stringify(brief, null, 2);
    const chunkSize = 48;
    for (let i = 0; i < raw.length; i += chunkSize) {
      if (cancelled.has(requestId)) {
        cancelled.delete(requestId);
        emitExplain({ requestId, type: "error", message: "Cancelled by user" });
        throw new Error("Cancelled by user");
      }
      emitExplain({ requestId, type: "chunk", delta: raw.slice(i, i + chunkSize) });
      await sleep(20);
    }
    if (cancelled.has(requestId)) {
      cancelled.delete(requestId);
      emitExplain({ requestId, type: "error", message: "Cancelled by user" });
      throw new Error("Cancelled by user");
    }
    emitExplain({ requestId, type: "status", message: "Saving PR explanation" });
    await sleep(120);
    const record: AnnotationRecord = {
      id: `pr-${hashId(`${key}:${hash}:${agent}`)}`,
      targetKind: "folder",
      targetId: worktreePath,
      kind: "folder_summary",
      contentHash: hash,
      payload: brief,
      agent,
      model:
        typeof args.model === "string" && args.model.trim()
          ? args.model.trim()
          : MODELS[agent] ?? null,
      createdAt: Math.floor(Date.now() / 1000),
      fresh: true,
    };
    prOverviewAnnotations.set(key, record);
    emitExplain({ requestId, type: "done", record });
    return record;
  };

  /* ------------------------- agent team (manager/runs) --------------------- */

  const slugifyForRun = (input: string, fallback: string): string => {
    const out = input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    return out || fallback;
  };

  const appendRunLog = (runId: string, text: string): void => {
    agentRunLogs.set(runId, (agentRunLogs.get(runId) ?? "") + text);
    persistAgentRuns();
  };

  const simulateAgentRun = async (run: AgentRun): Promise<void> => {
    await sleep(120);
    if (stoppedRunIds.has(run.id)) return;
    run.status = "running";
    run.startedAt = Date.now();
    persistAgentRuns();
    emitAgent({ runId: run.id, type: "status", message: "Starting agent", run: { ...run } });

    const shouldFail = /fail/i.test(run.title);
    const lines = [
      `$ ${run.agent} --workdir ${run.worktreePath}\n`,
      `Prompt: ${run.prompt.slice(0, 120)}${run.prompt.length > 120 ? "…" : ""}\n`,
      `Reading ${run.worktreePath}\n`,
      "Scanning changed files and tests\n",
      "Inspecting imports for searchSymbols and GraphIndex\n",
      "Checking changed symbols: searchSymbols, rankHits\n",
      "Reading existing tests in src/lib/search.test.ts\n",
      "Comparing the worktree against main\n",
      shouldFail ? "Running tests…\n" : "Planning edits…\n",
      shouldFail ? "Running vitest --run searchSymbols\n" : "Writing changes to src/lib/search.ts\n",
      shouldFail ? "Tests failed: 1 assertion in searchSymbols test\n" : "Updating docs/flow.md\n",
      shouldFail ? "Stack trace: searchSymbols > handles empty query\n" : "Verifying formatting and types\n",
      shouldFail ? "Exiting with code 1\n" : "Running tests to verify the change\n",
      shouldFail ? "Done (with errors)\n" : "All tests passed\n",
      "Report: 1 file changed, 2 files inspected\n",
      shouldFail ? "Done (with errors)\n" : "Done — changes ready to review\n",
    ];
    // Stream small pieces quickly (~1.8s total) so batching + live log scrolling are exercised.
    const chunks = lines.join("").match(/[\s\S]{1,15}/g) ?? lines;
    for (const chunk of chunks) {
      if (stoppedRunIds.has(run.id)) return;
      appendRunLog(run.id, chunk);
      emitAgent({ runId: run.id, type: "chunk", delta: chunk, run: { ...run } });
      await sleep(42);
    }
    if (stoppedRunIds.has(run.id)) return;
    run.finishedAt = Date.now();
    run.exitCode = shouldFail ? 1 : 0;
    run.status = shouldFail ? "failed" : "succeeded";
    run.error = shouldFail
      ? "Agent exited with code 1: 1 test failed in src/lib/search.test.ts"
      : null;
    persistAgentRuns();
    emitAgent({
      runId: run.id,
      type: shouldFail ? "error" : "done",
      message: run.error ?? "Done",
      run: { ...run },
    });
  };

  let managerErrorUsed = false;

  const managerReplyFor = (message: string, agent: string): ManagerChatReply => {
    const tasks: ManagerTask[] = [
      {
        title: "Add tests for searchSymbols",
        prompt:
          "Add focused tests for searchSymbols covering prefix matches, ranking weights, and empty queries. Keep the existing behavior unchanged.",
        slug: "tests-search-symbols",
        agent,
      },
      {
        title: "Document the flow view",
        prompt:
          "Document how the Flow view is launched from Entries and Symbol, what the viewport controls do, and how to read a call path.",
        slug: "docs-flow-view",
        agent,
      },
    ];
    const cleaned = message.replace(/\s+/g, " ").trim();
    const subject = cleaned
      ? `“${cleaned.length > 80 ? `${cleaned.slice(0, 77)}…` : cleaned}”`
      : "this";
    const reply = `I’d split ${subject} into two small, reviewable tasks:\n\n1. **Add tests for searchSymbols** — cover matching, ranking, and empty queries.\n2. **Document the flow view** — explain how callers move through the flow graph.\n\nSpawn either task or both — each runs in its own worktree.`;
    return { reply, tasks };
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
          if (!lines) {
            const baseSource = MOCK_BASE_SOURCES[path];
            if (baseSource) {
              const baseLines = baseSource.content.split("\n");
              return {
                path,
                content: baseSource.content,
                language: baseSource.language,
                startLine: 1,
                endLine: baseLines.length,
                totalLines: baseLines.length,
              } satisfies SourceCode;
            }
            throw new Error(`Cannot read source: ${path}`);
          }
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
        case "get_call_flow": {
          requireProject();
          return callFlow(
            String(args.startId ?? ""),
            Number(args.depth ?? 3),
            Number(args.maxNodes ?? 150),
          );
        }
        case "detect_agents":
          return agents;
        case "get_settings":
          return settings;
        case "set_settings": {
          const next = (args.settings ?? {}) as Settings;
          settings = { ...settings, ...next };
          try {
            window.localStorage.setItem(MOCK_SETTINGS_KEY, JSON.stringify(settings));
          } catch {
            // persistence is best-effort in the dev mock
          }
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
        case "explain_change":
          requireProject();
          return runExplainChange(args);
        case "get_change_annotation": {
          requireProject();
          const worktreePath = String(args.worktreePath ?? "");
          const symbolId = String(args.symbolId ?? "");
          const languageArg = typeof args.language === "string" ? args.language : "";
          let rec: AnnotationRecord | undefined;
          let fresh = false;
          try {
            const info = worktreeInfoList().find((w) => w.path === worktreePath);
            if (info) {
              const overview = overviewFor(info, args.baseBranch);
              rec = changeAnnotations.get(
                changeKey(worktreePath, symbolId, languageArg, overview.base),
              );
              if (rec) {
                const symbol = overview.symbols.find((s) => s.node.id === symbolId);
                fresh = Boolean(
                  symbol && rec.contentHash === changeHashFor(info, symbol, overview.base),
                );
              }
            }
          } catch {
            fresh = false;
          }
          if (!rec) return null;
          return { ...rec, fresh } satisfies AnnotationRecord;
        }
        case "explain_pr_overview":
          requireProject();
          return runExplainPrOverview(args);
        case "get_pr_overview_annotation": {
          requireProject();
          const worktreePath = String(args.worktreePath ?? "");
          const languageArg = typeof args.language === "string" ? args.language : "";
          try {
            const info = worktreeInfoList().find((w) => w.path === worktreePath);
            if (!info) return null;
            const overview = overviewFor(info, args.baseBranch);
            const rec = prOverviewAnnotations.get(
              prOverviewKey(worktreePath, languageArg, overview.base),
            );
            if (!rec) return null;
            return {
              ...rec,
              fresh: rec.contentHash === prOverviewHashFor(info, overview),
            } satisfies AnnotationRecord;
          } catch {
            return null;
          }
        }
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
        case "list_open_prs":
          return mockOpenPrs;
        case "list_worktrees":
          return worktreeInfoList();
        case "create_agent_worktree": {
          const root = (requireProject().root || DEFAULT_PROJECT_ROOT).replace(/\/+$/, "") || DEFAULT_PROJECT_ROOT;
          const slug = String(args.slug ?? "agent").replace(/^\/+|\/+$/g, "") || "agent";
          const branch = String(args.branch ?? `feat/${slug}`);
          const info: WorktreeInfo = {
            path: `${root}/.worktrees/${slug}`,
            relativePath: `.worktrees/${slug}`,
            branch,
            head: hashId(`${branch}:${Date.now()}`).slice(0, 7),
            isMain: false,
            dirtyFiles: 0,
          };
          if (!createdWorktrees.some((w) => w.path === info.path)) createdWorktrees.push(info);
          return info;
        }
        case "get_review_diff": {
          const worktreePath = String(args.worktreePath ?? "");
          const info = findWorktree(worktreePath);
          if (!info) throw new Error(`Worktree not found: ${worktreePath}`);
          if (info.isMain) {
            throw new Error("Cannot compare the main worktree — pick a linked worktree under .worktrees/<name>.");
          }
          const spec = worktreeSpecFor(info);
          if (!spec) {
            // Newly created mock worktree: starts clean against main.
            return { base: "main", files: [] } satisfies ReviewDiffPayload;
          }
          if (spec.files === null) {
            throw new Error("No base branch found (looked for main and master). Create a main or master branch, then refresh.");
          }
          const baseArg = typeof args.baseBranch === "string" ? args.baseBranch.trim() : "";
          const files = [...spec.files].sort((a, b) => a.path.localeCompare(b.path));
          return {
            base: baseArg || spec.base,
            files,
          } satisfies ReviewDiffPayload;
        }
        case "get_worktree_diff": {
          const worktreePath = String(args.worktreePath ?? "");
          const info = findWorktree(worktreePath);
          if (!info) throw new Error(`Worktree not found: ${worktreePath}`);
          if (info.isMain) return [] as WorktreeChangedFile[];
          const spec = worktreeSpecFor(info);
          return [...(spec?.files ?? [])].sort((a, b) => a.path.localeCompare(b.path));
        }
        case "get_review_rules":
          return { rules: getCurrentReviewRules() } satisfies ReviewRules;
        case "set_review_rules": {
          const rawArg = args.rules as unknown;
          const list = Array.isArray(rawArg)
            ? rawArg
            : rawArg &&
                typeof rawArg === "object" &&
                Array.isArray((rawArg as { rules?: unknown }).rules)
              ? (rawArg as { rules: unknown[] }).rules
              : null;
          if (!list) throw new Error("Rules payload is missing.");
          const normalized = normalizeAndValidateRules(list as ReviewRule[]);
          savedReviewRules = normalized;
          return { rules: normalized.map(cloneRule) } satisfies ReviewRules;
        }
        case "run_review_checks": {
          const worktreePath = String(args.worktreePath ?? "");
          const info = findWorktree(worktreePath);
          if (!info) throw new Error(`Worktree not found: ${worktreePath}`);
          await sleep(320);
          return validationFor(info, args.baseBranch, "deterministic");
        }
        case "validate_review": {
          const requestId = String(args.requestId ?? "");
          const worktreePath = String(args.worktreePath ?? "");
          const agent = String(args.agent ?? "claude") as AgentId;
          const info = findWorktree(worktreePath);
          if (!info) throw new Error(`Worktree not found: ${worktreePath}`);
          const agentInfo = agents.find((a) => a.id === agent);
          if (!agentInfo || !agentInfo.installed) throw new Error(`${agent} is not installed`);
          for (let i = 0; i < 6; i++) {
            if (cancelled.has(requestId)) {
              cancelled.delete(requestId);
              throw new Error("Cancelled by user");
            }
            await sleep(110);
          }
          if (cancelled.has(requestId)) {
            cancelled.delete(requestId);
            throw new Error("Cancelled by user");
          }
          return validationFor(info, args.baseBranch, "full");
        }
        case "list_review_branches": {
          requireProject();
          const worktreePath = String(args.worktreePath ?? "");
          const info = worktreeInfoList().find((w) => w.path === worktreePath);
          if (!info) throw new Error(`Worktree not found: ${worktreePath}`);
          return reviewBranchesFor(info);
        }
        case "get_review_commits": {
          requireProject();
          const worktreePath = String(args.worktreePath ?? "");
          const info = worktreeInfoList().find((w) => w.path === worktreePath);
          if (!info) throw new Error(`Worktree not found: ${worktreePath}`);
          if (info.isMain) return [];
          const baseArg = typeof args.baseBranch === "string" ? args.baseBranch.trim() : "";
          return reviewCommitsFor(info, baseArg) satisfies ReviewCommit[];
        }
        case "get_review_overview": {
          const worktreePath = String(args.worktreePath ?? "");
          const info = findWorktree(worktreePath);
          if (!info) throw new Error(`Worktree not found: ${worktreePath}`);
          // Simulate the worktree indexing pass so the calm loading state is exercised.
          await sleep(450);
          return overviewFor(info, args.baseBranch) satisfies ReviewOverviewPayload;
        }
        case "get_review_file": {
          const worktreePath = String(args.worktreePath ?? "");
          const filePath = normalizeWorktreePath(String(args.filePath ?? ""));
          const info = findWorktree(worktreePath);
          if (!info) throw new Error(`Worktree not found: ${worktreePath}`);
          if (info.isMain) {
            throw new Error("Cannot read a worktree file from the main worktree in review mode.");
          }
          const source = MOCK_REVIEW_SOURCES[filePath];
          if (source) {
            await sleep(70);
            return {
              path: filePath,
              content: source.content,
              language: source.language,
            } satisfies ReviewFileSource;
          }
          const fixtureLines = graph.fileLines.get(filePath);
          if (fixtureLines) {
            await sleep(70);
            const spec = FILES.find((f) => f.path === filePath);
            return {
              path: filePath,
              content: fixtureLines.join("\n"),
              language: spec?.language ?? "ts",
            } satisfies ReviewFileSource;
          }
          throw new Error(`File not found in worktree: ${filePath}`);
        }
        case "commit_and_push_worktree": {
          const worktreePath = String(args.worktreePath ?? "");
          const message = String(args.message ?? "").trim() || "Update worktree changes";
          const wantPush = Boolean(args.push);
          const wantPr = Boolean(args.createPr) && wantPush;
          const prTitle = typeof args.prTitle === "string" ? args.prTitle.trim() : "";
          const info = findWorktree(worktreePath);
          if (!info) throw new Error(`Worktree not found: ${worktreePath}`);
          if (info.isMain) {
            throw new Error("Create PR works on linked worktrees under .worktrees/<name>.");
          }
          await sleep(450);
          const spec = worktreeSpecFor(info);
          const dirtyNow = spec ? spec.dirtyFiles : info.dirtyFiles;
          const committed = dirtyNow > 0;
          const commitHash = committed
            ? hashId(`${worktreePath}:${message}:${Date.now()}`).slice(0, 7)
            : null;
          if (committed) {
            if (spec) {
              spec.dirtyFiles = 0;
              spec.head = commitHash as string;
            }
            const created = createdWorktrees.find((w) => w.path === worktreePath || w.relativePath === worktreePath);
            if (created) created.dirtyFiles = 0;
          }
          const pushed = wantPush;
          const prUrl = wantPush && wantPr ? "https://github.com/acme/acme-web/pull/42" : null;
          const parts: string[] = [];
          if (committed) parts.push(`Committed ${commitHash} with “${message}”.`);
          if (pushed) parts.push(`Pushed ${info.branch} to origin.`);
          if (prUrl) {
            parts.push(`Opened pull request${prTitle ? ` “${prTitle}”` : ""}: ${prUrl}`);
          }
          const summary = parts.length > 0 ? parts.join(" ") : "Nothing to commit or push.";
          return {
            committed,
            commitHash,
            pushed,
            branch: info.branch,
            prUrl,
            summary,
          } satisfies WorktreeSyncResult;
        }
        case "list_agent_runs":
          return agentRuns.map((r) => ({ ...r })) satisfies AgentRun[];
        case "start_agent_run": {
          const title = String(args.title ?? "").trim();
          const prompt = String(args.prompt ?? "").trim();
          if (!title) throw new Error("Add a title for this agent run.");
          if (!prompt) throw new Error("Add a prompt for this agent run.");
          const agent = String(args.agent ?? "claude") as AgentId;
          const agentInfo = agents.find((a) => a.id === agent);
          if (!agentInfo || !agentInfo.installed) throw new Error(`${agent} is not installed`);
          const root =
            (requireProject().root || DEFAULT_PROJECT_ROOT).replace(/\/+$/, "") ||
            DEFAULT_PROJECT_ROOT;
          const reusePath =
            typeof args.worktreePath === "string" && args.worktreePath.trim()
              ? args.worktreePath.trim()
              : null;
          let slug = slugifyForRun(String(args.slug ?? ""), slugifyForRun(title, "agent-run"));
          let worktreePath: string;
          if (reusePath) {
            worktreePath = reusePath;
          } else {
            const baseSlug = slug;
            let attempt = 1;
            worktreePath = `${root}/.worktrees/${slug}`;
            while (
              agentRuns.some((r) => r.worktreePath === worktreePath) ||
              createdWorktrees.some((w) => w.path === worktreePath) ||
              MOCK_WORKTREES.some((spec) => `.worktrees/${slug}` === spec.relativePath)
            ) {
              attempt += 1;
              slug = `${baseSlug}-${attempt}`;
              worktreePath = `${root}/.worktrees/${slug}`;
            }
          }
          const branch =
            typeof args.branch === "string" && args.branch.trim()
              ? args.branch.trim()
              : `feat/${slug}`;
          const createdAt = Date.now();
          const id = `run-${hashId(`${title}:${createdAt}:${agentRuns.length}`)}`;
          const modelArg =
            typeof args.model === "string" && args.model.trim()
              ? args.model.trim()
              : MODELS[agent] ?? null;
          const run: AgentRun = {
            id,
            title,
            prompt,
            agent,
            model: modelArg,
            worktreePath,
            branch,
            slug,
            status: "queued",
            createdAt,
            startedAt: null,
            finishedAt: null,
            exitCode: null,
            error: null,
          };
          agentRuns.push(run);
          agentRunLogs.set(run.id, "");
          persistAgentRuns();
          void simulateAgentRun(run);
          return { ...run } satisfies AgentRun;
        }
        case "stop_agent_run": {
          const runId = String(args.runId ?? "");
          const run = agentRuns.find((r) => r.id === runId);
          if (!run) throw new Error(`Agent run not found: ${runId}`);
          if (run.status === "running" || run.status === "queued") {
            stoppedRunIds.add(runId);
            run.status = "cancelled";
            run.finishedAt = Date.now();
            run.error = "Stopped by user";
            const line = "\n[stopped by user]\n";
            agentRunLogs.set(runId, (agentRunLogs.get(runId) ?? "") + line);
            persistAgentRuns();
            emitAgent({ runId, type: "chunk", delta: line, run: { ...run } });
            emitAgent({ runId, type: "done", message: "Stopped by user", run: { ...run } });
          }
          return null;
        }
        case "get_agent_run_log": {
          const runId = String(args.runId ?? "");
          if (!agentRuns.some((r) => r.id === runId)) {
            throw new Error(`Agent run not found: ${runId}`);
          }
          const raw = agentRunLogs.get(runId) ?? "";
          const maxChars = Number(args.maxChars ?? 0);
          if (Number.isFinite(maxChars) && maxChars > 0 && raw.length > maxChars) {
            return raw.slice(raw.length - Math.floor(maxChars));
          }
          return raw;
        }
        case "manager_chat": {
          const requestId = String(args.requestId ?? "");
          if (!requestId) throw new Error("Missing requestId");
          const message = String(args.message ?? "").trim();
          if (!message) throw new Error("Message is empty.");
          const agent = String(args.agent ?? "claude") as AgentId;
          const agentInfo = agents.find((a) => a.id === agent);
          if (!agentInfo || !agentInfo.installed) {
            emitManager({ requestId, type: "error", message: `${agent} is not installed` });
            throw new Error(`${agent} is not installed`);
          }
          const ensureNotCancelled = () => {
            if (cancelled.has(requestId)) {
              cancelled.delete(requestId);
              emitManager({ requestId, type: "error", message: "Cancelled by user" });
              throw new Error("Cancelled by user");
            }
          };
          emitManager({ requestId, type: "status", message: "Reading the project…" });
          await sleep(180);
          ensureNotCancelled();
          // One-shot simulated failure for exercising the error/Retry path.
          if (!managerErrorUsed && /trigger error|\[error\]/i.test(message)) {
            managerErrorUsed = true;
            const failure = "The manager could not reach the coding agent.";
            emitManager({ requestId, type: "error", message: failure });
            throw new Error(failure);
          }
          emitManager({ requestId, type: "status", message: "Planning tasks…" });
          await sleep(160);
          ensureNotCancelled();
          emitManager({ requestId, type: "status", message: "Writing the plan…" });
          const reply = managerReplyFor(message, agent);
          // Raw output chunks (the frontend cleans JSON noise for its live tail).
          const raw = JSON.stringify(reply);
          const chunkSize = 42;
          for (let i = 0; i < raw.length; i += chunkSize) {
            ensureNotCancelled();
            emitManager({ requestId, type: "chunk", delta: raw.slice(i, i + chunkSize) });
            await sleep(42);
          }
          await sleep(60);
          ensureNotCancelled();
          emitManager({ requestId, type: "done", reply });
          return reply satisfies ManagerChatReply;
        }
        case "cancel_manager_chat": {
          const requestId = String(args.requestId ?? "");
          if (requestId) cancelled.add(requestId);
          return null;
        }
        case "predict_prompt_paths":
          return predictPaths(String(args.prompt ?? ""), Number(args.limit ?? 5));
        case "generate_learn_module": {
          const requestId = String(args.requestId ?? "");
          const topic = String(args.topic ?? "").trim();
          if (!topic) throw new Error("Topic is required");
          if (!requestId) throw new Error("requestId is required");
          emitLearn({ requestId, type: "status", message: "planning lesson" });
          await sleep(420);
          if (cancelled.has(requestId)) throw new Error("Cancelled");
          const sample: LearnModule = {
            id: null,
            title: "Count edges by kind",
            goal: `A tiny lesson built around “${topic.length > 80 ? `${topic.slice(0, 77)}…` : topic}”: group graph edges with one small loop.`,
            minutes: 6,
            steps: [
              {
                heading: "Every relationship is an edge",
                body: "An edge has a source, a target and a kind such as calls or imports. Counting kinds tells you what a codebase is mostly made of.",
              },
              {
                heading: "Group with one pass",
                body: "Walk the edge list once and keep a tally object keyed by edge.kind — no nested loops needed.",
              },
              {
                heading: "Edge cases still count",
                body: "Kinds you did not expect still get counted, and an empty edge list returns an empty object.",
              },
            ],
            lab: {
              title: "Count edges by kind",
              fnName: "countByKind",
              intro: "Write countByKind(edges) so it returns an object mapping each edge kind to how many times it appears.",
              starter:
                "function countByKind(edges) {\n  // TODO: keep a tally object keyed by edge.kind.\n  // TODO: return the tally.\n  return {};\n}\n",
              tests: [
                { name: "empty graph", args: [[]], expected: {} },
                {
                  name: "counts calls and imports",
                  args: [
                    [
                      { source: "a", target: "b", kind: "calls" },
                      { source: "b", target: "c", kind: "calls" },
                      { source: "a", target: "c", kind: "imports" },
                    ],
                  ],
                  expected: { calls: 2, imports: 1 },
                },
                {
                  name: "other kinds count too",
                  args: [[{ source: "x", target: "y", kind: "references" }]],
                  expected: { references: 1 },
                },
                {
                  name: "mixed kinds stay separate",
                  args: [
                    [
                      { source: "a", target: "b", kind: "instantiates" },
                      { source: "b", target: "a", kind: "calls" },
                      { source: "c", target: "a", kind: "instantiates" },
                    ],
                  ],
                  expected: { instantiates: 2, calls: 1 },
                },
              ],
              hints: [
                "Start with an empty object accumulator.",
                "For each edge, use edge.kind as the key in the tally.",
                "Increment with tally[kind] = (tally[kind] ?? 0) + 1.",
              ],
              solution:
                "function countByKind(edges) {\n  const tally = {};\n  for (const edge of edges) {\n    tally[edge.kind] = (tally[edge.kind] ?? 0) + 1;\n  }\n  return tally;\n}\n",
            },
          };
          emitLearn({ requestId, type: "chunk", delta: JSON.stringify(sample).slice(0, 160) });
          await sleep(380);
          if (cancelled.has(requestId)) throw new Error("Cancelled");
          emitLearn({ requestId, type: "done", module: sample });
          return sample;
        }
        case "cancel_learn_generation": {
          const requestId = String(args.requestId ?? "");
          if (requestId) cancelled.add(requestId);
          return null;
        }
        case "harness_open":
        case "harness_set_bounds":
        case "harness_navigate":
        case "harness_action":
        case "harness_close":
          throw new Error("Embedded web view is only available in the desktop app.");
        case "plugin:dialog|open":
          return "/Users/demo/acme-web";
        default:
          throw new Error(`Mock backend does not implement command "${cmd}"`);
      }
    },
    { shouldMockEvents: true },
  );

}
