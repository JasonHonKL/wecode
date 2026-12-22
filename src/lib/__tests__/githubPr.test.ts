import { describe, expect, it } from "vitest";
import {
  headOidMatchesLocal,
  normalizeGitHubBaseName,
  resolvePrBaseRef,
  shortHead,
} from "../githubPr";

describe("githubPr helpers", () => {
  it("normalizes remote/local refs into GitHub base branch names", () => {
    expect(normalizeGitHubBaseName("origin/main")).toBe("main");
    expect(normalizeGitHubBaseName("upstream/develop")).toBe("develop");
    expect(normalizeGitHubBaseName("refs/heads/main")).toBe("main");
    expect(normalizeGitHubBaseName("refs/remotes/origin/release/2.0")).toBe("release/2.0");
    expect(normalizeGitHubBaseName("release/2.0")).toBe("release/2.0");
    expect(normalizeGitHubBaseName("  main  ")).toBe("main");
    expect(normalizeGitHubBaseName("")).toBe("");
    expect(normalizeGitHubBaseName(null)).toBe("");
  });

  it("resolves a PR base to the freshest matching local ref", () => {
    const branches = ["main", "origin/main", "origin/release/2.0", "release/2.0"];
    expect(resolvePrBaseRef("main", branches)).toBe("origin/main");
    expect(resolvePrBaseRef("origin/main", branches)).toBe("origin/main");
    expect(resolvePrBaseRef("release/2.0", branches)).toBe("origin/release/2.0");
    expect(resolvePrBaseRef("upstream-only", ["upstream/upstream-only"])).toBe(
      "upstream/upstream-only",
    );
    expect(resolvePrBaseRef("local-only", ["local-only"])).toBe("local-only");
    expect(resolvePrBaseRef("missing", branches)).toBeNull();
    expect(resolvePrBaseRef("", branches)).toBeNull();
    expect(resolvePrBaseRef("main", [])).toBeNull();
  });

  it("compares full and short PR/local head SHAs", () => {
    const full = "6144cc4abcdef1234567890abcdef1234567890ab";
    expect(headOidMatchesLocal(full, "6144cc4")).toBe(true);
    expect(headOidMatchesLocal("6144cc4", full)).toBe(true);
    expect(headOidMatchesLocal(full.toUpperCase(), "6144CC4")).toBe(true);
    expect(headOidMatchesLocal(full, "9999999")).toBe(false);
    expect(headOidMatchesLocal("", "6144cc4")).toBeNull();
    expect(headOidMatchesLocal(full, null)).toBeNull();
    expect(shortHead(full)).toBe("6144cc4");
    expect(shortHead("abc")).toBe("abc");
    expect(shortHead(null)).toBe("");
  });
});
