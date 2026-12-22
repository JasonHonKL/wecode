import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuleResult, SymbolChange } from "../../types/wire";
import {
  REVIEW_NOTE_MAX_CHARS,
  buildPrDescription,
  copyTextToClipboard,
  countReviewNotes,
  findFlagLikeListEntry,
  loadReviewNotes,
  normalizeReviewNote,
  parseCsvList,
  parsePrNumberFromUrl,
  parseReviewerList,
  pruneReviewNotes,
  resultPrNumber,
  reviewNoteEntries,
  reviewNotesEqual,
  reviewNotesStorageKey,
  reviewStorageKey,
  saveReviewNotes,
  saveReviewedPaths,
  loadReviewedPaths,
  slugFromBranch,
  validateNewWorktreeBranch,
  validateOptionalBaseBranch,
  worktreeSyncSummary,
  prReviewOutcomeSummary,
} from "../prReview";

function memoryStorage() {
  const map = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => (map.has(key) ? map.get(key) ?? null : null),
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => map.clear(),
  };
  vi.stubGlobal("window", { localStorage });
  return { map, localStorage };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const symbol = (name: string, change: SymbolChange["change"] = "modified"): SymbolChange => ({
  node: {
    id: `id-${name}`,
    kind: "function",
    name,
    qualifiedName: `mod.${name}`,
    filePath: `src/${name}.ts`,
    startLine: 1,
    endLine: 3,
    isExported: true,
  },
  change,
  additions: 2,
  deletions: 1,
  diff: [],
});

const rule = (title: string, status: RuleResult["status"]): RuleResult => ({
  id: `rule-${title}`,
  title,
  kind: "no_pattern",
  status,
  message: status === "fail" ? "found pattern" : "",
  hits: [],
});

