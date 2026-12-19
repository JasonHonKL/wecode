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

/**
 * Compact folder node representation: folds single-child directory chains
 * (e.g. `src/features/checkout/billing`) into one tree row while keeping each
 * segment individually clickable.
 */
export interface CompactFolderSegment {
  name: string;
  path: string;
}

export interface CompactTreeNode {
  /** Deepest path of the compacted chain (or the file path). */
  path: string;
  /** Display name (joined by `/` for compacted folders). */
  name: string;
  isDir: boolean;
  /** Individual directory segments when `isDir` is true. */
  segments: CompactFolderSegment[];
  children: CompactTreeNode[];
  nodeCount: number;
}

export function compactTreeNodes(nodes: FileTreeNode[], enableCompact = true): CompactTreeNode[] {
  return nodes.map((n) => compactSingleNode(n, enableCompact));
}

function compactSingleNode(node: FileTreeNode, enableCompact: boolean): CompactTreeNode {
  if (!node.isDir) {
    return {
      path: node.path,
      name: node.name,
      isDir: false,
      segments: [],
      children: [],
      nodeCount: node.nodeCount,
    };
  }

  const segments: CompactFolderSegment[] = [{ name: node.name, path: node.path }];
  let cursor = node;

  if (enableCompact) {
    while (cursor.children.length === 1 && cursor.children[0].isDir) {
      const next = cursor.children[0];
      segments.push({ name: next.name, path: next.path });
      cursor = next;
    }
  }

  return {
    path: cursor.path,
    name: segments.map((s) => s.name).join("/"),
    isDir: true,
    segments,
    children: compactTreeNodes(cursor.children, enableCompact),
    nodeCount: node.nodeCount,
  };
}

/** Filters a FileTreeNode hierarchy by case-insensitive substring on path or name. */
export function filterTreeNodes(nodes: FileTreeNode[], rawQuery: string): FileTreeNode[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return nodes;

  const walk = (list: FileTreeNode[]): FileTreeNode[] => {
    const out: FileTreeNode[] = [];
    for (const n of list) {
      const matchesSelf = n.path.toLowerCase().includes(q) || n.name.toLowerCase().includes(q);
      if (!n.isDir) {
        if (matchesSelf) out.push(n);
        continue;
      }
      const filteredChildren = walk(n.children);
      if (matchesSelf || filteredChildren.length > 0) {
        out.push({
          ...n,
          children: matchesSelf && filteredChildren.length === 0 ? n.children : filteredChildren,
        });
      }
    }
    return out;
  };

  return walk(nodes);
}

/** Collects all directory paths in a compacted tree (used for Expand All / filter auto-expand). */
export function collectAllDirPaths(nodes: CompactTreeNode[]): Set<string> {
  const set = new Set<string>();
  const walk = (list: CompactTreeNode[]) => {
    for (const n of list) {
      if (n.isDir) {
        set.add(n.path);
        for (const seg of n.segments) set.add(seg.path);
        walk(n.children);
      }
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
  const walk = (n: FileTreeNode) => {
    if (n.isDir) {
      for (const c of n.children) walk(c);
    } else {
      files += 1;
    }
  };
  walk(node);
  let nodes = 0;
  const walkNodes = (n: FileTreeNode) => {
    if (n.isDir) {
      for (const c of n.children) walkNodes(c);
    } else {
      nodes += n.nodeCount || 0;
    }
  };
  walkNodes(node);
  return { files, nodes };
}
