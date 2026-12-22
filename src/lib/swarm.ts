// Pure helpers for the Military C2 Agent Swarm UI and mission timeline.

import type {
  ReviewRiskAssessment,
  SwarmConflict,
  SwarmEvent,
  SwarmEventPayload,
  SwarmMission,
  SwarmRole,
  SwarmStore,
  SwarmUnit,
} from "../types/wire";

export const SWARM_ROLES: SwarmRole[] = ["planner", "recon", "engineer", "verifier"];

export const SWARM_ROLE_LABELS: Record<string, string> = {
  planner: "HQ / Planner",
  recon: "Recon",
  engineer: "Engineer",
  verifier: "Verifier / QA",
};

export const SWARM_GATE_LABELS: Record<string, string> = {
  green: "Green · Autonomous",
  amber: "Amber · Notify & Pause",
  red: "Red · Human Authorization",
};

export const SWARM_EVENT_KIND_LABELS: Record<string, string> = {
  mission: "Mission",
  order: "Order",
  deploy: "Deploy",
  intel: "Intel",
  status: "Status",
  verification: "Verification",
  gate: "ROE Gate",
  conflict: "Conflict",
  signoff: "Sign-off",
  stop: "ALL STOP",
  complete: "Complete",
  checkpoint: "Checkpoint",
};

export const ALERT_LEVEL_LABELS: Record<number, string> = {
  1: "DEFCON 1 · HOLD",
  2: "DEFCON 2 · CRITICAL",
  3: "DEFCON 3 · CAUTION",
  4: "DEFCON 4 · ENGAGED",
  5: "DEFCON 5 · NOMINAL",
};

export function alertLevelLabel(level: number | null | undefined): string {
  const n = Number.isFinite(level) ? Math.round(Number(level)) : 5;
  return ALERT_LEVEL_LABELS[Math.max(1, Math.min(5, n))] ?? ALERT_LEVEL_LABELS[5];
}

export function activeMission(store: SwarmStore): SwarmMission | null {
  if (!store?.missions?.length) return null;
  return (
    store.missions.find((m) => m.id === store.activeMissionId) ?? store.missions[0] ?? null
  );
}

/** Pure merge used by the swarm store and tests. */
export function mergeMission(
  store: SwarmStore,
  mission: SwarmMission,
  makeActive = true,
): SwarmStore {
  if (!mission?.id) return store;
  const existingIndex = store.missions.findIndex((m) => m.id === mission.id);
  let missions: SwarmMission[];
  if (existingIndex >= 0) {
    missions = store.missions.map((m) => (m.id === mission.id ? mission : m));
  } else {
    missions = [mission, ...store.missions];
  }
  const activeMissionId = makeActive ? mission.id : store.activeMissionId ?? mission.id;
  return {
    missions,
    activeMissionId: missions.some((m) => m.id === activeMissionId) ? activeMissionId : missions[0]?.id ?? null,
  };
}

export function mergeSwarmPayload(store: SwarmStore, payload: SwarmEventPayload | null | undefined): SwarmStore {
  if (!payload?.mission?.id) return store;
  return mergeMission(store, payload.mission, true);
}

export function activeUnits(mission: SwarmMission | null | undefined): SwarmUnit[] {
  if (!mission) return [];
  return (mission.units ?? []).filter((u) => !["stopped", "complete"].includes(u.status));
}

export function unitsByRole(mission: SwarmMission | null | undefined, role: string): SwarmUnit[] {
  return (mission?.units ?? []).filter((u) => u.role === role);
}

export function unitById(mission: SwarmMission | null | undefined, unitId: string | null): SwarmUnit | null {
  if (!mission || !unitId) return null;
  return mission.units.find((u) => u.id === unitId) ?? null;
}

export type MissionPhaseId = "brief" | "recon" | "execute" | "verify" | "signoff";

export interface MissionPhaseState {
  id: MissionPhaseId;
  labelKey: string;
  state: "todo" | "active" | "done" | "blocked";
}

