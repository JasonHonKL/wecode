import { describe, expect, it } from "vitest";
import {
  buildAgentTeamState,
  buildCourseFacts,
  buildLabContext,
  buildLabQuiz,
  choosePreferredAgent,
  pickLatestOpenPr,
  primaryEntry,
  reviewFact,
  runStatusMeta,
  topModules,
} from "../learnCourse";
import { buildLiveLabGraph, demoCallers, demoShortestPathInfo } from "../learnDemos";
import { TOTAL_LEARN_MINUTES } from "../learnPlan";
import type {
  AgentInfo,
  AgentRun,
  CallFlowPayload,
  EntryPointsPayload,
  GraphStats,
  LearnGraphPayload,
  MapPayload,
  NodeRef,
  OpenPullRequest,
  WorktreeInfo,
} from "../../types/wire";

function node(
  id: string,
  name: string,
  filePath = "src/api.ts",
  startLine = 10,
  kind: NodeRef["kind"] = "function",
): NodeRef {
  return {
    id,
    kind,
    name,
    qualifiedName: name,
    filePath,
    startLine,
    endLine: startLine + 8,
    signature: `function ${name}(input: string)`,
    isExported: true,
  };
}

const LIVE: LearnGraphPayload = {
  nodes: [
    node("n1", "request", "src/lib/api.ts", 344),
    node("n2", "readError", "src/lib/api.ts", 327),
    node("n3", "authorize", "src/lib/api.ts", 299),
    node("n4", "addOverlay", "src/features/overlay.ts", 1131),
    node("n5", "startCheckout", "src/features/checkout.ts", 954),
    node("n6", "editMessage", "src/features/chat.ts", 1063),
  ],
  edges: [
    { source: "n4", target: "n1", kind: "calls" },
    { source: "n5", target: "n1", kind: "calls" },
    { source: "n6", target: "n1", kind: "calls" },
    { source: "n1", target: "n2", kind: "calls" },
    { source: "n1", target: "n3", kind: "calls" },
    { source: "n2", target: "n1", kind: "calls" },
    { source: "n4", target: "n5", kind: "references" },
    { source: "n1", target: "n6", kind: "imports" },
  ],
};

const STATS: GraphStats = {
  files: 12,
  nodes: 120,
  edges: 240,
  nodesByKind: { function: 80, class: 10 },
  edgesByKind: { calls: 100 },
  lastIndexedAt: 1_700_000_000_000,
  dbSizeBytes: 2048,
};

const ENTRIES: EntryPointsPayload = {
  topLevel: [
    {
      node: node("f1", "main.ts", "src/main.ts", 1, "file"),
      callCount: 2,
      reaches: 5,
    },
  ],
  tests: [
    {
      node: node("f2", "app.test.ts", "tests/app.test.ts", 1, "file"),
      callCount: 1,
      reaches: 3,
    },
  ],
  hubs: [{ node: LIVE.nodes[0], dependents: 4 }],
};

const MAP: MapPayload = {
  root: "src",
  depth: 1,
  modules: [
    {
      id: "m-lib",
      label: "lib",
      path: "src/lib",
      fileCount: 4,
      symbolCount: 20,
      dependents: 2,
      files: [],
    },
    {
      id: "m-feat",
      label: "features",
      path: "src/features",
      fileCount: 8,
      symbolCount: 35,
      dependents: 1,
      files: [],
    },
    {
      id: "m-comp",
      label: "components",
      path: "src/components",
      fileCount: 6,
      symbolCount: 10,
      dependents: 3,
      files: [],
    },
    {
      id: "m-tests",
      label: "tests",
      path: "tests",
      fileCount: 2,
      symbolCount: 5,
      dependents: 0,
      files: [],
    },
  ],
  links: [],
  totalFiles: 20,
  excludedUncertain: 0,
};

const FLOW: CallFlowPayload = {
  root: ENTRIES.topLevel[0].node,
  depth: 3,
  nodes: [],
  edges: [],
  truncated: false,
};

const AGENTS: AgentInfo[] = [
  { id: "claude", name: "Claude Code", installed: true, version: "1.2.3" },
  { id: "codex", name: "Codex", installed: false },
  { id: "opencode", name: "opencode", installed: true, version: "0.5.0" },
];

