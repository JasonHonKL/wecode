// Pure data for the Learn view's coding labs. The learner runs and edits the
// starter code entirely inside the app — no project files are touched.
// English strings are i18n keys (see src/i18n/zh.learn.ts); code stays English.

import {
  demoCallers,
  demoHubRanking,
  demoReachableLayers,
  demoShortestPathInfo,
  type DemoFlowEdge,
  type LiveLabGraph,
} from "./learnDemos";

export interface LabEdge {
  source: string;
  target: string;
  kind: string;
}

export interface LabTest {
  name: string;
  /** Optional interpolation vars for i18n templates in `name` (e.g. real symbol names). */
  vars?: Record<string, string | number>;
  args: unknown[];
  expected: unknown;
}

export interface LearnLab {
  id: string;
  title: string;
  /** One-line summary shown in the exercises list. */
  summary: string;
  minutes: number;
  /** English difficulty label (translated at render). */
  difficulty: string;
  /** Name of the standalone function the learner edits. */
  fnName: string;
  /** 1–2 short sentences (≤ ~35 words); `backticks` render as inline code. */
  intro: string;
  /** Full contract notes behind the collapsed "Details" disclosure. */
  details: string;
  starter: string;
  hints: [string, string, string];
  solution: string;
  tests: LabTest[];
}

const DIRECT_CALLERS_STARTER = `// WeCode stores the code graph as edges: { source, target, kind }.
// A "calls" edge means source calls target.
//
// Return the ids of every symbol that directly calls \`id\`:
//   - only edges with kind === "calls" and target === id count
//   - each caller appears once, sorted A → Z
//   - a function that calls itself counts as a caller
function directCallers(edges, id) {
  // TODO: collect edge.source for every "calls" edge that targets id.
  // TODO: remove duplicates and sort the result A → Z.
  return [];
}
`;

const DIRECT_CALLERS_SOLUTION = `function directCallers(edges, id) {
  const callers = new Set();
  for (const edge of edges) {
    if (edge.kind === "calls" && edge.target === id) {
      callers.add(edge.source);
    }
  }
  return Array.from(callers).sort();
}
`;

const REACHABLE_WITHIN_STARTER = `// Follow "calls" edges outward from \`start\`.
// One hop means: start → something it calls directly.
//
// Return sorted unique ids reachable in 1..maxDepth hops:
//   - only edges with kind === "calls" can be followed
//   - never include \`start\`, even if a cycle leads back to it
//   - maxDepth <= 0 returns []
function reachableWithin(edges, start, maxDepth) {
  // TODO: build a lookup from each source to its call targets.
  // TODO: walk outward hop by hop, up to maxDepth hops.
  // TODO: return the reached ids sorted A → Z, without \`start\`.
  return [];
}
`;

const REACHABLE_WITHIN_SOLUTION = `function reachableWithin(edges, start, maxDepth) {
  if (maxDepth <= 0) return [];
  const next = new Map();
  for (const edge of edges) {
    if (edge.kind !== "calls") continue;
    if (!next.has(edge.source)) next.set(edge.source, []);
    next.get(edge.source).push(edge.target);
  }
  const seen = new Set();
  let frontier = [start];
  for (let depth = 0; depth < maxDepth; depth++) {
    const upcoming = [];
    for (const node of frontier) {
      for (const target of next.get(node) ?? []) {
        if (target === start || seen.has(target)) continue;
        seen.add(target);
        upcoming.push(target);
      }
    }
    if (upcoming.length === 0) break;
    frontier = upcoming;
  }
  return Array.from(seen).sort();
}
`;

const SHORTEST_PATH_STARTER = `// Calls travel in one direction: source → target (kind === "calls").
//
// Return the shortest path from \`from\` to \`to\` as an array of ids,
// including both ends, or null when there is no route.
//   - when several shortest paths exist, pick the A → Z smallest one
//   - when from === to, the path is just [from]
function shortestPath(edges, from, to) {
  // TODO: return [from] when from === to.
  // TODO: explore "calls" edges breadth-first, neighbours A → Z.
  // TODO: return the first path that reaches \`to\`, or null.
  return null;
}
`;

