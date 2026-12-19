import type { Citation, EdgeInfo, RelatedEdge } from "../types/wire";
import { t } from "../i18n";
import { edgeLabel, edgePriority } from "./kindMeta";

export function citationText(c: Citation): string {
  const file = (c.file ?? "").trim();
  const start = typeof c.startLine === "number" && c.startLine > 0 ? c.startLine : null;
  const end = typeof c.endLine === "number" && c.endLine > 0 ? c.endLine : null;
  if (file) {
    if (start != null) {
      return end != null && end !== start ? `${file}:${start}–${end}` : `${file}:${start}`;
    }
    return file;
  }
  if (c.nodeId) {
    const label = (c.label ?? "").trim();
    return label || t("symbol {id}", { id: c.nodeId.slice(0, 8) });
  }
  return (c.label ?? "").trim() || t("reference");
}

export interface CitationLocation {
  file: string;
  startLine: number | null;
  endLine: number | null;
}

/** Structured file location of a citation (null when it has no file). */
export function citationLocation(c: Citation): CitationLocation | null {
  const file = (c.file ?? "").trim();
  if (!file) return null;
  const start = typeof c.startLine === "number" && c.startLine > 0 ? c.startLine : null;
  const end = typeof c.endLine === "number" && c.endLine > 0 ? c.endLine : null;
  return { file, startLine: start, endLine: start != null && end != null && end > start ? end : null };
}

export function isCitationClickable(c: Citation): boolean {
  return Boolean((c.nodeId && c.nodeId.trim()) || (c.file && c.file.trim()));
}

export function citationTitle(c: Citation): string {
  const parts = [citationText(c)];
  if (c.label?.trim()) parts.push(c.label.trim());
  if (c.nodeId) parts.push(t("node {id}", { id: c.nodeId }));
  return parts.join(" · ");
}

export interface RelatedGroup {
  node: RelatedEdge["node"];
  edges: EdgeInfo[];
}

/** Aggregates related edges by neighbour node, keeping kind priority + deterministic order. */
export function groupRelated(related: RelatedEdge[], excludeKinds?: string[]): RelatedGroup[] {
  const excluded = new Set(excludeKinds ?? []);
  const map = new Map<string, RelatedGroup>();
  for (const rel of related) {
    const kind = rel.edge.kind;
    if (excluded.has(kind)) continue;
    const id = rel.node.id;
    let group = map.get(id);
    if (!group) {
      group = { node: rel.node, edges: [] };
      map.set(id, group);
    }
    group.edges.push(rel.edge);
  }
  const groups = Array.from(map.values());
  const rank = (g: RelatedGroup) => {
    let best = 99;
    for (const e of g.edges) best = Math.min(best, edgePriority(e.kind));
    return best;
  };
  groups.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      a.node.name.localeCompare(b.node.name) ||
      a.node.filePath.localeCompare(b.node.filePath) ||
      a.node.id.localeCompare(b.node.id),
  );
  return groups;
}

export function edgeSummary(edges: EdgeInfo[]): string {
  if (edges.length === 0) return "";
  const first = edges[0];
  const base = edgeLabel(first.kind);
  const line = first.line != null ? ` · L${first.line}` : "";
  return edges.length > 1 ? `${base} ×${edges.length}` : `${base}${line}`;
}
