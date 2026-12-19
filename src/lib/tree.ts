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

export interface CompactTreeSegment {
  name: string;
  /** Normalized folder path (or file path for file nodes) the segment selects. */
  path: string;
}

export interface CompactTreeNode {
  /** Deepest path of the (possibly folded) chain — also the expand/collapse key. */
  path: string;
  /** Deepest segment name. */
  name: string;
  isDir: boolean;
  /** One entry for plain files/folders; several for folded single-child directory chains. */
  segments: CompactTreeSegment[];
  children: CompactTreeNode[];
  nodeCount: number;
}

function compactOne(node: FileTreeNode, enableCompact: boolean): CompactTreeNode {
  const isDir = !!node.isDir;
  const firstPath = isDir ? normalizeFolderPath(node.path) : cleanPath(node.path) || node.name;
  const segments: CompactTreeSegment[] = [{ name: node.name, path: firstPath }];

  let current = node;
  if (enableCompact && isDir) {
    // Fold chains of directories that each contain exactly one directory child.
    while (current.children.length === 1 && current.children[0].isDir) {
      const next = current.children[0];
      segments.push({ name: next.name, path: normalizeFolderPath(next.path) });
      current = next;
    }
  }

  const deepest = segments[segments.length - 1];
  const children = current.children.map((child) => compactOne(child, enableCompact));
  return {
    path: current.isDir ? normalizeFolderPath(current.path) : cleanPath(current.path) || deepest.name,
    name: current.name || deepest.name,
    isDir: !!current.isDir,
    segments,
    children,
    nodeCount: Number.isFinite(node.nodeCount) ? node.nodeCount : 0,
  };
}

/**
 * Builds the sidebar's compact tree: single-child directory chains collapse into
 * one row with individually clickable segments (e.g. `src/features/checkout/billing`).
 * The top-level entries passed in are never folded into their parent — only their
 * descendants are folded.
 */
export function compactTreeNodes(nodes: FileTreeNode[], enableCompact = true): CompactTreeNode[] {
  return (nodes ?? []).map((n) => compactOne(n, enableCompact));
}

/**
 * Collects every directory expand key (plus each folded segment path) in a compact tree.
 * Used by Expand All and by filter/watch auto-expansion.
 */
export function collectAllDirPaths(nodes: CompactTreeNode[]): Set<string> {
  const set = new Set<string>();
  const walk = (list: CompactTreeNode[]) => {
    for (const n of list) {
      if (!n.isDir) continue;
      set.add(n.path);
      for (const seg of n.segments) set.add(seg.path);
      walk(n.children);
    }
  };
  walk(nodes);
  return set;
}

/** Collects ancestor folder paths for a file or folder path so the tree can reveal it. */
export function ancestorDirPaths(targetPath: string): string[] {
  const norm = normalizeFolderPath(targetPath);
  if (norm === ".") return [];
  const parts = norm.split("/");
  const out: string[] = [];
  for (let i = 1; i <= parts.length; i++) {
    out.push(parts.slice(0, i).join("/"));
  }
  return out;
}

/**
 * Filters a file tree case-insensitively by path or name, keeping only matching files
 * and the directories that contain them. Order is preserved. An empty query returns
 * the original list unchanged.
 */
export function filterTreeNodes(nodes: FileTreeNode[], query: string): FileTreeNode[] {
  const q = (query ?? "").trim().toLowerCase();
  if (!q) return nodes ?? [];
  const walk = (n: FileTreeNode): FileTreeNode | null => {
    if (!n.isDir) {
      const name = (n.name ?? "").toLowerCase();
      const path = (n.path ?? "").toLowerCase();
      return name.includes(q) || path.includes(q) ? n : null;
    }
    const children: FileTreeNode[] = [];
    for (const child of n.children ?? []) {
      const kept = walk(child);
      if (kept) children.push(kept);
    }
    if (children.length === 0) return null;
    return { ...n, children };
  };
  const out: FileTreeNode[] = [];
  for (const n of nodes ?? []) {
    const kept = walk(n);
    if (kept) out.push(kept);
  }
  return out;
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
