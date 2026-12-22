// Pure, project-specific presentation helpers for the Learn view.
// Everything here is derived from live project data (graph, entries, map,
// worktrees, pull requests, agent detection) — never from hardcoded samples.

import type {
  AgentInfo,
  AgentRun,
  AgentRunStatus,
  CallFlowPayload,
  EntryHub,
  EntryPointFile,
  EntryPointsPayload,
  GraphStats,
  LearnGraphPayload,
  MapPayload,
  ModuleNode,
  NodeRef,
  OpenPullRequest,
  WorktreeInfo,
} from "../types/wire";
import {
  demoCallers,
  demoHubRanking,
  demoReachableLayers,
  demoShortestPathInfo,
  type LiveLabGraph,
} from "./learnDemos";
import { TOTAL_LEARN_MINUTES } from "./learnPlan";

export interface CourseFact {
  key: string;
  vars: Record<string, string | number>;
}

export interface CourseSummary {
  files: number;
  symbols: number;
  edges: number;
  minutes: number;
}

function fileBasename(path: string | null | undefined): string {
  const clean = (path ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

/** Best human label for a graph node (symbol name, qualified name, or file name). */
export function nodeDisplayName(node: {
  id: string;
  name?: string | null;
  qualifiedName?: string | null;
  filePath?: string | null;
}): string {
  const name = (node.name ?? "").trim();
  if (name) return name;
  const qualified = (node.qualifiedName ?? "").trim();
  if (qualified) return qualified;
  return fileBasename(node.filePath) || node.id;
}

/** Top modules from the live map, ranked by symbols then files. */
export function topModules(map: MapPayload | null | undefined, limit = 4): ModuleNode[] {
  if (!map || !Array.isArray(map.modules) || limit <= 0) return [];
  return map.modules
    .filter((mod) => mod && ((mod.fileCount ?? 0) > 0 || (mod.symbolCount ?? 0) > 0))
    .slice()
    .sort(
      (a, b) =>
        (b.symbolCount ?? 0) - (a.symbolCount ?? 0) ||
        (b.fileCount ?? 0) - (a.fileCount ?? 0) ||
        String(a.label ?? "").localeCompare(String(b.label ?? "")),
    )
    .slice(0, limit);
}

/** First real entry file: a top-level runner if present, otherwise the first test file. */
export function primaryEntry(entries: EntryPointsPayload | null | undefined): EntryPointFile | null {
  if (!entries) return null;
  return entries.topLevel?.[0] ?? entries.tests?.[0] ?? null;
}

/** Most recently updated open pull request (falls back to highest PR number on ties). */
export function pickLatestOpenPr(prs: OpenPullRequest[] | null | undefined): OpenPullRequest | null {
  const list = (prs ?? []).filter((pr): pr is OpenPullRequest => Boolean(pr));
  if (list.length === 0) return null;
  return list.slice().sort((a, b) => {
    const ta = Date.parse(a.updatedAt ?? "");
    const tb = Date.parse(b.updatedAt ?? "");
    const va = Number.isFinite(ta) ? ta : 0;
    const vb = Number.isFinite(tb) ? tb : 0;
    return vb - va || (b.number ?? 0) - (a.number ?? 0);
  })[0];
}

/** Fact describing the change currently visible for review (worktree first, else open PR). */
export function reviewFact(input: {
  reviewLive?: { branch: string; base: string } | null;
  prs?: OpenPullRequest[] | null;
}): CourseFact | null {
  const live = input.reviewLive;
  if (live && live.branch && live.base) {
    return {
      key: "Branch {branch} → {base}",
      vars: { branch: live.branch, base: live.base },
    };
  }
  const pr = pickLatestOpenPr(input.prs);
  if (pr) {
    return {
      key: "Open PR #{number} · {branch}",
      vars: { number: pr.number, branch: pr.headBranch },
    };
  }
  return null;
}

/** Installed agent configured as preferred, else the first installed agent. */
export function choosePreferredAgent(
  agents: AgentInfo[] | null | undefined,
  preferredAgentId?: string | null,
): AgentInfo | null {
  const installed = (agents ?? []).filter((agent) => agent && agent.installed);
  if (preferredAgentId) {
    const configured = installed.find((agent) => agent.id === preferredAgentId);
    if (configured) return configured;
  }
  return installed[0] ?? null;
}

export interface CourseFactsInput {
  stats: GraphStats | null;
  entries: EntryPointsPayload | null;
  flow?: CallFlowPayload | null;
  map: MapPayload | null;
  live: LearnGraphPayload | null;
  labGraph: LiveLabGraph | null;
  reviewLive?: { branch: string; base: string } | null;
  prs?: OpenPullRequest[] | null;
  /** `null` means agent detection has not finished yet. */
  agents?: AgentInfo[] | null;
  preferredAgentId?: string | null;
  /** Whether the initial project data request finished (controls fallback copy). */
  loaded?: boolean;
}

export interface CourseFacts {
  summary: CourseSummary | null;
  levelFacts: Record<number, CourseFact | null>;
  itemFacts: Record<string, CourseFact | null>;
  topModules: ModuleNode[];
  moduleCount: number | null;
  hub: EntryHub | null;
  hubName: string | null;
  entry: EntryPointFile | null;
  entryName: string | null;
  symbol: NodeRef | null;
  symbolName: string | null;
  preferredAgent: AgentInfo | null;
  latestPr: OpenPullRequest | null;
}

function hubFact(hub: EntryHub | null, hubName: string | null): CourseFact | null {
  if (!hub || !hubName) return null;
  const n = Math.max(0, hub.dependents);
  if (n === 1) {
    return { key: "Top hub {hub} · 1 dependent", vars: { hub: hubName } };
  }
  return { key: "Top hub {hub} · {n} dependents", vars: { hub: hubName, n } };
}

function agentName(agent: AgentInfo): string {
  return (agent.name || agent.id || "").trim();
}

/**
 * Builds all project-specific Learn copy: course summary, level/item facts,
 * the "at a glance" modules/hub/entry and preferred agent. Missing data yields
 * null facts so the UI can show honest loading/empty states.
 */
export function buildCourseFacts(input: CourseFactsInput): CourseFacts {
  const { stats, entries, flow, map, live, labGraph } = input;
  const loaded = input.loaded ?? true;
  const modules = topModules(map, 4);
  const moduleCount = map && Array.isArray(map.modules) ? map.modules.length : 0;
  const hub = entries?.hubs?.[0] ?? null;
  const hubName = hub ? nodeDisplayName(hub.node) : null;
  const entry = primaryEntry(entries);
  const entryName = entry ? nodeDisplayName(entry.node) : null;
  const flowRootName = flow?.root ? nodeDisplayName(flow.root) : null;
  const symbol = hub?.node ?? live?.nodes?.[0] ?? null;
  const symbolName = symbol ? nodeDisplayName(symbol) : null;
  const preferredAgent = choosePreferredAgent(input.agents ?? null, input.preferredAgentId);
  const latestPr = pickLatestOpenPr(input.prs);
  const review = reviewFact({ reviewLive: input.reviewLive ?? null, prs: input.prs ?? null });
  const agentKnown = input.agents != null;
  const hubItemFact = hubFact(hub, hubName);
  const agentFact: CourseFact | null = preferredAgent
    ? { key: "{agent} ready", vars: { agent: agentName(preferredAgent) } }
    : agentKnown
      ? { key: "No agent CLI yet", vars: {} }
      : null;

  const summary: CourseSummary | null = stats
    ? {
        files: stats.files,
        symbols: stats.nodes,
        edges: stats.edges,
        minutes: TOTAL_LEARN_MINUTES,
      }
    : null;

  const levelFacts: Record<number, CourseFact | null> = { 1: null, 2: null, 3: null };
  if (moduleCount > 0 && entryName) {
    levelFacts[1] = {
      key: "{modules} modules · entry {entry}",
      vars: { modules: moduleCount, entry: entryName },
    };
  } else if (moduleCount > 0) {
    levelFacts[1] = { key: "{modules} modules", vars: { modules: moduleCount } };
  } else if (entryName) {
    levelFacts[1] = { key: "Entry {entry}", vars: { entry: entryName } };
  } else if (stats) {
    levelFacts[1] = {
      key: "{files} files · {symbols} symbols",
      vars: { files: stats.files, symbols: stats.nodes },
    };
  }
  levelFacts[2] =
    hubItemFact ??
    (symbolName ? { key: "Start from {symbol}", vars: { symbol: symbolName } } : null);
  levelFacts[3] =
    review ??
    (preferredAgent
      ? { key: "{agent} ready", vars: { agent: agentName(preferredAgent) } }
      : agentKnown
        ? { key: "No agent CLI detected yet", vars: {} }
        : null);

  const labFact: CourseFact | null =
    labGraph && labGraph.nodes.length >= 2 && labGraph.calls.length > 0
      ? {
          key: "Live graph · {symbols} symbols · {calls} calls",
          vars: { symbols: labGraph.nodes.length, calls: labGraph.calls.length },
        }
      : loaded
        ? { key: "Basic tests · no call graph yet", vars: {} }
        : null;

  const itemFacts: Record<string, CourseFact | null> = {
    shape: stats
      ? moduleCount > 0
        ? {
            key: "{modules} modules · {symbols} symbols",
            vars: { modules: moduleCount, symbols: stats.nodes },
          }
        : {
            key: "{files} files · {symbols} symbols",
            vars: { files: stats.files, symbols: stats.nodes },
          }
      : null,
    start: entryName || flowRootName
      ? { key: "Starts at {entry}", vars: { entry: entryName ?? flowRootName ?? "" } }
      : null,
    hubs: hubItemFact,
    symbol: symbol
      ? symbol.filePath
        ? {
            key: "{symbol} in {file}",
            vars: { symbol: symbolName ?? symbol.id, file: fileBasename(symbol.filePath) },
          }
        : { key: "Deep-dive: {symbol}", vars: { symbol: symbolName ?? symbol.id } }
      : null,
    review,
    agents: agentFact,
    "direct-callers": labFact,
    "reachable-within": labFact,
    "shortest-path": labFact,
    "top-hubs": labFact,
  };

  return {
    summary,
    levelFacts,
    itemFacts,
    topModules: modules,
    moduleCount: moduleCount > 0 ? moduleCount : null,
    hub,
    hubName,
    entry,
    entryName,
    symbol,
    symbolName,
    preferredAgent,
    latestPr,
  };
}

// ---------------------------------------------------------------------------
// Agents: detection + runs + worktrees → calm live team view
// ---------------------------------------------------------------------------

export type AgentStatusTone = "active" | "ok" | "danger" | "muted";

export interface AgentTeamEntry {
  id: string;
  name: string;
  installed: boolean;
  version: string | null;
  preferred: boolean;
  statusKey: string;
}

export interface AgentRunRow {
  id: string;
  title: string;
  agent: string;
  agentName: string;
  status: AgentRunStatus;
  statusKey: string;
  tone: AgentStatusTone;
  branch: string;
  worktreePath: string;
  createdAt: number;
}

export interface AgentWorktreeRow {
  path: string;
  relativePath: string;
  branch: string;
  dirtyFiles: number;
}

export interface AgentTeamState {
  agents: AgentTeamEntry[];
  installed: AgentTeamEntry[];
  hasInstalled: boolean;
  preferred: AgentTeamEntry | null;
  runs: AgentRunRow[];
  worktrees: AgentWorktreeRow[];
}

/** Snapshot fetched by LearnView from detectAgents + listAgentRuns + listWorktrees. */
export interface AgentTeamSnapshot {
  loading: boolean;
  error: string | null;
  agents: AgentInfo[];
  runs: AgentRun[];
  worktrees: WorktreeInfo[];
  /** True once the first fetch has settled (even if some calls failed). */
  ready: boolean;
}

const AGENT_FALLBACK_NAMES: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "opencode",
};

function agentDisplayName(id: string, agents: AgentInfo[]): string {
  const found = agents.find((agent) => agent.id === id);
  if (found && (found.name || found.id)) return found.name || found.id;
  return AGENT_FALLBACK_NAMES[id] ?? id;
}

/** Translation key + visual tone for a worker run status. */
export function runStatusMeta(status: AgentRunStatus | string | null | undefined): {
  key: string;
  tone: AgentStatusTone;
} {
  switch (status) {
    case "running":
      return { key: "Working", tone: "active" };
    case "queued":
      return { key: "Queued", tone: "muted" };
    case "succeeded":
      return { key: "Done", tone: "ok" };
    case "failed":
      return { key: "Failed", tone: "danger" };
    case "cancelled":
      return { key: "Stopped", tone: "muted" };
    default:
      return { key: "Queued", tone: "muted" };
  }
}

/** Maps real agent detection, runs and worktrees into display rows (no fabricated entries). */
export function buildAgentTeamState(
  agents: AgentInfo[] | null | undefined,
  runs: AgentRun[] | null | undefined,
  worktrees: WorktreeInfo[] | null | undefined,
  preferredAgentId?: string | null,
  maxRuns = 3,
): AgentTeamState {
  const agentList = (agents ?? []).filter((agent): agent is AgentInfo => Boolean(agent));
  const preferredAgent =
    (preferredAgentId
      ? agentList.find((agent) => agent.id === preferredAgentId && agent.installed)
      : undefined) ?? null;
  const entries: AgentTeamEntry[] = agentList.map((agent) => ({
    id: agent.id,
    name: agent.name || AGENT_FALLBACK_NAMES[agent.id] || agent.id,
    installed: Boolean(agent.installed),
    version: agent.version?.trim() ? agent.version.trim() : null,
    preferred: Boolean(preferredAgent && preferredAgent.id === agent.id),
    statusKey: agent.installed ? "Installed" : "Not installed",
  }));
  const installed = entries.filter((entry) => entry.installed);
  const preferred = entries.find((entry) => entry.preferred) ?? null;

  const isActive = (status: AgentRunStatus): boolean => status === "running" || status === "queued";
  const runRows: AgentRunRow[] = (runs ?? [])
    .filter((run): run is AgentRun => Boolean(run))
    .slice()
    .sort(
      (a, b) =>
        Number(isActive(b.status)) - Number(isActive(a.status)) ||
        (b.createdAt ?? 0) - (a.createdAt ?? 0) ||
        String(a.id).localeCompare(String(b.id)),
    )
    .slice(0, Math.max(0, maxRuns))
    .map((run) => {
      const meta = runStatusMeta(run.status);
      return {
        id: run.id,
        title: (run.title ?? "").trim() || run.id,
        agent: run.agent,
        agentName: agentDisplayName(run.agent, agentList),
        status: run.status,
        statusKey: meta.key,
        tone: meta.tone,
        branch: run.branch ?? "",
        worktreePath: run.worktreePath ?? "",
        createdAt: run.createdAt ?? 0,
      };
    });

  const worktreeRows: AgentWorktreeRow[] = (worktrees ?? [])
    .filter((worktree): worktree is WorktreeInfo => Boolean(worktree) && !worktree.isMain)
    .slice()
    .sort(
      (a, b) =>
        (b.dirtyFiles ?? 0) - (a.dirtyFiles ?? 0) ||
        String(a.branch ?? "").localeCompare(String(b.branch ?? "")) ||
        String(a.path ?? "").localeCompare(String(b.path ?? "")),
    )
    .map((worktree) => ({
      path: worktree.path,
      relativePath: worktree.relativePath,
      branch: worktree.branch,
      dirtyFiles: Math.max(0, worktree.dirtyFiles ?? 0),
    }));

  return {
    agents: entries,
    installed,
    hasInstalled: installed.length > 0,
    preferred,
    runs: runRows,
    worktrees: worktreeRows,
  };
}

// ---------------------------------------------------------------------------
// Labs: real project context + micro-quiz from the live graph slice
// ---------------------------------------------------------------------------

export interface LabContext {
  labId: string;
  key: string;
  vars: Record<string, string | number>;
  /** Real symbol labels in the live slice (layout order). */
  nodes: string[];
  target?: string;
  callers?: string[];
  start?: string;
  reachable?: string[];
  from?: string;
  to?: string;
  hops?: number;
  hub?: string;
  hubCallers?: number;
}

export interface LabQuizChoice {
  id: string;
  label: string;
}

export interface LabQuiz {
  labId: string;
  questionKey: string;
  vars: Record<string, string | number>;
  choices: LabQuizChoice[];
  answerId: string;
}

function usableLive(live: LiveLabGraph | null | undefined): live is LiveLabGraph {
  return Boolean(live && live.nodes.length >= 2 && live.calls.length > 0);
}

function targetWithMostCallers(live: LiveLabGraph): string {
  const counts = new Map<string, number>();
  for (const edge of live.calls) {
    if (edge.source === edge.target) continue;
    counts.set(edge.target, (counts.get(edge.target) ?? 0) + 1);
  }
  const ranked = Array.from(counts.entries()).sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  return ranked[0]?.[0] ?? live.nodes[0]?.id ?? "";
}

function startWithMostReach(live: LiveLabGraph): string {
  let best = live.calls[0]?.source ?? live.nodes[0]?.id ?? "";
  let bestCount = -1;
  for (const node of live.nodes) {
    const count = Object.keys(demoReachableLayers(live.calls, node.id, 2)).length;
    if (count > bestCount) {
      bestCount = count;
      best = node.id;
    }
  }
  return best;
}

function longestShortestPair(live: LiveLabGraph): { from: string; to: string } | null {
  let best: { from: string; to: string; hops: number } | null = null;
  for (const from of live.nodes) {
    for (const to of live.nodes) {
      if (from.id === to.id) continue;
      const info = demoShortestPathInfo(live.calls, from.id, to.id);
      if (info.path && (!best || info.path.length > best.hops)) {
        best = { from: from.id, to: to.id, hops: info.path.length };
      }
    }
  }
  return best ? { from: best.from, to: best.to } : null;
}

/** Real project example line for each lab (null when no live call-graph slice exists). */
export function buildLabContext(labId: string, live: LiveLabGraph | null | undefined): LabContext | null {
  if (!usableLive(live)) return null;
  const nodes = live.nodes.map((node) => node.id);
  switch (labId) {
    case "direct-callers": {
      const target = targetWithMostCallers(live);
      if (!target) return null;
      const callers = demoCallers(live.calls, target);
      if (callers.length === 0) {
        return {
          labId,
          key: "{target} has no callers in this slice",
          vars: { target },
          nodes,
          target,
          callers,
        };
      }
      return {
        labId,
        key: "{target} is called by {callers}",
        vars: { target, callers: callers.join(", ") },
        nodes,
        target,
        callers,
      };
    }
    case "reachable-within": {
      const start = startWithMostReach(live);
      if (!start) return null;
      const reachable = Object.keys(demoReachableLayers(live.calls, start, 2)).sort();
      if (reachable.length === 0) {
        return {
          labId,
          key: "From {start}: no outgoing calls within 2 hops",
          vars: { start },
          nodes,
          start,
          reachable,
        };
      }
      return {
        labId,
        key: "Within 2 hops of {start}: {names}",
        vars: { start, names: reachable.join(", ") },
        nodes,
        start,
        reachable,
      };
    }
    case "shortest-path": {
      const pair = longestShortestPair(live);
      if (!pair) return null;
      const info = demoShortestPathInfo(live.calls, pair.from, pair.to);
      if (!info.path || info.path.length < 2) return null;
      const hops = info.path.length - 1;
      return {
        labId,
        key:
          hops === 1
            ? "Direct call: {from} → {to}"
            : "Shortest chain: {from} → {to} ({hops} hops)",
        vars: { from: pair.from, to: pair.to, hops, path: info.path.join(" → ") },
        nodes,
        from: pair.from,
        to: pair.to,
        hops,
      };
    }
    case "top-hubs": {
      const top = demoHubRanking(live.calls, 1)[0];
      if (!top) return null;
      return {
        labId,
        key:
          top.count === 1
            ? "Top hub: {hub} — 1 caller"
            : "Top hub: {hub} — {n} callers",
        vars: { hub: top.id, n: top.count, callers: top.callers.join(", ") },
        nodes,
        hub: top.id,
        hubCallers: top.count,
      };
    }
    default:
      return null;
  }
}

function buildChoices(answer: string, pool: string[], max = 3): LabQuizChoice[] {
  const distractors: string[] = [];
  for (const id of pool) {
    if (!id || id === answer || distractors.includes(id)) continue;
    distractors.push(id);
    if (distractors.length >= Math.max(1, max - 1)) break;
  }
  if (distractors.length === 0) return [];
  const ordered = [distractors[0], answer, ...distractors.slice(1)];
  return ordered.map((id) => ({ id, label: id }));
}

/** One calm multiple-choice check built from real symbols in the live slice. */
export function buildLabQuiz(labId: string, live: LiveLabGraph | null | undefined): LabQuiz | null {
  if (!usableLive(live)) return null;
  const nodes = live.nodes.map((node) => node.id);
  switch (labId) {
    case "direct-callers": {
      const target = targetWithMostCallers(live);
      const callers = demoCallers(live.calls, target);
      const answer = callers[0];
      if (!answer) return null;
      const choices = buildChoices(
        answer,
        nodes.filter((id) => !callers.includes(id)),
      );
      if (choices.length < 2) return null;
      return {
        labId,
        questionKey: "Which symbol calls {name}?",
        vars: { name: target },
        choices,
        answerId: answer,
      };
    }
    case "reachable-within": {
      const start = startWithMostReach(live);
      const oneHop = Object.keys(demoReachableLayers(live.calls, start, 1)).sort();
      const answer = oneHop[0];
      if (!answer) return null;
      const choices = buildChoices(
        answer,
        nodes.filter((id) => id !== start && !oneHop.includes(id)),
      );
      if (choices.length < 2) return null;
      return {
        labId,
        questionKey: "Which symbol can {name} reach in one hop?",
        vars: { name: start },
        choices,
        answerId: answer,
      };
    }
    case "shortest-path": {
      const pair = longestShortestPair(live);
      if (!pair) return null;
      const info = demoShortestPathInfo(live.calls, pair.from, pair.to);
      const answer = info.path?.[1];
      if (!answer) return null;
      const choices = buildChoices(
        answer,
        nodes.filter((id) => id !== pair.from && id !== answer),
      );
      if (choices.length < 2) return null;
      return {
        labId,
        questionKey: "Which symbol comes right after {from} on the shortest path to {to}?",
        vars: { from: pair.from, to: pair.to },
        choices,
        answerId: answer,
      };
    }
    case "top-hubs": {
      const ranking = demoHubRanking(live.calls, 4);
      const top = ranking[0];
      if (!top) return null;
      const answer = top.id;
      const pool = [
        ...ranking.slice(1).map((row) => row.id),
        ...nodes.filter((id) => id !== answer),
      ];
      const choices = buildChoices(answer, pool);
      if (choices.length < 2) return null;
      return {
        labId,
        questionKey: "Which symbol has the most callers?",
        vars: {},
        choices,
        answerId: answer,
      };
    }
    default:
      return null;
  }
}
