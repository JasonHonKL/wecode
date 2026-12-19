// Module-level caches shared between hooks/components. Cleared on reindex or project switch.

import type { NodeDetail } from "../types/wire";

const nodeDetails = new Map<string, NodeDetail>();
const fileNodeIds = new Map<string, string>();
const briefPresence = new Map<string, boolean>();

export function getCachedNodeDetail(id: string): NodeDetail | undefined {
  return nodeDetails.get(id);
}

export function cacheNodeDetail(detail: NodeDetail): void {
  nodeDetails.set(detail.node.id, detail);
  if (detail.node.kind === "file" && detail.node.filePath) {
    fileNodeIds.set(detail.node.filePath, detail.node.id);
  }
  if (detail.fileNodeId) {
    fileNodeIds.set(detail.node.filePath, detail.fileNodeId);
  }
}

export function getCachedFileNodeId(filePath: string): string | undefined {
  return fileNodeIds.get(filePath);
}

export function cacheFileNodeId(filePath: string, id: string): void {
  if (filePath && id) fileNodeIds.set(filePath, id);
}

export function getBriefPresence(id: string): boolean | undefined {
  return briefPresence.get(id);
}

export function setBriefPresence(id: string, value: boolean): void {
  briefPresence.set(id, value);
}

export function clearCaches(): void {
  nodeDetails.clear();
  fileNodeIds.clear();
  briefPresence.clear();
}
