import type { FileTreeNode } from "../types/wire";

/** Normalizes a folder path to the backend's folder target form ("." or "src/lib"). */
export function normalizeFolderPath(path: string | null | undefined): string {
  let p = (path ?? "").replace(/\\/g, "/").trim();
  while (p.startsWith("./")) p = p.slice(2);
  p = p.replace(/\/+$/, "");
  if (p === "" || p === ".") return ".";
  return p;
}

function cleanPath(path: string | null | undefined): string {
  return (path ?? "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function sortNodes(nodes: FileTreeNode[]): FileTreeNode[] {
  return [...nodes].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}

function normalizeNode(n: FileTreeNode): FileTreeNode {
  const isDir = !!n.isDir;
  const cleaned = cleanPath(n.path);
  const path = isDir && (cleaned === "" || cleaned === ".") ? "." : cleaned || n.name;
  const children = sortNodes((Array.isArray(n.children) ? n.children : []).map(normalizeNode));
  return {
    path,
    name: n.name || (path === "." ? "." : path.split("/").pop() || path),
    isDir,
    children,
    nodeCount: Number.isFinite(n.nodeCount) ? n.nodeCount : 0,
  };
}

/**
 * Returns a synthetic root node (path ".", name = project name) for the sidebar tree.
 * Handles backends that return either top-level entries or a single root directory node.
 */
export function normalizeTree(tree: FileTreeNode[] | null | undefined, projectName: string): FileTreeNode {
  const list = Array.isArray(tree) ? tree : [];
  if (list.length === 1 && list[0].isDir) {
    const raw = list[0];
    const cleaned = cleanPath(raw.path);
    if (cleaned === "" || cleaned === "." || raw.path === "" || raw.path === ".") {
      const children = sortNodes((raw.children ?? []).map(normalizeNode));
      return {
        path: ".",
        name: projectName || raw.name || "project",
        isDir: true,
        children,
        nodeCount: children.reduce((sum, c) => sum + c.nodeCount, 0),
      };
    }
  }
  const children = sortNodes(list.map(normalizeNode));
  return {
    path: ".",
    name: projectName || "project",
    isDir: true,
    children,
    nodeCount: children.reduce((sum, c) => sum + c.nodeCount, 0),
  };
}

export function findFolderNode(root: FileTreeNode, folderPath: string): FileTreeNode | null {
  const want = normalizeFolderPath(folderPath);
  if (want === ".") return root;
  const stack: FileTreeNode[] = [...root.children];
  while (stack.length) {
    const n = stack.pop() as FileTreeNode;
    if (n.isDir) {
      if (normalizeFolderPath(n.path) === want) return n;
      for (const c of n.children) stack.push(c);
    }
  }
  return null;
}

export interface FolderCounts {
  files: number;
  nodes: number;
}

export function summarizeFolder(root: FileTreeNode, folderPath: string): FolderCounts {
  const node = findFolderNode(root, folderPath);
  if (!node) return { files: 0, nodes: 0 };
  let files = 0;
  let nodes = 0;
  const walk = (n: FileTreeNode) => {
    if (n.isDir) {
      for (const c of n.children) walk(c);
    } else {
      files += 1;
      nodes += n.nodeCount || 0;
    }
  };
  walk(node);
  return { files, nodes };
}