describe("private review notes helpers", () => {
  it("normalizes notes: trims, keeps newlines, caps at the max length and treats blank as empty", () => {
    expect(normalizeReviewNote("  hello\r\nworld  ")).toBe("hello\nworld");
    expect(normalizeReviewNote("   \n  ")).toBe("");
    expect(normalizeReviewNote(null)).toBe("");
    const long = "a".repeat(REVIEW_NOTE_MAX_CHARS + 50);
    const capped = normalizeReviewNote(long);
    expect(capped.length).toBe(REVIEW_NOTE_MAX_CHARS);
    expect(REVIEW_NOTE_MAX_CHARS).toBe(2000);
  });

  it("uses a sibling key of the reviewed-state key scoped by worktree, head and base", () => {
    const keyA = reviewStorageKey("/repo/.worktrees/a", "head1", "main");
    const keyB = reviewStorageKey("/repo/.worktrees/b", "head1", "main");
    const keyC = reviewStorageKey("/repo/.worktrees/a", "head2", "main");
    const keyD = reviewStorageKey("/repo/.worktrees/a", "head1", "dev");
    const notesA = reviewNotesStorageKey(keyA);
    expect(notesA).toBe(`${keyA}.notes`);
    expect(notesA).not.toBe(keyA);
    expect(new Set([keyA, keyB, keyC, keyD]).size).toBe(4);
    expect(
      new Set([notesA, reviewNotesStorageKey(keyB), reviewNotesStorageKey(keyC), reviewNotesStorageKey(keyD)])
        .size,
    ).toBe(4);
  });

  it("round-trips notes, isolates worktrees, and leaves reviewed ticks untouched", () => {
    const { map } = memoryStorage();
    const reviewedA = reviewStorageKey("/repo/.worktrees/a", "h1", "main");
    const reviewedB = reviewStorageKey("/repo/.worktrees/b", "h2", "main");
    const notesA = reviewNotesStorageKey(reviewedA);
    const notesB = reviewNotesStorageKey(reviewedB);

    saveReviewedPaths(reviewedA, ["sym:1", "file:src/a.ts"]);
    saveReviewNotes(notesA, { "sym:1": "  check null case  " });
    saveReviewNotes(notesB, { "file:src/b.ts": "needs a test" });

    expect(loadReviewNotes(notesA)).toEqual({ "sym:1": "check null case" });
    expect(loadReviewNotes(notesB)).toEqual({ "file:src/b.ts": "needs a test" });
    expect(loadReviewedPaths(reviewedA)).toEqual(new Set(["sym:1", "file:src/a.ts"]));
    expect(map.has(reviewedA)).toBe(true);
    expect(map.has(notesA)).toBe(true);
  });

  it("removes empty note maps instead of persisting an empty object", () => {
    const { map } = memoryStorage();
    const key = reviewNotesStorageKey(reviewStorageKey("/a", "h", "main"));
    saveReviewNotes(key, { "sym:1": "note" });
    expect(map.has(key)).toBe(true);
    saveReviewNotes(key, { "sym:1": "   " });
    expect(map.has(key)).toBe(false);
    expect(loadReviewNotes(key)).toEqual({});
  });

  it("tolerates corrupt JSON, wrong shapes, non-string values and unavailable storage", () => {
    const { localStorage, map } = memoryStorage();
    const key = "wecode.review.test.notes";
    map.set(key, "{not json");
    expect(loadReviewNotes(key)).toEqual({});
    map.set(key, JSON.stringify(["array", "not", "object"]));
    expect(loadReviewNotes(key)).toEqual({});
    map.set(key, JSON.stringify({ "sym:1": "ok", "sym:2": 42, "sym:3": null, "": "skip", "sym:4": "  " }));
    expect(loadReviewNotes(key)).toEqual({ "sym:1": "ok" });

    expect(loadReviewNotes("missing-key")).toEqual({});
    vi.stubGlobal("window", {
      localStorage: {
        ...localStorage,
        getItem: () => {
          throw new Error("blocked");
        },
        setItem: () => {
          throw new Error("quota");
        },
      },
    });
    expect(loadReviewNotes(key)).toEqual({});
    expect(() => saveReviewNotes(key, { "sym:1": "x" })).not.toThrow();
  });

  it("prunes notes to existing review items and compares/counts them", () => {
    const notes = {
      "sym:1": "keep",
      "sym:2": "gone",
      "file:src/a.ts": " keep file ",
      "file:empty": "   ",
    };
    const pruned = pruneReviewNotes(notes, ["sym:1", "file:src/a.ts"]);
    expect(pruned).toEqual({ "sym:1": "keep", "file:src/a.ts": "keep file" });
    expect(pruneReviewNotes(null, ["sym:1"])).toEqual({});
    expect(reviewNotesEqual(pruned, { "file:src/a.ts": "keep file", "sym:1": "keep" })).toBe(true);
    expect(reviewNotesEqual(pruned, { "sym:1": "keep" })).toBe(false);
    expect(reviewNotesEqual(null, {})).toBe(true);
    expect(countReviewNotes(notes)).toBe(3);
    expect(countReviewNotes({ "sym:1": "  " })).toBe(0);
    expect(
      reviewNoteEntries(notes, [
        { id: "sym:2", label: "gone()" },
        { id: "sym:1", label: "keep()" },
        { id: "missing", label: "none" },
      ]),
    ).toEqual([
      { label: "gone()", text: "gone" },
      { label: "keep()", text: "keep" },
    ]);
  });
});

