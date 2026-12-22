import { describe, expect, it } from "vitest";
import type { MapPayload, SwarmMission, SwarmUnit } from "../../types/wire";
import { buildTacticalLayout, conflictMatchesSector, sectorForUnit } from "../tacticalLayout";

function unit(overrides: Partial<SwarmUnit> & { id: string; callsign: string; role: string }): SwarmUnit {
  return {
    missionId: "m1",
    agent: "claude",
    title: "Task",
    prompt: "Prompt",
    status: "engaged",
    phase: "deployed",
    worktreePath: "/repo/.worktrees/wt",
    branch: "agent/wt",
    sectorPaths: [],
    changedFiles: [],
    gate: "green",
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

const map: MapPayload = {
  root: "/repo",
  depth: 2,
  totalFiles: 20,
  excludedUncertain: 0,
  modules: [
    { id: "src", label: "src", path: "src", fileCount: 10, symbolCount: 40, dependents: 3, files: [] },
    { id: "src-tauri", label: "src-tauri", path: "src-tauri", fileCount: 8, symbolCount: 30, dependents: 1, files: [] },
    { id: "docs", label: "docs", path: "docs", fileCount: 2, symbolCount: 0, dependents: 0, files: [] },
  ],
  links: [],
};

describe("tactical map layout", () => {
  it("lays out sectors, command node and units on their owned/touched sector", () => {
    const mission: SwarmMission = {
      id: "m1",
      title: "M",
      objective: "O",
      status: "active",
      createdAt: 1,
      updatedAt: 2,
      alertLevel: 3,
      events: [],
      conflicts: [],
      units: [
        unit({ id: "u1", callsign: "ENG-ALPHA", role: "engineer", sectorPaths: ["src"] }),
        unit({ id: "u2", callsign: "SCOUT-1", role: "recon", changedFiles: ["src-tauri/crates/core/src/indexer.rs"] }),
        unit({ id: "u3", callsign: "SENTINEL", role: "verifier" }),
      ],
    };
    const layout = buildTacticalLayout(mission, map);
    expect(layout.sectors.map((s) => s.path)).toEqual(["src", "src-tauri", "docs"]);
    expect(layout.command.id).toBe("command");
    expect(layout.units).toHaveLength(3);

    const srcSector = layout.sectors.find((s) => s.path === "src")!;
    const tauriSector = layout.sectors.find((s) => s.path === "src-tauri")!;
    const u1 = layout.units.find((u) => u.unitId === "u1")!;
    const u2 = layout.units.find((u) => u.unitId === "u2")!;
    expect(u1.sectorId).toBe(srcSector.id);
    expect(u2.sectorId).toBe(tauriSector.id);
    expect(srcSector.unitIds).toContain("u1");
    expect(u1.x).toBeGreaterThanOrEqual(srcSector.x);
    expect(u1.y).toBeGreaterThanOrEqual(srcSector.y);

    // Order vectors HQ → engineer, intel recon → HQ, verify engineer → verifier.
    expect(layout.links.some((l) => l.kind === "order" && l.target === "unit:u1")).toBe(true);
    expect(layout.links.some((l) => l.kind === "intel" && l.source === "unit:u2")).toBe(true);
    expect(layout.links.some((l) => l.kind === "verify" && l.target === "unit:u3")).toBe(true);
    expect(sectorForUnit(mission.units[1], layout.sectors)?.path).toBe("src-tauri");
  });

  it("marks conflict sectors red and emits conflict vectors", () => {
    const mission: SwarmMission = {
      id: "m1",
      title: "M",
      objective: "O",
      status: "active",
      createdAt: 1,
      updatedAt: 2,
      alertLevel: 2,
      events: [],
      conflicts: [
        {
          id: "conf-1",
          kind: "file_overlap",
          severity: "red",
          unitIds: ["u1", "u2"],
          paths: ["src/lib/a.ts"],
          message: "ENG-ALPHA and ENG-BETA are both modifying src/lib/a.ts",
          detectedAt: 3,
        },
      ],
      units: [
        unit({ id: "u1", callsign: "ENG-ALPHA", role: "engineer", changedFiles: ["src/lib/a.ts"] }),
        unit({ id: "u2", callsign: "ENG-BETA", role: "engineer", changedFiles: ["src/lib/a.ts"] }),
      ],
    };
    const layout = buildTacticalLayout(mission, map);
    const src = layout.sectors.find((s) => s.path === "src")!;
    expect(src.heat).toBe("red");
    expect(src.conflictIds).toEqual(["conf-1"]);
    expect(conflictMatchesSector(mission.conflicts[0], src)).toBe(true);
    const conflictLink = layout.links.find((l) => l.kind === "conflict")!;
    expect(conflictLink.severity).toBe("red");
    expect([conflictLink.source, conflictLink.target].sort()).toEqual(["unit:u1", "unit:u2"]);
  });

  it("handles missing map/modules without crashing", () => {
    const layout = buildTacticalLayout(null, null);
    expect(layout.sectors).toEqual([]);
    expect(layout.command.id).toBe("command");
    expect(layout.width).toBeGreaterThanOrEqual(640);
  });
});
