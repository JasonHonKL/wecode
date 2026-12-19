// Learning plan for the Learn view: 3 levels, each a short sitting, grouping
// the six roadmap steps (Explore) and four coding labs (Code lab) in order.

import { getLabById } from "./learnLabs";
import {
  customLabId,
  type CustomLearnModule,
  type LabProgressMap,
  type RoadmapState,
} from "./learnProgress";

export const ROADMAP_STEPS = [
  { id: "shape", title: "See the shape of the project", minutes: 1 },
  { id: "start", title: "Start where the program starts", minutes: 2 },
  { id: "hubs", title: "Meet the hubs everyone depends on", minutes: 2 },
  { id: "symbol", title: "Understand one symbol deeply", minutes: 2 },
  { id: "review", title: "Read a change like a reviewer", minutes: 2 },
  { id: "agents", title: "Let the agents help", minutes: 2 },
] as const;

export type RoadmapStepId = (typeof ROADMAP_STEPS)[number]["id"];
export const ROADMAP_STEP_IDS: RoadmapStepId[] = ROADMAP_STEPS.map((step) => step.id);

export function getStepMeta(id: RoadmapStepId): { id: RoadmapStepId; title: string; minutes: number } {
  const found = ROADMAP_STEPS.find((step) => step.id === id);
  return found ? { id: found.id, title: found.title, minutes: found.minutes } : ROADMAP_STEPS[0];
}

export type LearnItemKind = "explore" | "lab";

export interface LearnItem {
  id: string;
  kind: LearnItemKind;
  /** i18n key (English source title; for labs this equals the lab title key). */
  title: string;
  minutes: number;
  level: number;
  stepId?: RoadmapStepId;
  labId?: string;
}

export interface LearnLevelDef {
  id: number;
  /** i18n key */
  title: string;
  /** i18n key — one short goal line */
  goal: string;
  itemIds: string[];
}

export const LEARN_LEVEL_DEFS: LearnLevelDef[] = [
  {
    id: 1,
    title: "See the code",
    goal: "See the shape, follow a flow, find a caller.",
    itemIds: ["shape", "start", "direct-callers"],
  },
  {
    id: 2,
    title: "Follow the relationships",
    goal: "Spot the hubs, read a symbol, trace reachable paths.",
    itemIds: ["hubs", "symbol", "reachable-within", "shortest-path"],
  },
  {
    id: 3,
    title: "Review & ship with agents",
    goal: "Read a change, rank hubs and let agents help.",
    itemIds: ["review", "agents", "top-hubs"],
  },
];

export interface LearnLevel extends LearnLevelDef {
  minutes: number;
  items: LearnItem[];
}

export const LEARN_LEVELS: LearnLevel[] = LEARN_LEVEL_DEFS.map((def) => {
  const items: LearnItem[] = [];
  for (const id of def.itemIds) {
    const step = ROADMAP_STEPS.find((s) => s.id === id);
    if (step) {
      items.push({
        id: step.id,
        kind: "explore",
        stepId: step.id,
        title: step.title,
        minutes: step.minutes,
        level: def.id,
      });
      continue;
    }
    const lab = getLabById(id);
    if (lab) {
      items.push({
        id: lab.id,
        kind: "lab",
        labId: lab.id,
        title: lab.title,
        minutes: lab.minutes,
        level: def.id,
      });
    }
  }
  return {
    ...def,
    items,
    minutes: items.reduce((sum, item) => sum + item.minutes, 0),
  };
});

export const ALL_LEARN_ITEMS: LearnItem[] = LEARN_LEVELS.flatMap((level) => level.items);
export const TOTAL_LEARN_ITEMS = ALL_LEARN_ITEMS.length;
export const TOTAL_LEARN_MINUTES = ALL_LEARN_ITEMS.reduce((sum, item) => sum + item.minutes, 0);

export function getLearnLevel(levelId: number): LearnLevel | null {
  return LEARN_LEVELS.find((level) => level.id === levelId) ?? null;
}

export function getLearnItem(itemId: string | null | undefined): LearnItem | null {
  if (!itemId) return null;
  return ALL_LEARN_ITEMS.find((item) => item.id === itemId) ?? null;
}

export function getLevelOfItem(itemId: string): LearnLevel | null {
  const item = getLearnItem(itemId);
  return item ? getLearnLevel(item.level) : null;
}

export function nextItemInLevel(itemId: string): LearnItem | null {
  const item = getLearnItem(itemId);
  if (!item) return null;
  const level = getLearnLevel(item.level);
  if (!level) return null;
  const idx = level.items.findIndex((entry) => entry.id === itemId);
  if (idx < 0 || idx >= level.items.length - 1) return null;
  return level.items[idx + 1];
}

export function nextLevelOf(levelId: number): LearnLevel | null {
  const idx = LEARN_LEVELS.findIndex((level) => level.id === levelId);
  if (idx < 0 || idx >= LEARN_LEVELS.length - 1) return null;
  return LEARN_LEVELS[idx + 1];
}

export type LearnItemState = "not_started" | "in_progress" | "done";

export function getItemState(
  item: LearnItem,
  roadmap: Pick<RoadmapState, "done">,
  labProgress: LabProgressMap,
): LearnItemState {
  if (item.kind === "explore") {
    return item.stepId && roadmap.done.includes(item.stepId) ? "done" : "not_started";
  }
  const labId = item.labId ?? item.id;
  if (labProgress[labId] === "passed") return "done";
  if (labProgress[labId] === "in_progress") return "in_progress";
  return "not_started";
}

export function isItemDone(
  item: LearnItem,
  roadmap: Pick<RoadmapState, "done">,
  labProgress: LabProgressMap,
): boolean {
  return getItemState(item, roadmap, labProgress) === "done";
}

export function firstIncompleteItem(
  roadmap: Pick<RoadmapState, "done">,
  labProgress: LabProgressMap,
): LearnItem | null {
  return ALL_LEARN_ITEMS.find((item) => !isItemDone(item, roadmap, labProgress)) ?? null;
}

export function levelProgress(
  level: LearnLevel,
  roadmap: Pick<RoadmapState, "done">,
  labProgress: LabProgressMap,
): { done: number; total: number; started: boolean; complete: boolean } {
  const done = level.items.filter((item) => isItemDone(item, roadmap, labProgress)).length;
  const started = level.items.some((item) => getItemState(item, roadmap, labProgress) !== "not_started");
  return { done, total: level.items.length, started, complete: done >= level.items.length };
}

/** Completion state of an agent-made custom lesson (lab passed, or lesson marked done). */
export function getCustomModuleState(
  module: CustomLearnModule,
  labProgress: LabProgressMap,
  customDone: string[],
): LearnItemState {
  if (module.lab) {
    const status = labProgress[customLabId(module.id)];
    if (status === "passed") return "done";
    if (status === "in_progress") return "in_progress";
    return "not_started";
  }
  return customDone.includes(module.id) ? "done" : "not_started";
}

export function customModuleDone(
  module: CustomLearnModule,
  labProgress: LabProgressMap,
  customDone: string[],
): boolean {
  return getCustomModuleState(module, labProgress, customDone) === "done";
}