function pr(number: number, updatedAt: string, overrides: Partial<OpenPullRequest> = {}): OpenPullRequest {
  return {
    number,
    title: `PR ${number}`,
    headBranch: `feat/${number}`,
    baseBranch: "main",
    author: "octocat",
    url: `https://github.com/o/r/pull/${number}`,
    isDraft: false,
    updatedAt,
    reviewDecision: null,
    mergeStateStatus: null,
    worktreePath: null,
    files: [{ path: "src/a.ts", additions: 3, deletions: 1 }],
    ...overrides,
  };
}

const RUNS: AgentRun[] = [
  {
    id: "run-failed",
    title: "Fix failing tests",
    prompt: "fix",
    agent: "claude",
    worktreePath: ".worktrees/fix",
    branch: "fix/tests",
    slug: "fix",
    status: "failed",
    createdAt: 100,
  },
  {
    id: "run-succeeded",
    title: "Document API",
    prompt: "docs",
    agent: "codex",
    worktreePath: ".worktrees/docs",
    branch: "docs/api",
    slug: "docs",
    status: "succeeded",
    createdAt: 300,
  },
  {
    id: "run-running",
    title: "Refactor request",
    prompt: "refactor",
    agent: "claude",
    worktreePath: ".worktrees/refactor",
    branch: "refactor/request",
    slug: "refactor",
    status: "running",
    createdAt: 200,
  },
  {
    id: "run-queued",
    title: "Add coverage",
    prompt: "tests",
    agent: "opencode",
    worktreePath: ".worktrees/tests",
    branch: "test/coverage",
    slug: "coverage",
    status: "queued",
    createdAt: 400,
  },
];

const WORKTREES: WorktreeInfo[] = [
  {
    path: "/repo",
    relativePath: ".",
    branch: "main",
    head: "abc",
    isMain: true,
    dirtyFiles: 0,
  },
  {
    path: "/repo/.worktrees/feature",
    relativePath: ".worktrees/feature",
    branch: "feat/feature",
    head: "def",
    isMain: false,
    dirtyFiles: 2,
  },
  {
    path: "/repo/.worktrees/clean",
    relativePath: ".worktrees/clean",
    branch: "feat/clean",
    head: "ghi",
    isMain: false,
    dirtyFiles: 0,
  },
];

