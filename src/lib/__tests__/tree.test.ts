import { describe, expect, it } from "vitest";
import type { FileTreeNode } from "../../types/wire";
import {
  ancestorDirPaths,
  collectAllDirPaths,
  compactTreeNodes,
  filterTreeNodes,
  findFolderNode,
  normalizeFolderPath,
  normalizeTree,
  summarizeFolder,
} from "../tree";

function dir(path: string, children: FileTreeNode[] = [], nodeCount = 0): FileTreeNode {
  return { path, name: path.split("/").pop() || ".", isDir: true, children, nodeCount };
}

function file(path: string, nodeCount = 0): FileTreeNode {
  return { path, name: path.split("/").pop() || path, isDir: false, children: [], nodeCount };
}

function sampleTree(): FileTreeNode[] {
  return [
    dir("src", [
      dir("src/components", [
        dir("src/components/views", [
          file("src/components/views/GraphView.tsx", 3),
          file("src/components/views/Sidebar.tsx", 2),
        ]),
      ]),
      dir("src/lib", [
        file("src/lib/tree.ts", 4),
        file("src/lib/agentWorkspace.ts", 5),
      ]),
    ]),
    file("README.md", 1),
  ];
}

describe("tree helpers (PR #3 compact explorer)", () => {
  it("folds single-child directory chains into individually addressable segments", () => {
    const compact = compactTreeNodes(sampleTree(), true);
    // `src/components/views` chain folds while each segment keeps its own path.
    const src = compact[0];
    expect(src.isDir).toBe(true);
    expect(src.segments.map((s) => s.name)).toEqual(["src"]);
    expect(src.children[0].segments.map((s) => s.name)).toEqual(["components", "views"]);
    expect(src.children[0].segments.map((s) => s.path)).toEqual([
      "src/components",
      "src/components/views",
    ]);
    expect(src.children[0].path).toBe("src/components/views");
    expect(src.children[0].children.map((c) => c.name)).toEqual(["GraphView.tsx", "Sidebar.tsx"]);
  });

  it("does not fold when compact mode is disabled", () => {
    const flat = compactTreeNodes(sampleTree(), false);
    const src = flat[0];
    expect(src.segments.map((s) => s.name)).toEqual(["src"]);
    expect(src.children[0].segments.map((s) => s.name)).toEqual(["components"]);
    expect(src.children[0].children[0].segments.map((s) => s.name)).toEqual(["views"]);
  });

  it("keeps file nodes intact in compact and flat modes", () => {
    const compact = compactTreeNodes(sampleTree(), true);
    const readme = compact[1];
    expect(readme).toMatchObject({ path: "README.md", name: "README.md", isDir: false, children: [] });
    expect(readme.segments).toEqual([{ name: "README.md", path: "README.md" }]);
  });

  it("filters case-insensitively by path or name and keeps only matching branches", () => {
    const tree = sampleTree();
    const filtered = filterTreeNodes(tree, "SIDEBAR");
    expect(filtered).toHaveLength(1);
    expect(filtered[0].path).toBe("src");
    expect(filtered[0].children).toHaveLength(1);
    expect(filtered[0].children[0].children).toHaveLength(1);
    expect(filtered[0].children[0].children[0].children.map((c) => c.name)).toEqual(["Sidebar.tsx"]);

    const byPath = filterTreeNodes(tree, "lib/");
    expect(byPath[0].children.map((c) => c.path)).toEqual(["src/lib"]);
    // Order is preserved from the input tree.
    expect(byPath[0].children[0].children.map((c) => c.name)).toEqual([
      "tree.ts",
      "agentWorkspace.ts",
    ]);

    expect(filterTreeNodes(tree, "no-such-path")).toEqual([]);
    expect(filterTreeNodes(tree, "   ")).toBe(tree);
  });

  it("collects every directory path and folded segment path, but no file paths", () => {
    const compact = compactTreeNodes(sampleTree(), true);
    const dirs = collectAllDirPaths(compact);
    expect(dirs.has("src")).toBe(true);
    expect(dirs.has("src/components")).toBe(true);
    expect(dirs.has("src/components/views")).toBe(true);
    expect(dirs.has("src/lib")).toBe(true);
    expect(dirs.has("src/lib/tree.ts")).toBe(false);
    expect(dirs.has("src/components/views/GraphView.tsx")).toBe(false);
  });

  it("computes ancestor folder paths for reveal/expand", () => {
    expect(ancestorDirPaths("src/components/views/GraphView.tsx")).toEqual([
      "src",
      "src/components",
      "src/components/views",
      "src/components/views/GraphView.tsx",
    ]);
    expect(ancestorDirPaths("./src\\lib\\tree.ts")).toEqual(["src", "src/lib", "src/lib/tree.ts"]);
    expect(ancestorDirPaths(".")).toEqual([]);
    expect(ancestorDirPaths("")).toEqual([]);
  });

  it("preserves existing normalize/find/summarize behavior", () => {
    expect(normalizeFolderPath("./src/lib/")).toBe("src/lib");
    expect(normalizeFolderPath("")).toBe(".");

    const root = normalizeTree(sampleTree(), "wecode");
    expect(root.path).toBe(".");
    expect(root.name).toBe("wecode");
    // Directories sort before files, alphabetically.
    expect(root.children.map((c) => c.name)).toEqual(["src", "README.md"]);
    // Total node count rolls up direct child counts.
    expect(root.nodeCount).toBe(1);

    const views = findFolderNode(root, "src/components/views");
    expect(views?.path).toBe("src/components/views");
    expect(findFolderNode(root, "missing")).toBeNull();

    expect(summarizeFolder(root, "src/components/views")).toEqual({ files: 2, nodes: 5 });
    expect(summarizeFolder(root, "missing")).toEqual({ files: 0, nodes: 0 });

    // Backend payload with a single root directory node is unwrapped.
    const wrapped = normalizeTree(
      [dir("", [file("a.ts", 2), dir("lib", [file("b.ts", 3)], 3)])],
      "wrapped",
    );
    expect(wrapped.path).toBe(".");
    expect(wrapped.children.map((c) => c.name)).toEqual(["lib", "a.ts"]);
    expect(wrapped.nodeCount).toBe(5);
  });
});
