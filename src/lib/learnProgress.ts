// Local persistence for the Learn view: roadmap progress per project, lab
// status and in-progress code drafts. Every access is guarded because
// localStorage can be unavailable or hold malformed values.

import type { LearnLabSpec, LearnLabTest } from "../types/wire";

export interface RoadmapState {
  done: string[];
  currentId: string;
}

export type LabStatus = "in_progress" | "passed";

export type LabProgressMap = Record<string, LabStatus>;

const ROADMAP_PREFIX = "wecode.learn.roadmap.";
const LABS_KEY = "wecode.learn.labs";
const DRAFT_PREFIX = "wecode.learn.labDraft.";
const MAP_PREFIX = "wecode.learn.map.";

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

// ---------------------------------------------------------------------------
// Learning map node positions (user-dragged arrangement per project)
// ---------------------------------------------------------------------------

export interface MapNodePosition {
  x: number;
  y: number;
}

export type MapPositions = Record<string, MapNodePosition>;

export function mapStorageKey(projectRoot: string): string {
  return `${MAP_PREFIX}${hashProjectRoot(projectRoot)}`;
}

export function loadMapPositions(projectRoot: string): MapPositions {
  const store = storage();
  if (!store) return {};
  try {
    const raw = store.getItem(mapStorageKey(projectRoot));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: MapPositions = {};
    for (const [id, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object") continue;
      const pos = value as { x?: unknown; y?: unknown };
      if (
        typeof pos.x === "number" &&
        Number.isFinite(pos.x) &&
        typeof pos.y === "number" &&
        Number.isFinite(pos.y)
      ) {
        out[id] = { x: pos.x, y: pos.y };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveMapPositions(projectRoot: string, positions: MapPositions): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(mapStorageKey(projectRoot), JSON.stringify(positions));
  } catch {
    // ignore
  }
}

export function clearMapPositions(projectRoot: string): void {
  const store = storage();
  if (!store) return;
  try {
    store.removeItem(mapStorageKey(projectRoot));
  } catch {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// Agent-made custom lessons (per project) + lesson done flags
// ---------------------------------------------------------------------------

const CUSTOM_PREFIX = "wecode.learn.custom.";
const CUSTOM_DONE_KEY = "wecode.learn.customDone";
const MAX_CUSTOM_MODULES = 20;

export interface CustomLearnStep {
  heading: string;
  body: string;
}

export interface CustomLearnModule {
  id: string;
  title: string;
  goal: string;
  minutes: number;
  steps: CustomLearnStep[];
  lab: LearnLabSpec | null;
  createdAt: number;
}

export const MAX_CUSTOM_MODULES_COUNT = MAX_CUSTOM_MODULES;

export function customModulesStorageKey(projectRoot: string): string {
  return `${CUSTOM_PREFIX}${hashProjectRoot(projectRoot)}`;
}

/** Lab progress id for a custom module's lab (stored alongside built-in labs). */
export function customLabId(moduleId: string): string {
  return `custom:${moduleId}:lab`;
}

function str(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function sanitizeTest(raw: unknown): LearnLabTest | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const name = str(r.name, 200).trim();
  if (!name) return null;
  return {
    name,
    args: Array.isArray(r.args) ? r.args : [],
    expected: r.expected,
  };
}

function sanitizeModule(raw: unknown): CustomLearnModule | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id, 80).trim();
  const title = str(r.title, 160).trim();
  if (!id || !title) return null;
  const goal = str(r.goal, 400).trim();
  const minutes =
    typeof r.minutes === "number" && Number.isFinite(r.minutes)
      ? Math.min(240, Math.max(1, Math.round(r.minutes)))
      : 5;
  const steps: CustomLearnStep[] = Array.isArray(r.steps)
    ? r.steps
        .slice(0, 12)
        .map((step) => {
          const s = (step && typeof step === "object" ? step : {}) as Record<string, unknown>;
          return { heading: str(s.heading, 200).trim(), body: str(s.body, 1500).trim() };
        })
        .filter((step) => step.heading || step.body)
    : [];
  let lab: LearnLabSpec | null = null;
  if (r.lab && typeof r.lab === "object") {
    const l = r.lab as Record<string, unknown>;
    const fnName = str(l.fnName, 80).trim();
    const fnOk = /^[A-Za-z_$][\w$]*$/.test(fnName);
    const starter = str(l.starter, 20000);
    const solution = str(l.solution, 20000);
    const tests = Array.isArray(l.tests)
      ? l.tests
          .slice(0, 24)
          .map(sanitizeTest)
          .filter((test): test is LearnLabTest => test !== null)
      : [];
    if (fnOk && starter.trim() && tests.length > 0) {
      lab = {
        title: str(l.title, 160).trim() || title,
        fnName,
        intro: str(l.intro, 1200).trim(),
        starter,
        tests,
        hints: Array.isArray(l.hints)
          ? l.hints
              .filter((hint): hint is string => typeof hint === "string")
              .slice(0, 8)
              .map((hint) => hint.slice(0, 800))
          : [],
        solution: solution.trim() ? solution : starter,
      };
    }
  }
  const createdAt =
    typeof r.createdAt === "number" && Number.isFinite(r.createdAt) ? r.createdAt : Date.now();
  return { id, title, goal, minutes, steps, lab, createdAt };
}

export function loadCustomModules(projectRoot: string): CustomLearnModule[] {
  const store = storage();
  if (!store) return [];
  try {
    const raw = store.getItem(customModulesStorageKey(projectRoot));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: CustomLearnModule[] = [];
    const seen = new Set<string>();
    for (const entry of parsed) {
      const module = sanitizeModule(entry);
      if (!module || seen.has(module.id)) continue;
      seen.add(module.id);
      out.push(module);
      if (out.length >= MAX_CUSTOM_MODULES) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function saveCustomModules(projectRoot: string, modules: CustomLearnModule[]): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(
      customModulesStorageKey(projectRoot),
      JSON.stringify(modules.slice(0, MAX_CUSTOM_MODULES)),
    );
  } catch {
    // Storage full or blocked — the new lesson just won't persist across reloads.
  }
}

export function loadCustomDone(): string[] {
  const store = storage();
  if (!store) return [];
  try {
    const raw = store.getItem(CUSTOM_DONE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return Array.from(new Set(parsed.filter((id): id is string => typeof id === "string")));
  } catch {
    return [];
  }
}

export function saveCustomDone(ids: string[]): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(CUSTOM_DONE_KEY, JSON.stringify(Array.from(new Set(ids))));
  } catch {
    // ignore
  }
}