describe("course facts from live project data", () => {
  it("personalizes summary, level facts and every item fact", () => {
    const facts = buildCourseFacts({
      stats: STATS,
      entries: ENTRIES,
      flow: FLOW,
      map: MAP,
      live: LIVE,
      labGraph: buildLiveLabGraph(LIVE),
      reviewLive: { branch: "feat/review", base: "main" },
      prs: [pr(2, "2026-01-01T00:00:00Z")],
      agents: AGENTS,
      preferredAgentId: "claude",
      loaded: true,
    });

    expect(facts.summary).toEqual({
      files: 12,
      symbols: 120,
      edges: 240,
      minutes: TOTAL_LEARN_MINUTES,
    });
    expect(facts.moduleCount).toBe(4);
    expect(facts.topModules.map((mod) => mod.label)).toEqual([
      "features",
      "lib",
      "components",
      "tests",
    ]);
    expect(facts.entryName).toBe("main.ts");
    expect(facts.hubName).toBe("request");
    expect(facts.symbolName).toBe("request");
    expect(facts.preferredAgent?.id).toBe("claude");

    expect(facts.levelFacts[1]).toEqual({
      key: "{modules} modules · entry {entry}",
      vars: { modules: 4, entry: "main.ts" },
    });
    expect(facts.levelFacts[2]).toEqual({
      key: "Top hub {hub} · {n} dependents",
      vars: { hub: "request", n: 4 },
    });
    expect(facts.levelFacts[3]).toEqual({
      key: "Branch {branch} → {base}",
      vars: { branch: "feat/review", base: "main" },
    });

    expect(facts.itemFacts.shape).toEqual({
      key: "{modules} modules · {symbols} symbols",
      vars: { modules: 4, symbols: 120 },
    });
    expect(facts.itemFacts.start).toEqual({
      key: "Starts at {entry}",
      vars: { entry: "main.ts" },
    });
    expect(facts.itemFacts.hubs).toEqual({
      key: "Top hub {hub} · {n} dependents",
      vars: { hub: "request", n: 4 },
    });
    expect(facts.itemFacts.symbol).toEqual({
      key: "{symbol} in {file}",
      vars: { symbol: "request", file: "api.ts" },
    });
    expect(facts.itemFacts.review).toEqual({
      key: "Branch {branch} → {base}",
      vars: { branch: "feat/review", base: "main" },
    });
    expect(facts.itemFacts.agents).toEqual({
      key: "{agent} ready",
      vars: { agent: "Claude Code" },
    });
    for (const labId of ["direct-callers", "reachable-within", "shortest-path", "top-hubs"]) {
      expect(facts.itemFacts[labId]).toEqual({
        key: "Live graph · {symbols} symbols · {calls} calls",
        vars: { symbols: 6, calls: 6 },
      });
    }
  });

  it("uses the latest real open PR when no worktree has changes", () => {
    const facts = buildCourseFacts({
      stats: STATS,
      entries: ENTRIES,
      flow: FLOW,
      map: null,
      live: LIVE,
      labGraph: buildLiveLabGraph(LIVE),
      reviewLive: null,
      prs: [
        pr(2, "2026-01-01T00:00:00Z"),
        pr(9, "2026-03-01T00:00:00Z", { headBranch: "feat/newest" }),
        pr(5, "2026-02-01T00:00:00Z"),
      ],
      agents: AGENTS,
      preferredAgentId: "claude",
      loaded: true,
    });
    // No map: level 1 falls back to the real entry file.
    expect(facts.levelFacts[1]).toEqual({ key: "Entry {entry}", vars: { entry: "main.ts" } });
    expect(facts.levelFacts[3]).toEqual({
      key: "Open PR #{number} · {branch}",
      vars: { number: 9, branch: "feat/newest" },
    });
    expect(facts.itemFacts.review).toEqual(facts.levelFacts[3]);
    expect(facts.latestPr?.number).toBe(9);
    // No map: shape falls back to live file/symbol counts.
    expect(facts.itemFacts.shape).toEqual({
      key: "{files} files · {symbols} symbols",
      vars: { files: 12, symbols: 120 },
    });
  });

  it("stays honest and empty when no project data exists", () => {
    const facts = buildCourseFacts({
      stats: null,
      entries: null,
      map: null,
      live: null,
      labGraph: null,
      loaded: false,
    });
    expect(facts.summary).toBeNull();
    expect(facts.levelFacts[1]).toBeNull();
    expect(facts.levelFacts[2]).toBeNull();
    expect(facts.levelFacts[3]).toBeNull();
    for (const id of [
      "shape",
      "start",
      "hubs",
      "symbol",
      "review",
      "agents",
      "direct-callers",
      "reachable-within",
      "shortest-path",
      "top-hubs",
    ]) {
      expect(facts.itemFacts[id]).toBeNull();
    }
    expect(facts.entry).toBeNull();
    expect(facts.hub).toBeNull();
    expect(facts.latestPr).toBeNull();
  });

  it("handles singular dependents, missing agents and fallback tests", () => {
    const facts = buildCourseFacts({
      stats: STATS,
      entries: {
        topLevel: [],
        tests: [],
        hubs: [{ node: LIVE.nodes[0], dependents: 1 }],
      },
      flow: null,
      map: null,
      live: null,
      labGraph: null,
      agents: [],
      loaded: true,
    });
    expect(facts.levelFacts[2]).toEqual({
      key: "Top hub {hub} · 1 dependent",
      vars: { hub: "request" },
    });
    expect(facts.levelFacts[3]).toEqual({ key: "No agent CLI detected yet", vars: {} });
    expect(facts.itemFacts.agents).toEqual({ key: "No agent CLI yet", vars: {} });
    expect(facts.itemFacts["direct-callers"]).toEqual({
      key: "Basic tests · no call graph yet",
      vars: {},
    });
    expect(facts.itemFacts.shape).toEqual({
      key: "{files} files · {symbols} symbols",
      vars: { files: 12, symbols: 120 },
    });
  });

  it("sorts and limits top modules safely", () => {
    expect(topModules(MAP, 2).map((mod) => mod.label)).toEqual(["features", "lib"]);
    expect(topModules(null)).toEqual([]);
    expect(topModules({ ...MAP, modules: [] })).toEqual([]);
    expect(topModules(MAP, 0)).toEqual([]);
  });

  it("picks the latest PR deterministically and builds review facts", () => {
    const list = [
      pr(3, "bad-date"),
      pr(4, "2026-01-01T00:00:00Z"),
      pr(8, "2026-01-01T00:00:00Z"),
    ];
    expect(pickLatestOpenPr(list)?.number).toBe(8);
    expect(pickLatestOpenPr([])).toBeNull();
    expect(pickLatestOpenPr(null)).toBeNull();
    expect(reviewFact({ reviewLive: null, prs: [] })).toBeNull();
    expect(
      reviewFact({
        reviewLive: { branch: "b", base: "main" },
        prs: [pr(1, "2026-01-01T00:00:00Z")],
      }),
    ).toEqual({ key: "Branch {branch} → {base}", vars: { branch: "b", base: "main" } });
  });

  it("picks the primary entry file and preferred installed agent", () => {
    expect(primaryEntry(ENTRIES)?.node.name).toBe("main.ts");
    expect(primaryEntry({ topLevel: [], tests: ENTRIES.tests, hubs: [] })?.node.name).toBe(
      "app.test.ts",
    );
    expect(primaryEntry(null)).toBeNull();
    expect(choosePreferredAgent(AGENTS, "opencode")?.id).toBe("opencode");
    expect(choosePreferredAgent(AGENTS, "codex")?.id).toBe("claude");
    expect(choosePreferredAgent(AGENTS, null)?.id).toBe("claude");
    expect(choosePreferredAgent([AGENTS[1]], null)).toBeNull();
  });
});

