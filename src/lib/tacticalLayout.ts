// Pure deterministic layout for the Tactical Operations Center map.
// Sectors come from wecode-core `get_map`; units are positioned on the sector
// they own/touch, with comms/handoff vectors derived from their roles.

import type { MapPayload, SwarmConflict, SwarmMission, SwarmUnit } from "../types/wire";

export type SectorHeat = "nominal" | "active" | "amber" | "red";

export interface TacticalSector {
  id: string;
  path: string;
  label: string;
  fileCount: number;
  symbolCount: number;
  dependents: number;
  x: number;
  y: number;
  width: number;
  height: number;
  heat: SectorHeat;
  unitIds: string[];
  conflictIds: string[];
}

export interface TacticalUnitNode {
  id: string;
  unitId: string;
  callsign: string;
  role: string;
  status: string;
  gate: string;
  sectorId: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TacticalCommandNode {
  id: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export type TacticalLinkKind = "order" | "intel" | "verify" | "conflict";

export interface TacticalLink {
  id: string;
  source: string;
  target: string;
  kind: TacticalLinkKind;
  label: string;
  severity?: "amber" | "red" | string;
}

export interface TacticalLayout {
  command: TacticalCommandNode;
  sectors: TacticalSector[];
  units: TacticalUnitNode[];
  links: TacticalLink[];
  width: number;
  height: number;
}

const SECTOR_W = 220;
const SECTOR_H = 96;
const SECTOR_GAP_X = 56;
const SECTOR_GAP_Y = 76;
const UNIT_W = 156;
const UNIT_H = 54;
const COMMAND_W = 210;
const COMMAND_H = 64;
const COMMAND_ID = "command";

function matchesSector(path: string, sector: string): boolean {
  const p = path.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  const s = sector.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!p || !s) return false;
  return p === s || p.startsWith(`${s}/`) || s.startsWith(`${p}/`);
}

export function sectorForUnit(unit: SwarmUnit, sectors: TacticalSector[]): TacticalSector | null {
  const pools = [unit.changedFiles ?? [], unit.sectorPaths ?? []];
  for (const pool of pools) {
    for (const path of pool) {
      const hit = sectors.find((s) => matchesSector(path, s.path) || matchesSector(path, s.label));
      if (hit) return hit;
    }
  }
  return sectors[0] ?? null;
}

export function conflictMatchesSector(conflict: SwarmConflict, sector: TacticalSector): boolean {
  return (conflict.paths ?? []).some((p) => matchesSector(p, sector.path) || matchesSector(p, sector.label));
}

export function buildTacticalLayout(
  mission: SwarmMission | null | undefined,
  map: MapPayload | null | undefined,
  options: { maxSectors?: number } = {},
): TacticalLayout {
  const maxSectors = options.maxSectors ?? 12;
  const rawModules = [...(map?.modules ?? [])]
    .filter((m) => m && m.path)
    .sort(
      (a, b) =>
        (b.symbolCount ?? 0) - (a.symbolCount ?? 0) ||
        (b.fileCount ?? 0) - (a.fileCount ?? 0) ||
        a.path.localeCompare(b.path),
    )
    .slice(0, maxSectors);
  const cols = Math.max(1, Math.min(4, Math.ceil(Math.sqrt(rawModules.length || 1))));
  const originY = 150;
  const sectors: TacticalSector[] = rawModules.map((m, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    return {
      id: `sector:${m.path}`,
      path: m.path,
      label: m.label || m.path,
      fileCount: m.fileCount ?? 0,
      symbolCount: m.symbolCount ?? 0,
      dependents: m.dependents ?? 0,
      x: 24 + col * (SECTOR_W + SECTOR_GAP_X),
      y: originY + row * (SECTOR_H + SECTOR_GAP_Y),
      width: SECTOR_W,
      height: SECTOR_H,
      heat: "nominal",
      unitIds: [],
      conflictIds: [],
    };
  });
  const gridW = cols * SECTOR_W + (cols - 1) * SECTOR_GAP_X;
  const command: TacticalCommandNode = {
    id: COMMAND_ID,
    label: "HUMAN COMMAND · OVERLORD",
    x: 24 + Math.max(0, (gridW - COMMAND_W) / 2),
    y: 24,
    width: COMMAND_W,
    height: COMMAND_H,
  };

  const unitPositions = new Map<string, TacticalUnitNode>();
  const perSectorCount = new Map<string, number>();
  const units: TacticalUnitNode[] = [];
  for (const unit of mission?.units ?? []) {
    const sector = sectorForUnit(unit, sectors);
    let x: number;
    let y: number;
    if (sector) {
      const idx = perSectorCount.get(sector.id) ?? 0;
      perSectorCount.set(sector.id, idx + 1);
      const colsInSector = sector.width >= UNIT_W * 2 + 16 ? 2 : 1;
      const col = idx % colsInSector;
      const row = Math.floor(idx / colsInSector);
      x = sector.x + 12 + col * (UNIT_W - 40);
      y = sector.y + SECTOR_H - 10 + row * (UNIT_H + 10);
      sector.unitIds.push(unit.id);
    } else {
      const idx = units.length;
      x = command.x + 24 + (idx % 4) * (UNIT_W + 14);
      y = command.y + 100 + Math.floor(idx / 4) * (UNIT_H + 12);
    }
    const pos: TacticalUnitNode = {
      id: `unit:${unit.id}`,
      unitId: unit.id,
      callsign: unit.callsign,
      role: unit.role,
      status: unit.status,
      gate: unit.gate,
      sectorId: sector?.id ?? null,
      x,
      y,
      width: UNIT_W,
      height: UNIT_H,
    };
    units.push(pos);
    unitPositions.set(unit.id, pos);
  }

  // Sector heat + conflict markers.
  for (const sector of sectors) {
    const sectorUnits = (mission?.units ?? []).filter((u) => sector.unitIds.includes(u.id));
    const sectorConflicts = (mission?.conflicts ?? []).filter((c) => conflictMatchesSector(c, sector));
    sector.conflictIds = sectorConflicts.map((c) => c.id);
    if (sectorConflicts.some((c) => c.severity === "red") || sectorUnits.some((u) => u.gate === "red")) {
      sector.heat = "red";
    } else if (
      sectorConflicts.length > 0 ||
      sectorUnits.some((u) => u.gate === "amber")
    ) {
      sector.heat = "amber";
    } else if (sectorUnits.some((u) => ["engaged", "verifying"].includes(u.status))) {
      sector.heat = "active";
    }
  }

  // Links: command → planner/engineer/verifier orders; recon → command intel;
  // engineer → verifier handoff; conflict pairs in red/amber.
  const links: TacticalLink[] = [];
  const missionUnits = mission?.units ?? [];
  const planners = missionUnits.filter((u) => u.role === "planner");
  const engineers = missionUnits.filter((u) => u.role === "engineer");
  const hqSource = planners.length > 0 ? `unit:${planners[0].id}` : COMMAND_ID;
  for (const u of missionUnits) {
    if (u.role === "recon") {
      links.push({
        id: `link:intel:${u.id}`,
        source: `unit:${u.id}`,
        target: hqSource,
        kind: "intel",
        label: "intel",
      });
    } else if (u.role === "planner") {
      if (hqSource !== `unit:${u.id}`) {
        links.push({
          id: `link:order:${u.id}`,
          source: COMMAND_ID,
          target: `unit:${u.id}`,
          kind: "order",
          label: "orders",
        });
      }
    } else if (u.role === "engineer") {
      links.push({
        id: `link:order:${u.id}`,
        source: hqSource,
        target: `unit:${u.id}`,
        kind: "order",
        label: "orders",
      });
    } else if (u.role === "verifier") {
      if (engineers.length > 0) {
        for (const e of engineers) {
          links.push({
            id: `link:verify:${e.id}:${u.id}`,
            source: `unit:${e.id}`,
            target: `unit:${u.id}`,
            kind: "verify",
            label: "verify",
          });
        }
      } else {
        links.push({
          id: `link:order:${u.id}`,
          source: hqSource,
          target: `unit:${u.id}`,
          kind: "order",
          label: "verify",
        });
      }
    }
  }
  for (const conflict of mission?.conflicts ?? []) {
    if ((conflict.unitIds ?? []).length >= 2) {
      const [a, b] = conflict.unitIds;
      if (unitPositions.has(a) && unitPositions.has(b)) {
        links.push({
          id: `link:conflict:${conflict.id}`,
          source: `unit:${a}`,
          target: `unit:${b}`,
          kind: "conflict",
          label: conflict.kind === "file_overlap" ? "file conflict" : "sector overlap",
          severity: conflict.severity,
        });
      }
    }
  }

  let maxX = command.x + command.width + 24;
  let maxY = command.y + command.height + 24;
  for (const s of sectors) {
    maxX = Math.max(maxX, s.x + s.width + 24);
    maxY = Math.max(maxY, s.y + s.height + 24);
  }
  for (const u of units) {
    maxX = Math.max(maxX, u.x + u.width + 24);
    maxY = Math.max(maxY, u.y + u.height + 24);
  }
  return {
    command,
    sectors,
    units,
    links,
    width: Math.max(640, maxX),
    height: Math.max(360, maxY),
  };
}