const SHORTEST_PATH_SOLUTION = `function shortestPath(edges, from, to) {
  if (from === to) return [from];
  const next = new Map();
  for (const edge of edges) {
    if (edge.kind !== "calls") continue;
    if (!next.has(edge.source)) next.set(edge.source, []);
    next.get(edge.source).push(edge.target);
  }
  for (const targets of next.values()) targets.sort();
  const queue = [[from]];
  const seen = new Set([from]);
  while (queue.length > 0) {
    const path = queue.shift();
    const last = path[path.length - 1];
    for (const target of next.get(last) ?? []) {
      if (seen.has(target)) continue;
      const found = [...path, target];
      if (target === to) return found;
      seen.add(target);
      queue.push(found);
    }
  }
  return null;
}
`;

const TOP_HUBS_STARTER = `// Hubs are the symbols everyone else calls.
//
// Count distinct incoming callers per target over "calls" edges:
//   - ignore edges of other kinds and self-calls (source === target)
//   - keep targets with at least one caller
//   - sort by caller count (high → low), then by id A → Z
//   - return at most \`limit\` ids; limit <= 0 returns []
function topHubs(edges, limit) {
  // TODO: map each target to the Set of callers that call it.
  // TODO: rank targets by caller count, then by id A → Z.
  // TODO: return the first \`limit\` target ids.
  return [];
}
`;

const TOP_HUBS_SOLUTION = `function topHubs(edges, limit) {
  if (limit <= 0) return [];
  const callersByTarget = new Map();
  for (const edge of edges) {
    if (edge.kind !== "calls" || edge.source === edge.target) continue;
    if (!callersByTarget.has(edge.target)) callersByTarget.set(edge.target, new Set());
    callersByTarget.get(edge.target).add(edge.source);
  }
  return Array.from(callersByTarget.entries())
    .map(([id, callers]) => ({ id, count: callers.size }))
    .sort((a, b) => b.count - a.count || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, limit)
    .map((row) => row.id);
}
`;

interface LabSeed extends Omit<LearnLab, "tests"> {}