describe("buildPrDescription", () => {
  const baseInput = {
    filesCount: 2,
    symbols: [symbol("run", "modified"), symbol("newFn", "added")],
    counts: { added: 1, modified: 1, deleted: 0 },
    reviewedCount: 1,
    reviewedTotal: 3,
    results: [rule("No debug leftovers", "pass"), rule("Secret scan", "fail")],
  };

  it("builds concise Summary / What changed / Validation sections", () => {
    const text = buildPrDescription({ ...baseInput, base: "main" });
    expect(text).toContain("## Summary");
    expect(text).toContain("- Compared to main");
    expect(text).toContain("2 files changed · 2 symbols changed");
    expect(text).toContain("1 of 3 reviewed");
    expect(text).toContain("## What changed");
    expect(text).toContain("mod.run (modified), mod.newFn (added)");
    expect(text).toContain("## Validation");
    expect(text).toContain("- [x] No debug leftovers — pass");
    expect(text).toContain("- [ ] Secret scan — fail: found pattern");
    expect(text).not.toContain("## Review notes");
    expect(text.indexOf("## Review notes")).toBe(-1);
  });

  it("includes the AI purpose paragraph, review notes and falls back when no symbols", () => {
    const text = buildPrDescription({
      ...baseInput,
      base: "origin/main",
      symbols: [],
      notes: [
        { label: "mod.run", text: "checks the retry limit\nsecond line" },
        { label: "", text: "plain note" },
        { label: "empty", text: "   " },
      ],
      purposeText: "  Adds a safer retry loop.  ",
    });
    expect(text).toContain("## Summary\nAdds a safer retry loop.\n");
    expect(text).toContain("- No indexed symbols changed.");
    expect(text).toContain("## Review notes");
    expect(text).toContain("- **mod.run**: checks the retry limit / second line");
    expect(text).toContain("- plain note");
    expect(text).not.toContain("empty");
  });

  it("notes when no rules were run", () => {
    const text = buildPrDescription({ ...baseInput, results: [] });
    expect(text).toContain("- No rules were run.");
  });
});

describe("new worktree helpers", () => {
  it("derives safe slugs from branch names", () => {
    expect(slugFromBranch("feat/Add Login_v2")).toBe("feat-add-login-v2");
    expect(slugFromBranch("  bugfix//crash  ")).toBe("bugfix-crash");
    expect(slugFromBranch("中文分支")).toBe("worktree");
    expect(slugFromBranch("")).toBe("");
    expect(slugFromBranch("a".repeat(60)).length).toBe(40);
  });

  it("validates branch and optional base inputs", () => {
    expect(validateNewWorktreeBranch("feat/x")).toBeNull();
    expect(validateNewWorktreeBranch("   ")).toMatch(/branch/i);
    expect(validateNewWorktreeBranch("-bad")).toMatch(/“-”/);
    expect(validateNewWorktreeBranch("has space")).toMatch(/space/i);
    expect(validateNewWorktreeBranch("feat/中文")).toMatch(/letters/i);
    expect(validateNewWorktreeBranch("feat/a..b")).toMatch(/valid/i);
    expect(validateNewWorktreeBranch("/feat")).toMatch(/valid/i);
    expect(validateNewWorktreeBranch("feat/x")).toBeNull();
    expect(validateOptionalBaseBranch("")).toBeNull();
    expect(validateOptionalBaseBranch("main")).toBeNull();
    expect(validateOptionalBaseBranch("--help")).toMatch(/“-”/);
  });
});

describe("Create PR option helpers", () => {
  it("parses comma-separated labels: trims, dedupes case-insensitively, caps", () => {
    expect(parseCsvList(" ui, docs ,UI, , bug\nfix ")).toEqual(["ui", "docs", "bug", "fix"]);
    expect(parseCsvList("a, b, c", 2)).toEqual(["a", "b"]);
    expect(parseCsvList("a,b", 0)).toEqual([]);
    expect(parseCsvList("", 5)).toEqual([]);
    expect(parseCsvList(null)).toEqual([]);
  });

  it("parses reviewer usernames, stripping leading @ and deduping after stripping", () => {
    expect(parseReviewerList("alice, @Bob, @bob, , ALICE, @--bad")).toEqual([
      "alice",
      "Bob",
      "--bad",
    ]);
    expect(parseReviewerList("@a,@b,@c", 2)).toEqual(["a", "b"]);
    expect(findFlagLikeListEntry("ok, --help")).toBe("--help");
    expect(findFlagLikeListEntry("ok, @-x")).toBe("@-x");
    expect(findFlagLikeListEntry("ok, fine")).toBeNull();
  });

  it("parses PR numbers from URLs and sync results", () => {
    expect(parsePrNumberFromUrl("https://github.com/o/r/pull/42")).toBe(42);
    expect(parsePrNumberFromUrl("https://github.com/o/r/pull/42/")).toBe(42);
    expect(parsePrNumberFromUrl("https://github.com/o/r/pull/42#discussion")).toBe(42);
    expect(parsePrNumberFromUrl("https://github.com/o/r/issues/42")).toBeNull();
    expect(parsePrNumberFromUrl("")).toBeNull();
    expect(resultPrNumber({ prNumber: 7, prUrl: "https://github.com/o/r/pull/99" })).toBe(7);
    expect(resultPrNumber({ prNumber: null, prUrl: "https://github.com/o/r/pull/99" })).toBe(99);
    expect(resultPrNumber({ prNumber: 0, prUrl: null })).toBeNull();
    expect(resultPrNumber(null)).toBeNull();
  });
});

