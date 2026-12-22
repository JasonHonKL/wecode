import { describe, expect, it } from "vitest";
import type { SwarmEvent, SwarmMission, SwarmStore, SwarmUnit } from "../../types/wire";
import {
  activeMission,
  activeUnits,
  alertLevelLabel,
  conflictSummary,
  currentMissionPhase,
  filterMissionEvents,
  formatSymbolKey,
  mergeMission,
  mergeSwarmPayload,
  missionPhaseStates,
  recommendCallsign,
  summarizeCheckpoint,
  unitTouchesSector,
} from "../swarm";

function unit(overrides: Partial<SwarmUnit> & { id: string; callsign: string; role: string }): SwarmUnit {
  return {
    missionId: "m1",
    agent: "claude",
    model: "sonnet",
    title: "Work",
    prompt: "Do work",
    status: "engaged",
    phase: "deployed",
    worktreePath: "/repo/.worktrees/wt",
    branch: "agent/wt",
    runId: "run-1",
    sectorPaths: [],
    changedFiles: [],
    gate: "green",
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

function event(id: string, kind: string, overrides: Partial<SwarmEvent> = {}): SwarmEvent {
  return {
    id,
    missionId: "m1",
    ts: 1000,
    kind,
    message: `${kind} message`,
    ...overrides,
  };
}

function mission(units: SwarmUnit[] = [], events: SwarmEvent[] = []): SwarmMission {
  return {
    id: "m1",
    title: "Mission",
    objective: "Ship the feature",
    status: "active",
    createdAt: 1,
    updatedAt: 2,
    units,
    conflicts: [],
    events,
    alertLevel: 4,
  };
}

describe("swarm C2 pure helpers", () => {
  it("merges missions and keeps the newest payload active", () => {
    const initial: SwarmStore = { missions: [], activeMissionId: null };
    const m1 = mission();
    const next = mergeMission(initial, m1);
    expect(next.activeMissionId).toBe("m1");
    expect(activeMission(next)?.id).toBe("m1");

    const m1Updated = { ...m1, status: "hold", alertLevel: 1 };
    const merged = mergeSwarmPayload(next, { mission: m1Updated, event: null });
    expect(merged.missions).toHaveLength(1);
    expect(merged.missions[0].status).toBe("hold");

    const m2 = { ...m1, id: "m2", title: "Second" };
    const withSecond = mergeSwarmPayload(merged, { mission: m2 });
    expect(withSecond.missions.map((m) => m.id)).toEqual(["m2", "m1"]);
    expect(withSecond.activeMissionId).toBe("m2");
  });

  it("derives mission phases from unit roles and status", () => {
    const recon = unit({ id: "u0", callsign: "SCOUT-1", role: "recon", status: "complete", phase: "complete" });
    const engineer = unit({ id: "u1", callsign: "ENG-ALPHA", role: "engineer", status: "engaged", phase: "deployed" });
    const verifier = unit({ id: "u2", callsign: "SENTINEL", role: "verifier", status: "idle", phase: "idle" });
    const phases = missionPhaseStates(mission([recon, engineer, verifier]));
    expect(phases.find((p) => p.id === "recon")?.state).toBe("done");
    expect(phases.find((p) => p.id === "execute")?.state).toBe("active");
    expect(phases.find((p) => p.id === "verify")?.state).toBe("todo");
    expect(currentMissionPhase(mission([recon, engineer, verifier]))).toBe("execute");

    const done = mission([
      recon,
      { ...engineer, status: "complete", phase: "complete" },
      { ...verifier, status: "complete", phase: "complete" },
    ]);
    done.status = "complete";
    expect(missionPhaseStates(done).every((p) => p.state === "done")).toBe(true);
    expect(currentMissionPhase(done)).toBe("signoff");
  });

  it("detects active units, conflicts and sector matches", () => {
    const u1 = unit({ id: "u1", callsign: "ENG-ALPHA", role: "engineer", sectorPaths: ["src/lib"] });
    const u2 = unit({ id: "u2", callsign: "ENG-BETA", role: "engineer", status: "stopped", gate: "red" });
    expect(activeUnits(mission([u1, u2])).map((u) => u.id)).toEqual(["u1"]);
    expect(unitTouchesSector(u1, "src/lib")).toBe(true);
    expect(unitTouchesSector({ ...u1, changedFiles: ["src/lib/foo.ts"] }, "src/lib")).toBe(true);
    expect(unitTouchesSector(u1, "src-tauri")).toBe(false);
    expect(conflictSummary([
      { id: "c1", kind: "file_overlap", severity: "red", unitIds: [], paths: [], message: "", detectedAt: 1 },
      { id: "c2", kind: "sector_overlap", severity: "amber", unitIds: [], paths: [], message: "", detectedAt: 1 },
      { id: "c3", kind: "sector_overlap", severity: "amber", unitIds: [], paths: [], message: "", detectedAt: 1 },
    ])).toEqual({ red: 1, amber: 2 });
  });

  it("filters radio feed events by kind, unit and search text", () => {
    const events = [
      event("e1", "deploy", { callsign: "ENG-ALPHA", unitId: "u1", message: "Deploy alpha" }),
      event("e2", "conflict", { message: "File overlap in app.ts" }),
      event("e3", "signoff", { callsign: "SENTINEL", unitId: "u2", message: "Awaiting sign-off" }),
    ];
    expect(filterMissionEvents(events, { kind: "conflict" }).map((e) => e.id)).toEqual(["e2"]);
    expect(filterMissionEvents(events, { unitId: "u1" }).map((e) => e.id)).toEqual(["e1"]);
    expect(filterMissionEvents(events, { query: "sign-off" }).map((e) => e.id)).toEqual(["e3"]);
  });

  it("recommends role callsigns and alert labels", () => {
    const existing = [unit({ id: "u1", callsign: "ENG-ALPHA", role: "engineer" })];
    expect(recommendCallsign(mission(existing), "engineer")).toBe("ENG-BETA");
    expect(recommendCallsign(mission(existing), "recon")).toBe("SCOUT-1");
    expect(recommendCallsign(mission(existing), "verifier")).toBe("SENTINEL");
    expect(recommendCallsign(mission(existing), "planner")).toBe("OVERLORD");
    expect(alertLevelLabel(1)).toContain("DEFCON 1");
    expect(alertLevelLabel(5)).toContain("NOMINAL");
  });

  it("summarizes checkpoint snapshots and formats symbol keys", () => {
    const summary = summarizeCheckpoint({
      files: [{ path: "src/a.ts", status: "modified", additions: 2, deletions: 1 }],
      symbols: [
        { diff: [{}, {}], additions: 2, deletions: 1 },
        { diff: [{}], additions: 1, deletions: 0 },
      ],
      risk: [
        { symbolId: "a", score: 90, tier: "high", reasons: [], fanIn: 1, fanOut: 0, failedRules: ["No console"] },
        { symbolId: "b", score: 10, tier: "low", reasons: [], fanIn: 0, fanOut: 0 },
      ],
      validation: {
        results: [
          { status: "fail" },
          { status: "pass" },
          { status: "pass" },
        ],
      },
      conflicts: [{ id: "c1" }],
    });
    expect(summary).toEqual({
      files: 1,
      symbols: 2,
      diffLines: 3,
      rulesPassed: 2,
      rulesFailed: 1,
      rulesTotal: 3,
      highRisk: 1,
      conflicts: 1,
    });
    expect(summarizeCheckpoint(null).files).toBe(0);
    expect(formatSymbolKey("src/a.ts::alpha")).toBe("alpha (src/a.ts)");
  });
});