/** Derive mission phase progression from units and conflicts. */
export function missionPhaseStates(mission: SwarmMission | null | undefined): MissionPhaseState[] {
  if (!mission) {
    return [
      { id: "brief", labelKey: "Brief", state: "todo" },
      { id: "recon", labelKey: "Recon", state: "todo" },
      { id: "execute", labelKey: "Execute", state: "todo" },
      { id: "verify", labelKey: "Verify", state: "todo" },
      { id: "signoff", labelKey: "Sign-off", state: "todo" },
    ];
  }
  const units = mission.units ?? [];
  const hasStarted = (u: SwarmUnit) => !["idle", "queued"].includes(u.status);
  const has = (role: string) => units.some((u) => u.role === role);
  const recon = units.filter((u) => u.role === "recon");
  const engineers = units.filter((u) => u.role === "engineer");
  const verifiers = units.filter((u) => u.role === "verifier");
  const anyBlocked = (mission.conflicts ?? []).length > 0 || units.some((u) => u.gate === "red" || u.status === "failed");
  const reconDone = recon.length > 0 && recon.every((u) => ["complete", "awaiting_signoff"].includes(u.status));
  const execDone =
    engineers.length > 0 &&
    engineers.every((u) => ["awaiting_signoff", "complete", "stopped"].includes(u.status));
  const verifyDone =
    verifiers.length > 0 && verifiers.every((u) => ["complete", "awaiting_signoff"].includes(u.status));
  const signoffDone = mission.status === "complete" || (units.length > 0 && units.every((u) => ["complete", "stopped"].includes(u.status)));

  const state = (done: boolean, active: boolean, blocked: boolean): MissionPhaseState["state"] =>
    done ? "done" : blocked ? "blocked" : active ? "active" : "todo";

  return [
    { id: "brief", labelKey: "Brief", state: "done" },
    { id: "recon", labelKey: "Recon", state: state(reconDone, recon.some(hasStarted) && !reconDone, false) },
    {
      id: "execute",
      labelKey: "Execute",
      state: state(
        execDone,
        engineers.some(hasStarted) && !execDone,
        engineers.length > 0 && !execDone && anyBlocked,
      ),
    },
    {
      id: "verify",
      labelKey: "Verify",
      state: state(
        verifyDone,
        verifiers.some(hasStarted) && !verifyDone,
        verifiers.length > 0 && !verifyDone && anyBlocked,
      ),
    },
    {
      id: "signoff",
      labelKey: "Sign-off",
      state: signoffDone
        ? "done"
        : units.some((u) => u.status === "awaiting_signoff") || mission.status === "hold"
          ? "blocked"
          : mission.status === "complete"
            ? "done"
            : has("engineer") || engineers.length > 0
              ? "todo"
              : "todo",
    },
  ];
}

export function currentMissionPhase(mission: SwarmMission | null | undefined): MissionPhaseId {
  const phases = missionPhaseStates(mission);
  const active = phases.find((p) => p.state === "active" || p.state === "blocked");
  if (active) return active.id;
  const lastDone = [...phases].reverse().find((p) => p.state === "done");
  return lastDone?.id ?? "brief";
}

export function recommendCallsign(mission: SwarmMission | null | undefined, role: SwarmRole | string): string {
  const units = mission?.units ?? [];
  if (role === "planner") {
    const n = units.filter((u) => u.role === "planner").length;
    return n === 0 ? "OVERLORD" : `OVERLORD-${n + 1}`;
  }
  if (role === "recon") {
    return `SCOUT-${units.filter((u) => u.role === "recon").length + 1}`;
  }
  if (role === "verifier") {
    const n = units.filter((u) => u.role === "verifier").length;
    return n === 0 ? "SENTINEL" : `SENTINEL-${n + 1}`;
  }
  const greek = [
    "ALPHA",
    "BETA",
    "GAMMA",
    "DELTA",
    "ECHO",
    "FOXTROT",
    "GOLF",
    "HOTEL",
    "INDIA",
    "JULIET",
    "KILO",
    "LIMA",
    "MIKE",
    "NOVEMBER",
    "OSCAR",
    "PAPA",
    "QUEBEC",
    "ROMEO",
    "SIERRA",
    "TANGO",
  ];
  const n = units.filter((u) => u.role === "engineer").length;
  return `ENG-${greek[n] ?? `UNIT-${n + 1}`}`;
}