describe("copyTextToClipboard", () => {
  it("uses navigator.clipboard.writeText when available", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await expect(copyTextToClipboard("https://example.test/pr/1")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("https://example.test/pr/1");
    await expect(copyTextToClipboard("")).resolves.toBe(false);
  });

  it("falls back to execCommand and reports failure without throwing", async () => {
    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    const area = {
      value: "",
      style: {} as Record<string, string>,
      setAttribute: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
    };
    const execCommand = vi.fn().mockReturnValue(true);
    vi.stubGlobal("document", {
      body: { appendChild: vi.fn(), removeChild: vi.fn() },
      createElement: vi.fn(() => area),
      execCommand,
    });
    await expect(copyTextToClipboard("abc")).resolves.toBe(true);
    expect(area.value).toBe("abc");
    expect(execCommand).toHaveBeenCalledWith("copy");

    execCommand.mockReturnValue(false);
    await expect(copyTextToClipboard("abc")).resolves.toBe(false);

    vi.stubGlobal("document", undefined);
    vi.stubGlobal("navigator", undefined);
    await expect(copyTextToClipboard("abc")).resolves.toBe(false);
  });
});

describe("localized Create PR / review outcome summaries", () => {
  it("summarizes sync results without raw engine English", () => {
    const withPr = worktreeSyncSummary({
      committed: true,
      pushed: true,
      branch: "feat/cart",
      prUrl: "https://github.com/demo/shop-web/pull/43",
      prNumber: 43,
    });
    expect(withPr).toContain("#43");
    expect(withPr.toLowerCase()).toContain("committed");
    expect(withPr.toLowerCase()).toContain("pushed");

    const pushedOnly = worktreeSyncSummary({
      committed: false,
      pushed: true,
      branch: "feat/cart",
      prUrl: null,
      prNumber: null,
    });
    expect(pushedOnly).toContain("feat/cart");
    expect(pushedOnly.toLowerCase()).toContain("pushed");

    const committedOnly = worktreeSyncSummary({
      committed: true,
      pushed: false,
      branch: "feat/cart",
      prUrl: null,
      prNumber: null,
    });
    expect(committedOnly).toContain("feat/cart");
    expect(committedOnly.toLowerCase()).not.toContain("pushed");

    expect(
      worktreeSyncSummary({
        committed: false,
        pushed: false,
        branch: "feat/cart",
        prUrl: null,
        prNumber: null,
      }).toLowerCase(),
    ).toContain("nothing");
  });

  it("maps review outcomes to human summaries", () => {
    expect(prReviewOutcomeSummary("approve").toLowerCase()).toContain("approved");
    expect(prReviewOutcomeSummary("request_changes").toLowerCase()).toContain("requested");
    expect(prReviewOutcomeSummary("comment").toLowerCase()).toContain("comment");
    expect(prReviewOutcomeSummary("unknown").toLowerCase()).toContain("review");
  });
});