describe("agents team mapping", () => {
  it("maps detected agents, preferred settings, runs and linked worktrees", () => {
    const team = buildAgentTeamState(AGENTS, RUNS, WORKTREES, "claude", 3);
    expect(team.hasInstalled).toBe(true);
    expect(team.installed.map((agent) => agent.id)).toEqual(["claude", "opencode"]);
    expect(team.preferred?.id).toBe("claude");
    expect(team.agents.find((agent) => agent.id === "claude")?.preferred).toBe(true);
    expect(team.agents.find((agent) => agent.id === "codex")?.preferred).toBe(false);
    expect(team.agents.find((agent) => agent.id === "codex")?.statusKey).toBe("Not installed");
    expect(team.agents.find((agent) => agent.id === "opencode")?.version).toBe("0.5.0");

    // Active runs first (newest first), then terminal runs newest first, capped at maxRuns.
    expect(team.runs.map((run) => run.id)).toEqual([
      "run-queued",
      "run-running",
      "run-succeeded",
    ]);
    expect(team.runs.map((run) => run.statusKey)).toEqual(["Queued", "Working", "Done"]);
    expect(team.runs.map((run) => run.tone)).toEqual(["muted", "active", "ok"]);
    expect(team.runs[1].agentName).toBe("Claude Code");

    // Main worktree excluded; linked sorted by uncommitted changes first.
    expect(team.worktrees.map((wt) => wt.branch)).toEqual(["feat/feature", "feat/clean"]);
    expect(team.worktrees[0].dirtyFiles).toBe(2);
  });

  it("does not mark an uninstalled or unset agent as preferred", () => {
    const team = buildAgentTeamState(AGENTS, [], [], "codex");
    expect(team.preferred).toBeNull();
    expect(team.agents.every((agent) => !agent.preferred)).toBe(true);
    const empty = buildAgentTeamState([], [], [], "claude");
    expect(empty.hasInstalled).toBe(false);
    expect(empty.preferred).toBeNull();
    expect(empty.agents).toEqual([]);
    expect(empty.runs).toEqual([]);
    expect(empty.worktrees).toEqual([]);
  });

  it("maps every run status to a key and tone", () => {
    expect(runStatusMeta("running")).toEqual({ key: "Working", tone: "active" });
    expect(runStatusMeta("queued")).toEqual({ key: "Queued", tone: "muted" });
    expect(runStatusMeta("succeeded")).toEqual({ key: "Done", tone: "ok" });
    expect(runStatusMeta("failed")).toEqual({ key: "Failed", tone: "danger" });
    expect(runStatusMeta("cancelled")).toEqual({ key: "Stopped", tone: "muted" });
    expect(runStatusMeta("unknown")).toEqual({ key: "Queued", tone: "muted" });
  });
});