const LAB_SEEDS: LabSeed[] = [
  {
    id: "direct-callers",
    title: "Who calls this function?",
    summary: "Find every direct caller from a list of graph edges.",
    minutes: 5,
    difficulty: "Gentle start",
    fnName: "directCallers",
    intro:
      "Click a real symbol from this project to see who calls it. Then write `directCallers(edges, id)` to return those caller ids, sorted A → Z with no duplicates.",
    details:
      "Only edges with kind `calls` and target `id` count — imports, references and exports are ignored. A function that calls itself counts as a caller. If nothing calls `id`, return an empty array.",
    starter: DIRECT_CALLERS_STARTER,
    hints: [
      "Start with an empty Set. Loop over `edges` and keep only the ones where `edge.kind === \"calls\"` and `edge.target === id`.",
      "Add `edge.source` to the Set for each match — a Set removes duplicates automatically, so a symbol with two calls to `id` only appears once.",
      "Finish with `Array.from(callers).sort()`. The default `sort()` orders strings A → Z, and a self-call needs no special case because its `source` is simply `id`.",
    ],
    solution: DIRECT_CALLERS_SOLUTION,
  },
  {
    id: "reachable-within",
    title: "What can this function reach?",
    summary: "Collect every symbol reachable within a few call hops.",
    minutes: 4,
    difficulty: "Steady steps",
    fnName: "reachableWithin",
    intro:
      "Reachability is just walking `calls` edges outward. Using this project's symbols, write `reachableWithin(edges, start, maxDepth)` to return every id within `maxDepth` hops, sorted A → Z.",
    details:
      "Count 1 to `maxDepth` hops and only follow edge direction (`source` → `target`). Never include `start`, even when a cycle leads back to it. Return an empty array when `maxDepth` is 0 or less, or when `start` has no outgoing `calls` edges.",
    starter: REACHABLE_WITHIN_STARTER,
    hints: [
      "First build a map from each source id to the targets of its `calls` edges, so you don’t have to rescan the whole list on every hop.",
      "Walk outward one hop at a time. Keep a frontier of nodes at the current depth and a Set of every node reached so far.",
      "Run the walk `maxDepth` times, skip `start` when recording a hit, and finish with `Array.from(seen).sort()`.",
    ],
    solution: REACHABLE_WITHIN_SOLUTION,
  },
  {
    id: "shortest-path",
    title: "Shortest chain between two symbols",
    summary: "Trace the shortest call path from one symbol to another.",
    minutes: 5,
    difficulty: "Stretch",
    fnName: "shortestPath",
    intro:
      "Flow view shows the shortest chain of calls between two symbols. Write `shortestPath(edges, from, to)` to return that path as an array of ids, or `null`.",
    details:
      "Follow directed `calls` edges only and include both ends in the returned array. If two shortest paths tie, pick the lexicographically smallest one (visit neighbours A → Z during BFS). If `from` and `to` are the same id, return `[from]`.",
    starter: SHORTEST_PATH_STARTER,
    hints: [
      "Handle the easy case first: when `from === to`, the path is just `[from]`. Otherwise you need a breadth-first search so the first route you find is the shortest.",
      "Group `calls` targets by source and sort each neighbour list A → Z. Keep a queue of paths starting with `[from]` so shorter paths are always explored first.",
      "Keep a Set of visited ids so a cycle cannot loop forever. The first time you reach `to`, return that path; if the queue runs dry, return `null`.",
    ],
    solution: SHORTEST_PATH_SOLUTION,
  },
  {
    id: "top-hubs",
    title: "Rank the hubs",
    summary: "Count distinct callers per symbol and return the most depended-on.",
    minutes: 6,
    difficulty: "Steady steps",
    fnName: "topHubs",
    intro:
      "Hubs are the symbols with the most callers. Write `topHubs(edges, limit)` to rank this project's targets by distinct callers, highest first.",
    details:
      "Only `calls` edges count, self-calls (`source === target`) are skipped, and the same caller is counted once per target. Break ties by id A → Z, return at most `limit` ids, and return an empty array when `limit` is 0 or less or there are no edges.",
    starter: TOP_HUBS_STARTER,
    hints: [
      "Only `calls` edges matter, and a self-call (`source === target`) is skipped. Everything else is ignored.",
      "Keep a Map from target id to a Set of caller ids. The Set makes sure each caller is counted once per target.",
      "Sort by count from high to low, then by id A → Z. Guard `limit <= 0` early, take the first `limit` entries, and map them to ids.",
    ],
    solution: TOP_HUBS_SOLUTION,
  },
];

// ---------------------------------------------------------------------------
// Live tests from the real project graph slice
// ---------------------------------------------------------------------------

function edgesWith(base: LabEdge[], ...extra: LabEdge[]): LabEdge[] {
  return [...base, ...extra];
}

function callsOf(edges: LabEdge[]): DemoFlowEdge[] {
  return edges
    .filter((edge) => edge.kind === "calls")
    .map((edge) => ({ source: edge.source, target: edge.target, kind: edge.kind }));
}

function liveEdges(live: LiveLabGraph): LabEdge[] {
  return live.labEdges.map((edge) => ({ source: edge.source, target: edge.target, kind: edge.kind }));
}