export function filterMissionEvents(
  events: SwarmEvent[] | null | undefined,
  filter: { kind?: string | null; unitId?: string | null; query?: string | null },
): SwarmEvent[] {
  const kind = filter.kind ?? null;
  const unitId = filter.unitId ?? null;
  const query = (filter.query ?? "").trim().toLowerCase();
  return (events ?? []).filter((ev) => {
    if (kind && ev.kind !== kind) return false;
    if (unitId && ev.unitId !== unitId) return false;
    if (query) {
      const hay = `${ev.message} ${ev.callsign ?? ""} ${ev.kind}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });
}

export function conflictSummary(conflicts: SwarmConflict[] | null | undefined): {
  red: number;
  amber: number;
} {
  let red = 0;
  let amber = 0;
  for (const c of conflicts ?? []) {
    if (c.severity === "red") red += 1;
    else amber += 1;
  }
  return { red, amber };
}

/** Sector path matching helper for heat/conflict zones. */
export function unitTouchesSector(unit: SwarmUnit, sectorPath: string): boolean {
  const sector = sectorPath.trim().replace(/\/+$/, "");
  if (!sector) return false;
  const matches = (path: string) => {
    const p = path.trim().replace(/\/+$/, "").replace(/^\.\//, "");
    return p === sector || p.startsWith(`${sector}/`) || sector.startsWith(`${p}/`);
  };
  return (
    unit.sectorPaths.some((p) => p === sector || p.startsWith(`${sector}/`) || sector.startsWith(`${p}/`)) ||
    unit.changedFiles.some(matches)
  );
}

export function runMatchesUnit(unit: SwarmUnit, runId: string | null | undefined): boolean {
  return Boolean(runId && unit.runId === runId);
}

export interface CheckpointSummary {
  files: number;
  symbols: number;
  diffLines: number;
  rulesPassed: number;
  rulesFailed: number;
  rulesTotal: number;
  highRisk: number;
  conflicts: number;
}

/** Pure summary counts for a persisted checkpoint snapshot (used by replay inspector/tests). */
export function summarizeCheckpoint(checkpoint: {
  files?: unknown[];
  symbols?: Array<{ diff?: unknown[]; additions?: number; deletions?: number }>;
  risk?: Array<Partial<ReviewRiskAssessment> & { tier?: string }>;
  validation?: { results?: Array<{ status?: string }> } | null;
  conflicts?: unknown[];
} | null | undefined): CheckpointSummary {
  if (!checkpoint) {
    return { files: 0, symbols: 0, diffLines: 0, rulesPassed: 0, rulesFailed: 0, rulesTotal: 0, highRisk: 0, conflicts: 0 };
  }
  const files = checkpoint.files?.length ?? 0;
  const symbols = checkpoint.symbols?.length ?? 0;
  const diffLines = (checkpoint.symbols ?? []).reduce((sum, s) => sum + (s.diff?.length ?? 0), 0);
  const results = checkpoint.validation?.results ?? [];
  const rulesFailed = results.filter((r) => r.status === "fail").length;
  const rulesPassed = results.filter((r) => r.status === "pass").length;
  const highRisk = (checkpoint.risk ?? []).filter((r) => r.tier === "high").length;
  return {
    files,
    symbols,
    diffLines,
    rulesPassed,
    rulesFailed,
    rulesTotal: results.length,
    highRisk,
    conflicts: checkpoint.conflicts?.length ?? 0,
  };
}

/** Convert a stored `file::qualifiedName` symbol key into a readable label. */
export function formatSymbolKey(key: string): string {
  const idx = key.lastIndexOf("::");
  if (idx <= 0) return key;
  const file = key.slice(0, idx);
  const qname = key.slice(idx + 2);
  return `${qname} (${file})`;
}
