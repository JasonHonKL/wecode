// Pure data for the Learn view's coding labs. The learner runs and edits the
// starter code entirely inside the app — no project files are touched.
// English strings are i18n keys (see src/i18n/zh.learn.ts); code stays English.

export interface LabEdge {
  source: string;
  target: string;
  kind: string;
}

export interface LabTest {
  name: string;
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
  /** 2–4 short paragraphs separated by \n\n; `backticks` render as inline code. */
  intro: string;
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

export const LEARN_LABS: LearnLab[] = [
  {
    id: "direct-callers",
    title: "Who calls this function?",
    summary: "Find every direct caller from a list of graph edges.",
    minutes: 5,
    difficulty: "Gentle start",
    fnName: "directCallers",
    intro: [
      "When you click a function in WeCode, the callers rail on the left is built from a simple question: which edges point at this symbol?",
      "The code graph stores relationships as edges: `{ source, target, kind }`. An edge with kind `calls` means the source symbol calls the target symbol. Everything else — imports, references, exports — is a different kind of link.",
      "Your job: write `directCallers(edges, id)` to return the ids of every symbol that directly calls `id`, sorted A → Z and with duplicates removed. Only `calls` edges count. A function that calls itself counts as its own caller. If nothing calls `id`, return an empty array.",
    ].join("\n\n"),
    starter: DIRECT_CALLERS_STARTER,
    hints: [
      "Start with an empty Set. Loop over `edges` and keep only the ones where `edge.kind === \"calls\"` and `edge.target === id`.",
      "Add `edge.source` to the Set for each match — a Set removes duplicates automatically, so a symbol with two calls to `id` only appears once.",
      "Finish with `Array.from(callers).sort()`. The default `sort()` orders strings A → Z, and a self-call needs no special case because its `source` is simply `id`.",
    ],
    solution: DIRECT_CALLERS_SOLUTION,
    tests: [
      {
        name: "collects every caller, sorted A → Z",
        args: [
          [
            { source: "render", target: "formatDate", kind: "calls" },
            { source: "exportCsv", target: "formatDate", kind: "calls" },
            { source: "audit", target: "formatDate", kind: "imports" },
          ],
          "formatDate",
        ],
        expected: ["exportCsv", "render"],
      },
      {
        name: "counts a caller once when it calls twice",
        args: [
          [
            { source: "b", target: "save", kind: "calls" },
            { source: "a", target: "save", kind: "calls" },
            { source: "b", target: "save", kind: "calls" },
            { source: "a", target: "other", kind: "calls" },
          ],
          "save",
        ],
        expected: ["a", "b"],
      },
      {
        name: "ignores edges that are not calls",
        args: [
          [
            { source: "types", target: "load", kind: "imports" },
            { source: "schema", target: "load", kind: "references" },
            { source: "editor", target: "load", kind: "calls" },
          ],
          "load",
        ],
        expected: ["editor"],
      },
      {
        name: "counts a self-call as a caller",
        args: [
          [
            { source: "walk", target: "walk", kind: "calls" },
            { source: "main", target: "walk", kind: "calls" },
          ],
          "walk",
        ],
        expected: ["main", "walk"],
      },
      {
        name: "returns an empty array when nothing calls it",
        args: [
          [
            { source: "x", target: "y", kind: "calls" },
            { source: "z", target: "q", kind: "imports" },
          ],
          "lonely",
        ],
        expected: [],
      },
    ],
  },
  {
    id: "reachable-within",
    title: "What can this function reach?",
    summary: "Collect every symbol reachable within a few call hops.",
    minutes: 6,
    difficulty: "Steady steps",
    fnName: "reachableWithin",
    intro: [
      "When WeCode counts how many symbols an entry file reaches, it walks outward along calls — one hop, then the next — and stops at a depth limit.",
      "You are given the same kind of list of edges. Only `calls` edges can be followed, and only in their direction: from `source` to `target`.",
      "Write `reachableWithin(edges, start, maxDepth)` to return every id reachable in 1 to `maxDepth` hops from `start`, sorted A → Z with no duplicates. Never include `start` in the result, even when a cycle leads back to it. If `maxDepth` is 0 or less, or `start` has no outgoing `calls` edges, return an empty array.",
    ].join("\n\n"),
    starter: REACHABLE_WITHIN_STARTER,
    hints: [
      "First build a map from each source id to the targets of its `calls` edges, so you don’t have to rescan the whole list on every hop.",
      "Walk outward one hop at a time. Keep a frontier of nodes at the current depth and a Set of every node reached so far.",
      "Run the walk `maxDepth` times, skip `start` when recording a hit, and finish with `Array.from(seen).sort()`.",
    ],
    solution: REACHABLE_WITHIN_SOLUTION,
    tests: [
      {
        name: "finds everything one hop away",
        args: [
          [
            { source: "ui", target: "validate", kind: "calls" },
            { source: "validate", target: "normalize", kind: "calls" },
            { source: "normalize", target: "store", kind: "calls" },
            { source: "ui", target: "logger", kind: "calls" },
          ],
          "ui",
          1,
        ],
        expected: ["logger", "validate"],
      },
      {
        name: "keeps walking when given more hops",
        args: [
          [
            { source: "ui", target: "validate", kind: "calls" },
            { source: "validate", target: "normalize", kind: "calls" },
            { source: "normalize", target: "store", kind: "calls" },
            { source: "ui", target: "logger", kind: "calls" },
          ],
          "ui",
          3,
        ],
        expected: ["logger", "normalize", "store", "validate"],
      },
      {
        name: "handles cycles without including the start",
        args: [
          [
            { source: "a", target: "b", kind: "calls" },
            { source: "b", target: "c", kind: "calls" },
            { source: "c", target: "a", kind: "calls" },
            { source: "c", target: "d", kind: "calls" },
          ],
          "a",
          5,
        ],
        expected: ["b", "c", "d"],
      },
      {
        name: "returns nothing for a depth of zero",
        args: [
          [
            { source: "ui", target: "validate", kind: "calls" },
            { source: "validate", target: "normalize", kind: "calls" },
          ],
          "ui",
          0,
        ],
        expected: [],
      },
      {
        name: "returns nothing for an unknown start",
        args: [
          [
            { source: "ui", target: "validate", kind: "calls" },
            { source: "validate", target: "normalize", kind: "calls" },
          ],
          "ghost",
          3,
        ],
        expected: [],
      },
      {
        name: "ignores edges that are not calls",
        args: [
          [
            { source: "a", target: "b", kind: "imports" },
            { source: "a", target: "c", kind: "calls" },
            { source: "c", target: "d", kind: "references" },
            { source: "c", target: "e", kind: "calls" },
          ],
          "a",
          3,
        ],
        expected: ["c", "e"],
      },
    ],
  },
  {
    id: "shortest-path",
    title: "Shortest chain between two symbols",
    summary: "Trace the shortest call path from one symbol to another.",
    minutes: 8,
    difficulty: "Stretch",
    fnName: "shortestPath",
    intro: [
      "Flow view answers a practical question: how does execution get from this symbol to that one? It shows the shortest chain of calls between them.",
      "Calls are directed — `source → target` means `source` calls `target`, not the other way round. Only `calls` edges can be used.",
      "Write `shortestPath(edges, from, to)` to return the shortest path as an array of ids from `from` to `to`, including both ends. If there is no route, return `null`. When two shortest paths have the same length, pick the lexicographically smallest sequence — the one that comes first A → Z, so visiting neighbours in sorted order settles ties. If `from` and `to` are the same id, return `[from]`.",
    ].join("\n\n"),
    starter: SHORTEST_PATH_STARTER,
    hints: [
      "Handle the easy case first: when `from === to`, the path is just `[from]`. Otherwise you need a breadth-first search so the first route you find is the shortest.",
      "Group `calls` targets by source and sort each neighbour list A → Z. Keep a queue of paths starting with `[from]` so shorter paths are always explored first.",
      "Keep a Set of visited ids so a cycle cannot loop forever. The first time you reach `to`, return that path; if the queue runs dry, return `null`.",
    ],
    solution: SHORTEST_PATH_SOLUTION,
    tests: [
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
            { source: "b", target: "c", kind: "calls" },
            { source: "c", target: "d", kind: "calls" },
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
            { source: "b", target: "d", kind: "references" },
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
        args: [
          [{ source: "a", target: "b", kind: "calls" }],
          "b",
          "a",
        ],
        expected: null,
      },
      {
        name: "returns the symbol itself when start equals end",
        args: [
          [{ source: "a", target: "b", kind: "calls" }],
          "solo",
          "solo",
        ],
        expected: ["solo"],
      },
    ],
  },
  {
    id: "top-hubs",
    title: "Rank the hubs",
    summary: "Count distinct callers per symbol and return the most depended-on.",
    minutes: 6,
    difficulty: "Steady steps",
    fnName: "topHubs",
    intro: [
      "The Entry points view lists hubs: the symbols with the most dependents. They are ranked from the same `calls` edges you have been using.",
      "Each caller counts once per target, no matter how many times it calls. Edges that are not `calls` do not count, and a symbol calling itself does not make it a hub.",
      "Write `topHubs(edges, limit)` to return the ids of targets that have at least one other caller. Sort them by caller count, highest first; break ties by id A → Z. Return at most `limit` ids, and return an empty array when `limit` is 0 or less.",
    ].join("\n\n"),
    starter: TOP_HUBS_STARTER,
    hints: [
      "Only `calls` edges matter, and a self-call (`source === target`) is skipped. Everything else is ignored.",
      "Keep a Map from target id to a Set of caller ids. The Set makes sure each caller is counted once per target.",
      "Sort by count from high to low, then by id A → Z. Guard `limit <= 0` early, take the first `limit` entries, and map them to ids.",
    ],
    solution: TOP_HUBS_SOLUTION,
    tests: [
      {
        name: "ranks targets by distinct callers",
        args: [
          [
            { source: "a", target: "format", kind: "calls" },
            { source: "a", target: "format", kind: "calls" },
            { source: "b", target: "format", kind: "calls" },
            { source: "c", target: "format", kind: "calls" },
            { source: "a", target: "parse", kind: "calls" },
            { source: "b", target: "parse", kind: "calls" },
            { source: "a", target: "log", kind: "calls" },
          ],
          3,
        ],
        expected: ["format", "parse", "log"],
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
            { source: "a", target: "format", kind: "calls" },
            { source: "b", target: "format", kind: "calls" },
            { source: "c", target: "format", kind: "calls" },
            { source: "a", target: "parse", kind: "calls" },
            { source: "b", target: "parse", kind: "calls" },
            { source: "a", target: "log", kind: "calls" },
          ],
          2,
        ],
        expected: ["format", "parse"],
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
  },
];

export function getLabById(id: string | null | undefined): LearnLab | null {
  if (!id) return null;
  return LEARN_LABS.find((lab) => lab.id === id) ?? null;
}

export function totalLabMinutes(): number {
  return LEARN_LABS.reduce((sum, lab) => sum + lab.minutes, 0);
}