function directCallersLiveTests(live: LiveLabGraph): LabTest[] {
  const edges = liveEdges(live);
  const calls = live.calls;
  const nodes = live.nodes.map((node) => node.id);
  const counts = new Map<string, number>();
  for (const edge of calls) counts.set(edge.target, (counts.get(edge.target) ?? 0) + 1);
  const rankedTargets = Array.from(counts.keys()).sort(
    (a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0) || a.localeCompare(b),
  );
  const target = rankedTargets[0] ?? nodes[0];
  const expected = demoCallers(calls, target);
  const other = nodes.find((id) => id !== target) ?? target;
  const caller = expected[0] ?? other;
  return [
    {
      name: "Callers of {name} in this project",
      vars: { name: target },
      args: [edges, target],
      expected,
    },
    {
      name: "Counts a caller once when it calls {name} twice",
      vars: { name: target },
      args: [edgesWith(edges, { source: caller, target, kind: "calls" }), target],
      expected,
    },
    {
      name: "Ignores non-calls edges into {name}",
      vars: { name: target },
      args: [
        edgesWith(
          edges,
          { source: other, target, kind: "imports" },
          { source: caller, target, kind: "references" },
        ),
        target,
      ],
      expected,
    },
    {
      name: "Counts a self-call on {name}",
      vars: { name: target },
      args: [edgesWith(edges, { source: target, target, kind: "calls" }), target],
      expected: Array.from(new Set([...expected, target])).sort(),
    },
    {
      name: "Returns an empty array when nothing calls {name}",
      vars: { name: target },
      args: [[{ source: other, target, kind: "imports" }], target],
      expected: [],
    },
  ];
}

function reachableLiveTests(live: LiveLabGraph): LabTest[] {
  const edges = liveEdges(live);
  const calls = live.calls;
  const nodes = live.nodes.map((node) => node.id);
  let start = calls[0]?.source ?? nodes[0];
  let best = -1;
  for (const id of nodes) {
    const count = Object.keys(demoReachableLayers(calls, id, 3)).length;
    if (count > best) {
      best = count;
      start = id;
    }
  }
  const oneHop = Object.keys(demoReachableLayers(calls, start, 1)).sort();
  const depth = 2;
  const twoHops = Object.keys(demoReachableLayers(calls, start, depth)).sort();
  const other = nodes.find((id) => id !== start) ?? start;
  const backSource = oneHop[0] ?? other;
  const cycleEdges = edgesWith(edges, { source: backSource, target: start, kind: "calls" });
  const cycleExpected = Object.keys(demoReachableLayers(callsOf(cycleEdges), start, 4)).sort();
  const nonCallEdges = edgesWith(edges, { source: start, target: other, kind: "imports" });
  const ignoreExpected = Object.keys(demoReachableLayers(calls, start, 3)).sort();
  return [
    {
      name: "Finds everything one hop from {name}",
      vars: { name: start },
      args: [edges, start, 1],
      expected: oneHop,
    },
    {
      name: "Keeps walking from {name} for {depth} hops",
      vars: { name: start, depth },
      args: [edges, start, depth],
      expected: twoHops,
    },
    {
      name: "Cycles never include {name}",
      vars: { name: start },
      args: [cycleEdges, start, 4],
      expected: cycleExpected,
    },
    {
      name: "Returns nothing at depth 0",
      args: [edges, start, 0],
      expected: [],
    },
    {
      name: "Returns nothing for an unknown start",
      args: [edges, "missingSymbol", 3],
      expected: [],
    },
    {
      name: "Ignores non-calls edges out of {name}",
      vars: { name: start },
      args: [nonCallEdges, start, 3],
      expected: ignoreExpected,
    },
  ];
}

