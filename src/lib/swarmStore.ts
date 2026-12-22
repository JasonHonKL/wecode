// Module-level store for Military C2 swarm missions + live `swarm:event` listener.

import { useSyncExternalStore } from "react";
import { errMsg } from "./format";
import {
  allStopSwarm,
  createSwarmMission,
  getSwarmStore,
  onSwarmEvent,
  refreshSwarmMission,
  setSwarmMissionStatus,
  setSwarmUnitSector,
} from "./ipc";
import { activeMission, mergeSwarmPayload } from "./swarm";
import type { SwarmMission, SwarmStore } from "../types/wire";

export interface SwarmSnapshot {
  store: SwarmStore;
  loading: boolean;
  loaded: boolean;
  refreshing: boolean;
  error: string | null;
}

const EMPTY: SwarmSnapshot = {
  store: { missions: [], activeMissionId: null },
  loading: false,
  loaded: false,
  refreshing: false,
  error: null,
};

let snapshot: SwarmSnapshot = EMPTY;
const listeners = new Set<() => void>();
let listenerStarted = false;
let refreshSeq = 0;
let refreshInFlight: Promise<void> | null = null;

function emit(): void {
  for (const listener of [...listeners]) listener();
}

function setSnapshot(next: SwarmSnapshot): void {
  snapshot = next;
  emit();
}

function ensureSwarmListener(): void {
  if (listenerStarted || typeof window === "undefined") return;
  listenerStarted = true;
  onSwarmEvent((payload) => {
    if (!payload?.mission?.id) return;
    const nextStore = mergeSwarmPayload(snapshot.store, payload);
    setSnapshot({ ...snapshot, store: nextStore, loaded: true, error: null });
  }).catch(() => {
    listenerStarted = false;
  });
}

export function subscribeSwarm(listener: () => void): () => void {
  ensureSwarmListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSwarmSnapshot(): SwarmSnapshot {
  return snapshot;
}

export function useSwarmStore(): SwarmSnapshot {
  return useSyncExternalStore(subscribeSwarm, getSwarmSnapshot, getSwarmSnapshot);
}

export function useActiveSwarmMission(): SwarmMission | null {
  return useSyncExternalStore(
    subscribeSwarm,
    () => activeMission(snapshot.store),
    () => activeMission(snapshot.store),
  );
}

export function resetSwarmStore(): void {
  snapshot = EMPTY;
  emit();
}

export function refreshSwarm(): Promise<void> {
  ensureSwarmListener();
  if (refreshInFlight) return refreshInFlight;
  const seq = ++refreshSeq;
  setSnapshot({ ...snapshot, loading: !snapshot.loaded, refreshing: true, error: null });
  refreshInFlight = (async () => {
    try {
      const store = await getSwarmStore();
      if (seq !== refreshSeq) return;
      setSnapshot({
        store: store && Array.isArray(store.missions) ? store : EMPTY.store,
        loading: false,
        loaded: true,
        refreshing: false,
        error: null,
      });
    } catch (e) {
      if (seq !== refreshSeq) return;
      setSnapshot({ ...snapshot, loading: false, loaded: true, refreshing: false, error: errMsg(e) });
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

function applyPayloadToSnapshot(payload: { mission: SwarmMission }): void {
  if (!payload?.mission?.id) return;
  setSnapshot({
    ...snapshot,
    store: mergeSwarmPayload(snapshot.store, payload as never),
    loaded: true,
    error: null,
  });
}

export async function createSwarmMissionAction(
  objective: string,
  title?: string | null,
): Promise<SwarmMission> {
  ensureSwarmListener();
  const payload = await createSwarmMission(objective, title);
  applyPayloadToSnapshot(payload);
  return payload.mission;
}

export async function setSwarmMissionStatusAction(
  missionId: string,
  status: string,
): Promise<SwarmMission> {
  const payload = await setSwarmMissionStatus(missionId, status);
  applyPayloadToSnapshot(payload);
  return payload.mission;
}

export async function refreshSwarmMissionAction(missionId: string): Promise<SwarmMission> {
  const payload = await refreshSwarmMission(missionId);
  applyPayloadToSnapshot(payload);
  return payload.mission;
}

export async function setSwarmUnitSectorAction(
  missionId: string,
  unitId: string,
  sectorPaths: string[],
): Promise<SwarmMission> {
  const payload = await setSwarmUnitSector(missionId, unitId, sectorPaths);
  applyPayloadToSnapshot(payload);
  return payload.mission;
}

export async function allStopSwarmAction(missionId: string): Promise<SwarmMission> {
  const payload = await allStopSwarm(missionId);
  applyPayloadToSnapshot(payload);
  return payload.mission;
}

export function selectSwarmMission(missionId: string): void {
  if (!snapshot.store.missions.some((m) => m.id === missionId)) return;
  setSnapshot({ ...snapshot, store: { ...snapshot.store, activeMissionId: missionId } });
}
