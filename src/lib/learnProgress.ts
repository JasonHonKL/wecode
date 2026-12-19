// Local persistence for the Learn view: roadmap progress per project, lab
// status and in-progress code drafts. Every access is guarded because
// localStorage can be unavailable or hold malformed values.

export interface RoadmapState {
  done: string[];
  currentId: string;
}

export type LabStatus = "in_progress" | "passed";

export type LabProgressMap = Record<string, LabStatus>;

const ROADMAP_PREFIX = "wecode.learn.roadmap.";
const LABS_KEY = "wecode.learn.labs";
const DRAFT_PREFIX = "wecode.learn.labDraft.";

function storage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Small stable hash (FNV-1a, 32-bit) so storage keys stay short per project root. */
export function hashProjectRoot(root: string): string {
  const text = root || "default";
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export function roadmapStorageKey(projectRoot: string): string {
  return `${ROADMAP_PREFIX}${hashProjectRoot(projectRoot)}`;
}

export function loadRoadmapState(
  projectRoot: string,
  validIds: readonly string[],
  fallbackId: string,
): RoadmapState {
  const fallback: RoadmapState = { done: [], currentId: fallbackId };
  const store = storage();
  if (!store) return fallback;
  try {
    const raw = store.getItem(roadmapStorageKey(projectRoot));
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as { done?: unknown; currentId?: unknown } | null;
    if (!parsed || typeof parsed !== "object") return fallback;
    const valid = new Set(validIds);
    const seen = new Set<string>();
    const done: string[] = [];
    if (Array.isArray(parsed.done)) {
      for (const item of parsed.done) {
        if (typeof item === "string" && valid.has(item) && !seen.has(item)) {
          seen.add(item);
          done.push(item);
        }
      }
    }
    const currentId =
      typeof parsed.currentId === "string" && valid.has(parsed.currentId)
        ? parsed.currentId
        : fallbackId;
    return { done, currentId };
  } catch {
    return fallback;
  }
}

export function saveRoadmapState(projectRoot: string, state: RoadmapState): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(roadmapStorageKey(projectRoot), JSON.stringify(state));
  } catch {
    // Storage full or blocked — progress just won't persist across reloads.
  }
}

export function loadLabProgress(): LabProgressMap {
  const store = storage();
  if (!store) return {};
  try {
    const raw = store.getItem(LABS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: LabProgressMap = {};
    for (const [id, value] of Object.entries(parsed)) {
      if (value === "passed" || value === "in_progress") out[id] = value;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveLabProgress(map: LabProgressMap): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(LABS_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

function draftKey(labId: string): string {
  return `${DRAFT_PREFIX}${labId}`;
}

export function loadLabDraft(labId: string): string | null {
  const store = storage();
  if (!store) return null;
  try {
    const raw = store.getItem(draftKey(labId));
    return typeof raw === "string" ? raw : null;
  } catch {
    return null;
  }
}

export function saveLabDraft(labId: string, code: string): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(draftKey(labId), code);
  } catch {
    // ignore
  }
}

export function clearLabDraft(labId: string): void {
  const store = storage();
  if (!store) return;
  try {
    store.removeItem(draftKey(labId));
  } catch {
    // ignore
  }
}