function shortestPathLiveTests(live: LiveLabGraph): LabTest[] {
  const edges = liveEdges(live);
  const calls = live.calls;
  const nodes = live.nodes.map((node) => node.id);
  let best: { from: string; to: string; path: string[] } | null = null;
  for (const from of nodes) {
    for (const to of nodes) {
      if (from === to) continue;
      const info = demoShortestPathInfo(calls, from, to);
      if (info.path && (!best || info.path.length > best.path.length)) {
        best = { from, to, path: info.path };
      }
    }
  }
  const direct = calls.find((edge) => edge.source !== edge.target) ?? calls[0];
  const pair = best ?? { from: direct.source, to: direct.target, path: [direct.source, direct.target] };
  const directExpected =
    demoShortestPathInfo(calls, direct.source, direct.target).path ?? [direct.source, direct.target];
  const withNonCall = edgesWith(edges, { source: pair.from, target: pair.to, kind: "imports" });
  const withCycle = edgesWith(edges, { source: pair.to, target: pair.from, kind: "calls" });
  const cycleExpected = demoShortestPathInfo(callsOf(withCycle), pair.from, pair.to).path;
  let blocked: { from: string; to: string; edges: LabEdge[] } | null = null;
  for (const edge of calls) {
    if (edge.source === edge.target) continue;
    if (!demoShortestPathInfo(calls, edge.target, edge.source).path) {
      blocked = { from: edge.target, to: edge.source, edges };
      break;
    }
  }
  if (!blocked) {
    blocked = {
      from: direct.target,
      to: direct.source,
      edges: [{ source: direct.source, target: direct.target, kind: "calls" }],
    };
  }
  return [
    {
      name: "Shortest path from {from} to {to}",
      vars: { from: pair.from, to: pair.to },
      args: [edges, pair.from, pair.to],
      expected: pair.path,
    },
    {
      name: "Direct call {from} → {to} wins over a longer route",
      vars: { from: direct.source, to: direct.target },
      args: [edges, direct.source, direct.target],
      expected: directExpected,
    },
    {
      name: "Ignores non-call edges between {from} and {to}",
      vars: { from: pair.from, to: pair.to },
      args: [withNonCall, pair.from, pair.to],
      expected: pair.path,
    },
    {
      name: "Escapes cycles from {from} to {to}",
      vars: { from: pair.from, to: pair.to },
      args: [withCycle, pair.from, pair.to],
      expected: cycleExpected,
    },
    {
      name: "Returns null when direction blocks {from} → {to}",
      vars: { from: blocked.from, to: blocked.to },
      args: [blocked.edges, blocked.from, blocked.to],
      expected: null,
    },
    {
      name: "Returns the symbol itself when start equals end",
      args: [edges, pair.from, pair.from],
      expected: [pair.from],
    },
  ];
}

function topHubsLiveTests(live: LiveLabGraph): LabTest[] {
  const edges = liveEdges(live);
  const calls = live.calls;
  const nodes = live.nodes.map((node) => node.id);
  const ranking = demoHubRanking(calls, 3).map((row) => row.id);
  const top = ranking[0] ?? calls[0].target;
  const other = nodes.find((id) => id !== top) ?? top;
  const firstEdge = calls.find((edge) => edge.source !== edge.target) ?? calls[0];
  const limit = ranking.length >= 2 ? 2 : 1;
  const limitedExpected = demoHubRanking(calls, limit).map((row) => row.id);
  const duplicateEdges = edgesWith(edges, { ...firstEdge });
  const nonCallEdges = edgesWith(
    edges,
    { source: other, target: top, kind: "imports" },
    { source: firstEdge.source, target: top, kind: "references" },
  );
  const selfCallEdges = edgesWith(edges, { source: top, target: top, kind: "calls" });
  return [
    {
      name: "Ranks this project's hubs by distinct callers",
      args: [edges, 3],
      expected: ranking,
    },
    {
      name: "Counts each caller once when ranking",
      args: [duplicateEdges, 3],
      expected: ranking,
    },
    {
      name: "Returns at most {limit} hubs",
      vars: { limit },
      args: [edges, limit],
      expected: limitedExpected,
    },
    {
      name: "Ignores non-calls edges when ranking",
      args: [nonCallEdges, 3],
      expected: ranking,
    },
    {
      name: "Ignores self-calls when ranking",
      args: [selfCallEdges, 3],
      expected: ranking,
    },
    {
      name: "Returns an empty array for limit 0",
      args: [edges, 0],
      expected: [],
    },
  ];
}

function buildLiveTests(id: string, live: LiveLabGraph): LabTest[] {
  switch (id) {
    case "direct-callers":
      return directCallersLiveTests(live);
    case "reachable-within":
      return reachableLiveTests(live);
    case "shortest-path":
      return shortestPathLiveTests(live);
    case "top-hubs":
      return topHubsLiveTests(live);
    default:
      return [];
  }
}