describe("labs live context and micro-quiz", () => {
  const live = buildLiveLabGraph(LIVE);

  it("builds real project examples for every lab", () => {
    expect(live).not.toBeNull();
    if (!live) return;

    const callers = buildLabContext("direct-callers", live);
    expect(callers?.target).toBe("request");
    expect(callers?.callers).toEqual([
      "addOverlay",
      "editMessage",
      "readError",
      "startCheckout",
    ]);
    expect(callers?.key).toBe("{target} is called by {callers}");
    expect(callers?.vars.target).toBe("request");
    expect(callers?.vars.callers).toBe("addOverlay, editMessage, readError, startCheckout");

    const reach = buildLabContext("reachable-within", live);
    expect(reach?.start).toBe("addOverlay");
    expect(reach?.reachable).toEqual(["authorize", "readError", "request"]);
    expect(reach?.key).toBe("Within 2 hops of {start}: {names}");
    expect(reach?.vars.names).toBe("authorize, readError, request");

    const shortest = buildLabContext("shortest-path", live);
    expect(shortest?.key).toBe("Shortest chain: {from} → {to} ({hops} hops)");
    const expectedPath = demoShortestPathInfo(live.calls, shortest?.from ?? "", shortest?.to ?? "");
    expect(expectedPath.path).toEqual([shortest?.from, "request", shortest?.to]);
    expect(shortest?.hops).toBe(2);
    expect(shortest?.vars.path).toBe(expectedPath.path?.join(" → "));

    const hubs = buildLabContext("top-hubs", live);
    expect(hubs?.hub).toBe("request");
    expect(hubs?.hubCallers).toBe(4);
    expect(hubs?.key).toBe("Top hub: {hub} — {n} callers");
    expect(hubs?.vars).toEqual({
      hub: "request",
      n: 4,
      callers: "addOverlay, editMessage, readError, startCheckout",
    });
  });

  it("returns null context and quiz without a usable live slice", () => {
    for (const id of ["direct-callers", "reachable-within", "shortest-path", "top-hubs"]) {
      expect(buildLabContext(id, null)).toBeNull();
      expect(buildLabQuiz(id, null)).toBeNull();
      expect(
        buildLabQuiz(id, {
          nodes: [],
          edges: [],
          calls: [],
          labEdges: [],
          hasNonCalls: false,
        }),
      ).toBeNull();
    }
    expect(
      buildLabContext("direct-callers", {
        nodes: [
          { id: "a", label: "a", x: 0, y: 0, w: 10, h: 10 },
          { id: "b", label: "b", x: 0, y: 0, w: 10, h: 10 },
        ],
        edges: [],
        calls: [],
        labEdges: [],
        hasNonCalls: false,
      }),
    ).toBeNull();
    expect(buildLabContext("unknown-lab", live)).toBeNull();
  });

  it("builds one calm real-symbol quiz per lab with a correct answer", () => {
    expect(live).not.toBeNull();
    if (!live) return;
    const names = new Set(live.nodes.map((item) => item.id));

    const direct = buildLabQuiz("direct-callers", live);
    expect(direct).not.toBeNull();
    expect(direct?.vars.name).toBe("request");
    expect(direct?.choices.length).toBeGreaterThanOrEqual(2);
    expect(direct?.choices.some((choice) => choice.id === direct.answerId)).toBe(true);
    const directCallers = demoCallers(live.calls, "request");
    expect(directCallers).toContain(direct?.answerId);
    for (const choice of direct?.choices ?? []) {
      expect(names.has(choice.id)).toBe(true);
      if (choice.id !== direct?.answerId) expect(directCallers).not.toContain(choice.id);
    }
    expect(new Set(direct?.choices.map((choice) => choice.id)).size).toBe(direct?.choices.length);

    const reach = buildLabQuiz("reachable-within", live);
    expect(reach?.vars.name).toBe("addOverlay");
    expect(reach?.answerId).toBe("request");
    for (const choice of reach?.choices ?? []) expect(names.has(choice.id)).toBe(true);
    expect(new Set(reach?.choices.map((choice) => choice.id)).size).toBe(reach?.choices.length);

    const shortest = buildLabQuiz("shortest-path", live);
    expect(shortest?.answerId).toBe("request");
    expect(shortest?.vars.to).toBeTruthy();
    for (const choice of shortest?.choices ?? []) expect(names.has(choice.id)).toBe(true);
    expect(new Set(shortest?.choices.map((choice) => choice.id)).size).toBe(
      shortest?.choices.length,
    );

    const hubs = buildLabQuiz("top-hubs", live);
    expect(hubs?.answerId).toBe("request");
    expect(hubs?.choices.length).toBeGreaterThanOrEqual(2);
    for (const choice of hubs?.choices ?? []) expect(names.has(choice.id)).toBe(true);
    expect(new Set(hubs?.choices.map((choice) => choice.id)).size).toBe(hubs?.choices.length);

    // Deterministic output (no random shuffling) for stable UI/tests.
    for (const id of ["direct-callers", "reachable-within", "shortest-path", "top-hubs"]) {
      expect(buildLabQuiz(id, live)).toEqual(buildLabQuiz(id, live));
    }
  });
});