// ---------------------------------------------------------------------------
// Basic algorithm tests used only when the project has no call-graph slice yet
// ---------------------------------------------------------------------------

const FALLBACK_TESTS: Record<string, LabTest[]> = {
  "direct-callers": [
    {
      name: "collects every caller, sorted A → Z",
      args: [
        [
          { source: "b", target: "f", kind: "calls" },
          { source: "a", target: "f", kind: "calls" },
        ],
        "f",
      ],
      expected: ["a", "b"],
    },
    {
      name: "ignores edges that are not calls",
      args: [
        [
          { source: "x", target: "f", kind: "imports" },
          { source: "y", target: "f", kind: "references" },
          { source: "z", target: "f", kind: "calls" },
        ],
        "f",
      ],
      expected: ["z"],
    },
    {
      name: "counts a self-call as a caller",
      args: [
        [
          { source: "w", target: "w", kind: "calls" },
          { source: "m", target: "w", kind: "calls" },
        ],
        "w",
      ],
      expected: ["m", "w"],
    },
    {
      name: "returns an empty array when nothing calls it",
      args: [[{ source: "a", target: "b", kind: "calls" }], "nobody"],
      expected: [],
    },
    {
      name: "counts a caller once when it calls twice",
      args: [
        [
          { source: "b", target: "f", kind: "calls" },
          { source: "b", target: "f", kind: "calls" },
          { source: "a", target: "f", kind: "calls" },
        ],
        "f",
      ],
      expected: ["a", "b"],
    },
  ],
  "reachable-within": [
    {
      name: "finds everything one hop away",
      args: [
        [
          { source: "a", target: "b", kind: "calls" },
          { source: "a", target: "c", kind: "calls" },
          { source: "b", target: "d", kind: "calls" },
        ],
        "a",
        1,
      ],
      expected: ["b", "c"],
    },
    {
      name: "keeps walking when given more hops",
      args: [
        [
          { source: "a", target: "b", kind: "calls" },
          { source: "a", target: "c", kind: "calls" },
          { source: "b", target: "d", kind: "calls" },
        ],
        "a",
        3,
      ],
      expected: ["b", "c", "d"],
    },
    {
      name: "handles cycles without including the start",
      args: [
        [
          { source: "a", target: "b", kind: "calls" },
          { source: "b", target: "a", kind: "calls" },
          { source: "b", target: "c", kind: "calls" },
        ],
        "a",
        4,
      ],
      expected: ["b", "c"],
    },
    {
      name: "returns nothing for a depth of zero",
      args: [[{ source: "a", target: "b", kind: "calls" }], "a", 0],
      expected: [],
    },
    {
      name: "returns nothing for an unknown start",
      args: [[{ source: "a", target: "b", kind: "calls" }], "ghost", 2],
      expected: [],
    },
    {
      name: "ignores edges that are not calls",
      args: [
        [
          { source: "a", target: "b", kind: "calls" },
          { source: "a", target: "c", kind: "imports" },
          { source: "b", target: "d", kind: "calls" },
        ],
        "a",
        2,
      ],
      expected: ["b", "d"],
    },
  ],
  "shortest-path": [
    {
      name: "follows a simple chain",
      args: [
        [
          { source: "a", target: "b", kind: "calls" },
          { source: "b", target: "c", kind: "calls" },
          { source: "c", target: "d", kind: "calls" },
        ],
        "a",
        "d",
      ],
      expected: ["a", "b", "c", "d"],
    },
    {
      name: "prefers a direct call over a longer detour",
      args: [
        [
          { source: "a", target: "b", kind: "calls" },
          { source: "b", target: "d", kind: "calls" },
          { source: "a", target: "d", kind: "calls" },
        ],
        "a",
        "d",
      ],
      expected: ["a", "d"],
    },
    {
      name: "breaks length ties alphabetically and ignores non-calls",
      args: [
        [
          { source: "a", target: "c", kind: "calls" },
          { source: "a", target: "b", kind: "calls" },
          { source: "a", target: "d", kind: "imports" },
          { source: "b", target: "m", kind: "calls" },
          { source: "c", target: "n", kind: "calls" },
          { source: "m", target: "d", kind: "calls" },
          { source: "n", target: "d", kind: "calls" },
        ],
        "a",
        "d",
      ],
      expected: ["a", "b", "m", "d"],
    },
    {
      name: "escapes cycles without looping forever",
      args: [
        [
          { source: "a", target: "b", kind: "calls" },
          { source: "b", target: "c", kind: "calls" },
          { source: "c", target: "a", kind: "calls" },
          { source: "c", target: "d", kind: "calls" },
        ],
        "b",
        "d",
      ],
      expected: ["b", "c", "d"],
    },
    {
      name: "returns null when direction blocks the route",
      args: [[{ source: "a", target: "b", kind: "calls" }], "b", "a"],
      expected: null,
    },
    {
      name: "returns the symbol itself when start equals end",
      args: [[{ source: "a", target: "b", kind: "calls" }], "solo", "solo"],
      expected: ["solo"],
    },
  ],
  "top-hubs": [
    {
      name: "ranks targets by distinct callers",
      args: [
        [
          { source: "a", target: "f", kind: "calls" },
          { source: "a", target: "f", kind: "calls" },
          { source: "b", target: "f", kind: "calls" },
          { source: "c", target: "f", kind: "calls" },
          { source: "a", target: "p", kind: "calls" },
          { source: "b", target: "p", kind: "calls" },
          { source: "a", target: "l", kind: "calls" },
        ],
        3,
      ],
      expected: ["f", "p", "l"],
    },
    {
      name: "breaks ties by id, A → Z",
      args: [
        [
          { source: "c1", target: "zeta", kind: "calls" },
          { source: "c2", target: "alpha", kind: "calls" },
        ],
        5,
      ],
      expected: ["alpha", "zeta"],
    },
    {
      name: "returns at most limit ids",
      args: [
        [
          { source: "a", target: "f", kind: "calls" },
          { source: "b", target: "f", kind: "calls" },
          { source: "c", target: "f", kind: "calls" },
          { source: "a", target: "p", kind: "calls" },
          { source: "b", target: "p", kind: "calls" },
          { source: "a", target: "l", kind: "calls" },
        ],
        2,
      ],
      expected: ["f", "p"],
    },
    {
      name: "ignores edges that are not calls",
      args: [
        [
          { source: "x", target: "types", kind: "imports" },
          { source: "y", target: "types", kind: "references" },
          { source: "z", target: "types", kind: "exports" },
          { source: "entry", target: "load", kind: "calls" },
        ],
        3,
      ],
      expected: ["load"],
    },
    {
      name: "ignores self-calls",
      args: [
        [
          { source: "walk", target: "walk", kind: "calls" },
          { source: "main", target: "walk", kind: "calls" },
          { source: "loop", target: "loop", kind: "calls" },
        ],
        3,
      ],
      expected: ["walk"],
    },
    {
      name: "returns an empty array when there are no edges",
      args: [[], 5],
      expected: [],
    },
  ],
};

/** Build the four labs with tests grounded in the live project graph slice. */
export function buildLearnLabs(live: LiveLabGraph | null): LearnLab[] {
  const usable = Boolean(live && live.nodes.length >= 2 && live.calls.length > 0);
  return LAB_SEEDS.map((seed) => ({
    ...seed,
    tests: usable && live ? buildLiveTests(seed.id, live) : FALLBACK_TESTS[seed.id] ?? [],
  }));
}

/** Base lab metadata + basic tests (used for titles/minutes before the live slice loads). */
export const LEARN_LABS: LearnLab[] = buildLearnLabs(null);

export function getLabById(id: string | null | undefined, labs: LearnLab[] = LEARN_LABS): LearnLab | null {
  if (!id) return null;
  return labs.find((lab) => lab.id === id) ?? null;
}

export function totalLabMinutes(): number {
  return LEARN_LABS.reduce((sum, lab) => sum + lab.minutes, 0);
}
