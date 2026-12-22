//! Military-style C2 agent swarm state: missions, unit roles, sector ownership,
//! conflict detection, Rules of Engagement gates and a persisted mission timeline.
//!
//! State lives in `<project_db>.swarm.json` alongside the existing `.agents.json`
//! and `.rules.json` sidecars. All mutations are serialized via an internal mutex
//! and written atomically (temp file + rename).

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::agents::{AgentEvent, AgentRun};
use crate::rules::ReviewValidation;
use crate::worktree::{ReviewOverviewPayload, ReviewRiskAssessment, WorktreeChangedFile};

pub const ROLE_PLANNER: &str = "planner";
pub const ROLE_RECON: &str = "recon";
pub const ROLE_ENGINEER: &str = "engineer";
pub const ROLE_VERIFIER: &str = "verifier";

pub const GATE_GREEN: &str = "green";
pub const GATE_AMBER: &str = "amber";
pub const GATE_RED: &str = "red";

const MAX_MISSIONS: usize = 20;
const MAX_EVENTS_PER_MISSION: usize = 400;
const MAX_UNITS_PER_MISSION: usize = 32;
const MAX_CHECKPOINTS_PER_MISSION: usize = 12;
const MAX_CHECKPOINTS_TOTAL: usize = 60;
const MAX_SECTORS_PER_UNIT: usize = 32;
const MAX_TITLE_CHARS: usize = 140;
const MAX_OBJECTIVE_CHARS: usize = 2_000;
const MAX_MESSAGE_CHARS: usize = 500;

static ID_COUNTER: AtomicU64 = AtomicU64::new(0);

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn new_id(prefix: &str) -> String {
    let n = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}_{}_{}", now_ms().max(0), n)
}

fn cap_chars(s: &str, max: usize) -> String {
    let trimmed = s.trim();
    if trimmed.chars().count() <= max {
        trimmed.to_string()
    } else {
        let mut out: String = trimmed.chars().take(max.saturating_sub(1)).collect();
        out.push('…');
        out
    }
}

fn fnv1a_hex(input: &str) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in input.as_bytes() {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

/* ---------------------------------- Wire models ---------------------------------- */

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmUnit {
    pub id: String,
    pub mission_id: String,
    pub callsign: String,
    /// `planner` | `recon` | `engineer` | `verifier`
    pub role: String,
    pub agent: String,
    #[serde(default)]
    pub model: Option<String>,
    pub title: String,
    pub prompt: String,
    /// `idle` | `engaged` | `verifying` | `awaiting_signoff` | `complete` | `failed` | `stopped`
    pub status: String,
    /// `idle` | `recon` | `deployed` | `verifying` | `awaiting_signoff` | `complete`
    pub phase: String,
    pub worktree_path: String,
    pub branch: String,
    #[serde(default)]
    pub run_id: Option<String>,
    /// Assigned module/path ownership (normalized project-relative prefixes).
    #[serde(default)]
    pub sector_paths: Vec<String>,
    #[serde(default)]
    pub changed_files: Vec<String>,
    /// Changed symbols (`file::qualifiedName`) currently owned by this unit.
    #[serde(default)]
    pub changed_symbols: Vec<String>,
    /// Rules of Engagement gate: `green` | `amber` | `red`.
    pub gate: String,
    #[serde(default)]
    pub gate_reason: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub last_activity: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmConflict {
    pub id: String,
    /// `file_overlap` | `sector_overlap`
    pub kind: String,
    /// `amber` | `red`
    pub severity: String,
    pub unit_ids: Vec<String>,
    pub paths: Vec<String>,
    pub message: String,
    pub detected_at: i64,
    /// Human-readable symbol names involved (for `symbol_overlap` / `call_coupled`).
    #[serde(default)]
    pub symbols: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmEvent {
    pub id: String,
    pub mission_id: String,
    pub ts: i64,
    /// `mission` | `order` | `deploy` | `intel` | `status` | `verification` |
    /// `gate` | `conflict` | `signoff` | `stop` | `complete`
    pub kind: String,
    #[serde(default)]
    pub callsign: Option<String>,
    #[serde(default)]
    pub unit_id: Option<String>,
    pub message: String,
    #[serde(default)]
    pub gate: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmMission {
    pub id: String,
    pub title: String,
    pub objective: String,
    /// `planning` | `active` | `paused` | `hold` | `complete` | `aborted`
    pub status: String,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub units: Vec<SwarmUnit>,
    #[serde(default)]
    pub conflicts: Vec<SwarmConflict>,
    #[serde(default)]
    pub events: Vec<SwarmEvent>,
    /// DEFCON-style alert level: 1 = highest alert, 5 = nominal.
    #[serde(default = "default_alert_level")]
    pub alert_level: u8,
}

fn default_alert_level() -> u8 {
    5
}

/// One persisted replay snapshot: changed files, symbol diffs, risk and validation output.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmCheckpoint {
    pub id: String,
    pub mission_id: String,
    #[serde(default)]
    pub unit_id: Option<String>,
    #[serde(default)]
    pub callsign: Option<String>,
    pub ts: i64,
    pub label: String,
    pub worktree_path: String,
    pub branch: String,
    #[serde(default)]
    pub run_status: Option<String>,
    #[serde(default)]
    pub gate: Option<String>,
    #[serde(default)]
    pub files: Vec<WorktreeChangedFile>,
    #[serde(default)]
    pub symbols: Vec<wecode_core::SymbolChange>,
    #[serde(default)]
    pub risk: Vec<ReviewRiskAssessment>,
    #[serde(default)]
    pub validation: Option<ReviewValidation>,
    #[serde(default)]
    pub changed_symbols: Vec<String>,
    #[serde(default)]
    pub conflicts: Vec<SwarmConflict>,
}

/// Rich snapshot data captured for a unit during a mission patrol.
#[derive(Clone, Debug, Default)]
pub struct SwarmSnapshotData {
    pub symbols: Vec<wecode_core::SymbolChange>,
    pub risk: Vec<ReviewRiskAssessment>,
    pub validation: Option<ReviewValidation>,
    pub edges: Vec<wecode_core::EdgeInfo>,
}

/// Patrol input per worker run: lightweight changed files plus an optional rich snapshot.
#[derive(Clone, Debug, Default)]
pub struct SwarmReviewInput {
    pub files: Vec<WorktreeChangedFile>,
    pub snapshot: Option<SwarmSnapshotData>,
}

impl SwarmReviewInput {
    pub fn from_overview(overview: ReviewOverviewPayload, validation: Option<ReviewValidation>) -> Self {
        let files = overview.files.clone();
        Self {
            files,
            snapshot: Some(SwarmSnapshotData {
                symbols: overview.symbols,
                risk: overview.risk,
                validation,
                edges: overview.edges,
            }),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmStore {
    #[serde(default)]
    pub missions: Vec<SwarmMission>,
    #[serde(default)]
    pub active_mission_id: Option<String>,
    #[serde(default)]
    pub checkpoints: Vec<SwarmCheckpoint>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmEventPayload {
    pub mission: SwarmMission,
    #[serde(default)]
    pub event: Option<SwarmEvent>,
}

/* ---------------------------------- Persistence ---------------------------------- */

static SWARM_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn lock() -> MutexGuard<'static, ()> {
    SWARM_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// Path of the swarm sidecar persisted next to `db_path`.
pub fn swarm_path_for_db(db_path: &Path) -> PathBuf {
    let mut os = db_path.as_os_str().to_os_string();
    os.push(".swarm.json");
    PathBuf::from(os)
}

/// Load the swarm store, tolerating a missing or malformed file.
pub fn load_store(db_path: &Path) -> SwarmStore {
    let path = swarm_path_for_db(db_path);
    let Ok(raw) = fs::read_to_string(&path) else {
        return SwarmStore::default();
    };
    let mut store = serde_json::from_str::<SwarmStore>(&raw).unwrap_or_default();
    normalize_store(&mut store);
    store
}

/// Persist the swarm store atomically.
pub fn save_store(db_path: &Path, store: &SwarmStore) -> Result<(), String> {
    let path = swarm_path_for_db(db_path);
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create swarm state directory: {e}"))?;
        }
    }
    let raw = serde_json::to_string_pretty(store)
        .map_err(|e| format!("Failed to serialize swarm state: {e}"))?;
    let tmp = path.with_extension(format!("swarm.tmp-{}", std::process::id()));
    fs::write(&tmp, raw).map_err(|e| format!("Failed to write swarm state: {e}"))?;
    fs::rename(&tmp, &path).map_err(|e| format!("Failed to finalize swarm state: {e}"))?;
    Ok(())
}

/// Run a read-modify-write transaction against the persisted swarm store.
pub fn with_store_mut<T>(
    db_path: &Path,
    f: impl FnOnce(&mut SwarmStore) -> Result<T, String>,
) -> Result<T, String> {
    let _guard = lock();
    let mut store = load_store(db_path);
    let out = f(&mut store)?;
    normalize_store(&mut store);
    save_store(db_path, &store)?;
    Ok(out)
}

fn normalize_sector(path: &str) -> Option<String> {
    let cleaned = path.trim().replace('\\', "/");
    let cleaned = cleaned.trim_start_matches("./").trim_end_matches('/');
    if cleaned.is_empty() || cleaned.starts_with('/') || cleaned.contains("..") {
        return None;
    }
    Some(cleaned.to_string())
}

fn normalize_store(store: &mut SwarmStore) {
    store.missions.truncate(MAX_MISSIONS);
    if let Some(active) = &store.active_mission_id {
        if !store.missions.iter().any(|m| &m.id == active) {
            store.active_mission_id = store.missions.first().map(|m| m.id.clone());
        }
    } else {
        store.active_mission_id = store.missions.first().map(|m| m.id.clone());
    }
    for mission in &mut store.missions {
        mission.units.truncate(MAX_UNITS_PER_MISSION);
        if mission.events.len() > MAX_EVENTS_PER_MISSION {
            let keep = mission
                .events
                .split_off(mission.events.len() - MAX_EVENTS_PER_MISSION);
            mission.events = keep;
        }
        update_alert_level(mission);
    }
    let mission_ids: BTreeSet<String> = store.missions.iter().map(|m| m.id.clone()).collect();
    let mut kept_rev: Vec<SwarmCheckpoint> = Vec::new();
    let mut per_mission: BTreeMap<String, usize> = BTreeMap::new();
    for checkpoint in store.checkpoints.drain(..).rev() {
        if !mission_ids.contains(&checkpoint.mission_id) {
            continue;
        }
        let count = per_mission.entry(checkpoint.mission_id.clone()).or_insert(0);
        if *count < MAX_CHECKPOINTS_PER_MISSION {
            *count += 1;
            kept_rev.push(checkpoint);
        }
    }
    kept_rev.truncate(MAX_CHECKPOINTS_TOTAL);
    kept_rev.reverse();
    store.checkpoints = kept_rev;
}

/* ---------------------------------- Helpers ---------------------------------- */

pub fn role_valid(role: &str) -> bool {
    matches!(
        role,
        ROLE_PLANNER | ROLE_RECON | ROLE_ENGINEER | ROLE_VERIFIER
    )
}

fn normalize_role(role: &str) -> Result<String, String> {
    let role = role.trim().to_ascii_lowercase();
    if role.is_empty() {
        return Ok(ROLE_ENGINEER.to_string());
    }
    if role_valid(&role) {
        Ok(role)
    } else {
        Err(format!(
            "Invalid unit role `{role}` (expected planner, recon, engineer or verifier)"
        ))
    }
}

pub fn default_callsign(role: &str, existing: &[SwarmUnit]) -> String {
    match role {
        ROLE_PLANNER => {
            if existing.iter().any(|u| u.role == ROLE_PLANNER) {
                format!(
                    "OVERLORD-{}",
                    existing.iter().filter(|u| u.role == ROLE_PLANNER).count() + 1
                )
            } else {
                "OVERLORD".to_string()
            }
        }
        ROLE_RECON => format!(
            "SCOUT-{}",
            existing.iter().filter(|u| u.role == ROLE_RECON).count() + 1
        ),
        ROLE_VERIFIER => {
            if existing.iter().any(|u| u.role == ROLE_VERIFIER) {
                format!(
                    "SENTINEL-{}",
                    existing.iter().filter(|u| u.role == ROLE_VERIFIER).count() + 1
                )
            } else {
                "SENTINEL".to_string()
            }
        }
        _ => {
            const GREEK: &[&str] = &[
                "ALPHA", "BETA", "GAMMA", "DELTA", "ECHO", "FOXTROT", "GOLF", "HOTEL", "INDIA",
                "JULIET", "KILO", "LIMA", "MIKE", "NOVEMBER", "OSCAR", "PAPA", "QUEBEC", "ROMEO",
                "SIERRA", "TANGO", "UNIFORM", "VICTOR", "WHISKEY", "XRAY", "YANKEE", "ZULU",
            ];
            let idx = existing.iter().filter(|u| u.role == ROLE_ENGINEER).count();
            let name = GREEK.get(idx).copied().unwrap_or("UNIT");
            if idx >= GREEK.len() {
                format!("ENG-{}-{}", name, idx + 1)
            } else {
                format!("ENG-{name}")
            }
        }
    }
}

fn find_mission_mut<'a>(
    store: &'a mut SwarmStore,
    mission_id: &str,
) -> Result<&'a mut SwarmMission, String> {
    store
        .missions
        .iter_mut()
        .find(|m| m.id == mission_id)
        .ok_or_else(|| format!("Mission not found: {mission_id}"))
}

fn append_event(
    mission: &mut SwarmMission,
    kind: &str,
    callsign: Option<String>,
    unit_id: Option<String>,
    message: String,
    gate: Option<String>,
    meta: Option<Value>,
) -> SwarmEvent {
    let ts = now_ms();
    let event = SwarmEvent {
        id: new_id("evt"),
        mission_id: mission.id.clone(),
        ts,
        kind: kind.to_string(),
        callsign,
        unit_id,
        message: cap_chars(&message, MAX_MESSAGE_CHARS),
        gate,
        meta,
    };
    mission.events.push(event.clone());
    mission.updated_at = ts;
    event
}

fn unit_status_from_run(status: &str, role: &str) -> (String, String) {
    match status {
        "running" => {
            let phase = match role {
                ROLE_RECON => "recon",
                ROLE_VERIFIER => "verifying",
                _ => "deployed",
            };
            ("engaged".to_string(), phase.to_string())
        }
        "queued" => ("idle".to_string(), "idle".to_string()),
        "succeeded" => {
            let phase = if matches!(role, ROLE_RECON | ROLE_PLANNER) {
                "complete"
            } else {
                "awaiting_signoff"
            };
            (
                if phase == "complete" {
                    "complete".to_string()
                } else {
                    "awaiting_signoff".to_string()
                },
                phase.to_string(),
            )
        }
        "failed" => ("failed".to_string(), "awaiting_signoff".to_string()),
        "cancelled" => ("stopped".to_string(), "idle".to_string()),
        _ => ("idle".to_string(), "idle".to_string()),
    }
}

pub fn compute_alert_level(mission: &SwarmMission) -> u8 {
    if matches!(mission.status.as_str(), "hold" | "aborted") {
        return 1;
    }
    if mission.conflicts.iter().any(|c| c.severity == GATE_RED)
        || mission
            .units
            .iter()
            .any(|u| u.gate == GATE_RED || u.status == "failed")
    {
        return 2;
    }
    if !mission.conflicts.is_empty() || mission.units.iter().any(|u| u.gate == GATE_AMBER) {
        return 3;
    }
    if mission
        .units
        .iter()
        .any(|u| matches!(u.status.as_str(), "engaged" | "verifying"))
    {
        return 4;
    }
    5
}

pub fn update_alert_level(mission: &mut SwarmMission) {
    mission.alert_level = compute_alert_level(mission);
}

/* ---------------------------------- Missions ---------------------------------- */

/// Create and activate a mission.
pub fn create_mission_in_store(
    store: &mut SwarmStore,
    title: Option<&str>,
    objective: &str,
) -> Result<SwarmMission, String> {
    let objective = objective.trim();
    if objective.is_empty() {
        return Err("Mission objective is required".to_string());
    }
    let derived_title = cap_chars(objective.lines().next().unwrap_or(objective), 48);
    let title = title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| cap_chars(s, MAX_TITLE_CHARS))
        .unwrap_or(derived_title);
    let now = now_ms();
    let mission_id = new_id("mission");
    let mut mission = SwarmMission {
        id: mission_id.clone(),
        title: title.clone(),
        objective: cap_chars(objective, MAX_OBJECTIVE_CHARS),
        status: "active".to_string(),
        created_at: now,
        updated_at: now,
        units: Vec::new(),
        conflicts: Vec::new(),
        events: Vec::new(),
        alert_level: 5,
    };
    append_event(
        &mut mission,
        "mission",
        None,
        None,
        format!("Mission launched: {title}"),
        None,
        None,
    );
    update_alert_level(&mut mission);
    store.missions.insert(0, mission.clone());
    store.active_mission_id = Some(mission_id);
    normalize_store(store);
    let stored = store
        .missions
        .iter()
        .find(|m| m.id == mission.id)
        .cloned()
        .unwrap_or(mission);
    Ok(stored)
}

pub fn set_mission_status_in_store(
    store: &mut SwarmStore,
    mission_id: &str,
    status: &str,
) -> Result<(SwarmMission, SwarmEvent), String> {
    let status = status.trim().to_ascii_lowercase();
    if !matches!(
        status.as_str(),
        "planning" | "active" | "paused" | "hold" | "complete" | "aborted"
    ) {
        return Err(format!("Invalid mission status: {status}"));
    }
    let mission = find_mission_mut(store, mission_id)?;
    mission.status = status.clone();
    let gate = match status.as_str() {
        "hold" | "aborted" => Some(GATE_RED.to_string()),
        "paused" => Some(GATE_AMBER.to_string()),
        _ => None,
    };
    let (kind, message) = match status.as_str() {
        "active" => ("mission", "Mission resumed"),
        "paused" => ("gate", "Mission paused"),
        "hold" => ("gate", "Mission on HOLD — human authorization required"),
        "complete" => ("complete", "Mission marked complete"),
        "aborted" => ("stop", "Mission aborted"),
        _ => ("mission", "Mission planning"),
    };
    let event = append_event(mission, kind, None, None, message.to_string(), gate, None);
    update_alert_level(mission);
    Ok((mission.clone(), event))
}

/* ---------------------------------- Units ---------------------------------- */

/// Register a swarm unit linked to a worker run.
pub fn register_unit_in_store(
    store: &mut SwarmStore,
    mission_id: &str,
    run: &AgentRun,
    role: &str,
    callsign: Option<&str>,
    sector_paths: &[String],
) -> Result<(SwarmUnit, SwarmEventPayload), String> {
    let role = normalize_role(role)?;
    let mission = find_mission_mut(store, mission_id)?;
    if let Some(existing) = mission
        .units
        .iter()
        .find(|u| u.run_id.as_deref() == Some(run.id.as_str()))
    {
        return Err(format!(
            "Run {} is already assigned to {}",
            run.id, existing.callsign
        ));
    }
    let callsign = callsign
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| cap_chars(&s.to_ascii_uppercase(), 32))
        .unwrap_or_else(|| default_callsign(&role, &mission.units));
    let mut sectors: Vec<String> = sector_paths
        .iter()
        .filter_map(|p| normalize_sector(p))
        .collect();
    sectors.sort();
    sectors.dedup();
    sectors.truncate(MAX_SECTORS_PER_UNIT);
    let now = now_ms();
    let (status, phase) = unit_status_from_run(&run.status, &role);
    let gate = if status == "failed" {
        GATE_RED
    } else {
        GATE_GREEN
    };
    let unit = SwarmUnit {
        id: new_id("unit"),
        mission_id: mission_id.to_string(),
        callsign: callsign.clone(),
        role: role.clone(),
        agent: run.agent.clone(),
        model: run.model.clone(),
        title: run.title.clone(),
        prompt: run.prompt.clone(),
        status,
        phase,
        worktree_path: run.worktree_path.clone(),
        branch: run.branch.clone(),
        run_id: Some(run.id.clone()),
        sector_paths: sectors.clone(),
        changed_files: Vec::new(),
        changed_symbols: Vec::new(),
        gate: gate.to_string(),
        gate_reason: if gate == GATE_RED {
            run.error.clone()
        } else {
            None
        },
        created_at: run.created_at.max(now).min(now),
        updated_at: now,
        last_activity: Some(format!("Deployed: {}", run.title)),
    };
    mission.units.push(unit.clone());
    let message = if sectors.is_empty() {
        format!("OVERLORD → {callsign}: deploy `{}`", run.title)
    } else {
        format!(
            "OVERLORD → {callsign}: deploy `{}` · Sector: {}",
            run.title,
            sectors.join(", ")
        )
    };
    let event = append_event(
        mission,
        "deploy",
        Some(callsign),
        Some(unit.id.clone()),
        message,
        Some(gate.to_string()),
        Some(serde_json::json!({
            "runId": run.id,
            "role": role,
            "branch": run.branch,
            "sectorPaths": sectors,
        })),
    );
    update_alert_level(mission);
    let mission_clone = mission.clone();
    // Re-borrow mission event was moved into mission.events; clone last matching event id.
    let stored_event = mission_clone
        .events
        .iter()
        .find(|e| e.id == event.id)
        .cloned()
        .unwrap_or(event);
    Ok((
        unit,
        SwarmEventPayload {
            mission: mission_clone,
            event: Some(stored_event),
        },
    ))
}

/// Apply a worker `AgentEvent` to whichever mission unit owns that run.
/// Returns `None` when the run is not part of any swarm mission (or is a chunk).
pub fn handle_agent_event_in_store(
    store: &mut SwarmStore,
    ev: &AgentEvent,
) -> Option<SwarmEventPayload> {
    if ev.event_type == "chunk" {
        return None;
    }
    let mission = store.missions.iter_mut().find(|m| {
        m.units
            .iter()
            .any(|u| u.run_id.as_deref() == Some(ev.run_id.as_str()))
    })?;
    let unit_index = mission
        .units
        .iter()
        .position(|u| u.run_id.as_deref() == Some(ev.run_id.as_str()))?;
    let now = now_ms();
    let mut event_kind = "status";
    let mut gate: Option<String> = None;
    let (callsign, unit_id, message) = {
        let unit = &mut mission.units[unit_index];
        unit.updated_at = now;
        match ev.event_type.as_str() {
            "status" => {
                if unit.status != "failed" && unit.status != "stopped" {
                    let (status, phase) = unit_status_from_run("running", &unit.role);
                    unit.status = status;
                    unit.phase = phase;
                }
                unit.last_activity = ev.message.clone();
                let msg = ev
                    .message
                    .clone()
                    .unwrap_or_else(|| format!("{} is working", unit.title));
                (Some(unit.callsign.clone()), Some(unit.id.clone()), msg)
            }
            "done" => {
                let run_status = ev
                    .run
                    .as_ref()
                    .map(|r| r.status.as_str())
                    .unwrap_or("succeeded");
                let (status, phase) = unit_status_from_run(run_status, &unit.role);
                unit.status = status.clone();
                unit.phase = phase;
                if run_status == "succeeded" {
                    event_kind = if unit.role == ROLE_VERIFIER {
                        "verification"
                    } else {
                        "signoff"
                    };
                    if unit.phase == "awaiting_signoff" {
                        unit.gate = GATE_RED.to_string();
                        unit.gate_reason = Some("Human sign-off required before merge".to_string());
                        gate = Some(GATE_RED.to_string());
                        unit.last_activity = Some("Awaiting human sign-off".to_string());
                        (
                            Some(unit.callsign.clone()),
                            Some(unit.id.clone()),
                            format!(
                                "{}: work complete — awaiting Human Commander sign-off",
                                unit.callsign
                            ),
                        )
                    } else {
                        unit.gate = GATE_GREEN.to_string();
                        unit.gate_reason = None;
                        gate = Some(GATE_GREEN.to_string());
                        unit.last_activity = Some("Complete".to_string());
                        (
                            Some(unit.callsign.clone()),
                            Some(unit.id.clone()),
                            format!("{}: complete", unit.callsign),
                        )
                    }
                } else if run_status == "cancelled" {
                    event_kind = "stop";
                    unit.gate = GATE_AMBER.to_string();
                    unit.gate_reason = Some("Stopped".to_string());
                    gate = Some(GATE_AMBER.to_string());
                    unit.last_activity = Some("Stopped".to_string());
                    (
                        Some(unit.callsign.clone()),
                        Some(unit.id.clone()),
                        format!("{}: stopped", unit.callsign),
                    )
                } else {
                    event_kind = "gate";
                    unit.gate = GATE_RED.to_string();
                    unit.gate_reason = ev.run.as_ref().and_then(|r| r.error.clone());
                    gate = Some(GATE_RED.to_string());
                    unit.last_activity = Some("Failed".to_string());
                    (
                        Some(unit.callsign.clone()),
                        Some(unit.id.clone()),
                        format!(
                            "{}: failed{}",
                            unit.callsign,
                            unit.gate_reason
                                .as_ref()
                                .map(|r| format!(" — {r}"))
                                .unwrap_or_default()
                        ),
                    )
                }
            }
            "error" => {
                event_kind = "gate";
                unit.status = "failed".to_string();
                unit.gate = GATE_RED.to_string();
                unit.gate_reason = ev.message.clone();
                gate = Some(GATE_RED.to_string());
                unit.last_activity = ev.message.clone();
                (
                    Some(unit.callsign.clone()),
                    Some(unit.id.clone()),
                    format!(
                        "{}: {}",
                        unit.callsign,
                        ev.message
                            .clone()
                            .unwrap_or_else(|| "Run failed".to_string())
                    ),
                )
            }
            _ => return None,
        }
    };
    let event = append_event(
        mission,
        event_kind,
        callsign,
        unit_id,
        message,
        gate,
        ev.run.as_ref().map(|r| {
            serde_json::json!({
                "runId": r.id,
                "status": r.status,
                "exitCode": r.exit_code,
            })
        }),
    );
    update_alert_level(mission);
    Some(SwarmEventPayload {
        mission: mission.clone(),
        event: Some(event),
    })
}

fn symbol_key(node: &wecode_core::NodeRef) -> String {
    format!("{}::{}", node.file_path, node.qualified_name)
}

fn symbol_display(key: &str) -> String {
    match key.split_once("::") {
        Some((file, qname)) => format!("{qname} ({file})"),
        None => key.to_string(),
    }
}

#[allow(clippy::too_many_arguments)]
fn build_conflict(
    existing: &BTreeMap<String, i64>,
    key: &str,
    kind: &str,
    severity: &str,
    unit_ids: Vec<String>,
    paths: Vec<String>,
    symbols: Vec<String>,
    message: String,
    now: i64,
) -> SwarmConflict {
    let id = format!("conflict_{}", fnv1a_hex(&format!("{kind}:{key}")));
    SwarmConflict {
        detected_at: existing.get(&id).copied().unwrap_or(now),
        id,
        kind: kind.to_string(),
        severity: severity.to_string(),
        unit_ids,
        paths,
        message,
        symbols,
    }
}

/// Pure conflict detection from file/sector/symbol ownership and cross-unit call edges.
/// `inputs` supplies per-run review snapshots (symbols + edges) when available.
pub fn detect_conflicts(
    mission: &SwarmMission,
    inputs: &BTreeMap<String, SwarmReviewInput>,
) -> Vec<SwarmConflict> {
    let now = now_ms();
    let existing: BTreeMap<String, i64> = mission
        .conflicts
        .iter()
        .map(|c| (c.id.clone(), c.detected_at))
        .collect();
    let active: Vec<&SwarmUnit> = mission
        .units
        .iter()
        .filter(|u| !matches!(u.status.as_str(), "stopped" | "cancelled"))
        .collect();
    let mut out: Vec<SwarmConflict> = Vec::new();
    for i in 0..active.len() {
        for j in (i + 1)..active.len() {
            let a = active[i];
            let b = active[j];
            let mut unit_ids = vec![a.id.clone(), b.id.clone()];
            unit_ids.sort();
            // Symbol overlap (red): both units modify the same changed symbol.
            let symbols_a: BTreeSet<&str> = a.changed_symbols.iter().map(String::as_str).collect();
            let symbols_b: BTreeSet<&str> = b.changed_symbols.iter().map(String::as_str).collect();
            let mut symbol_overlap: Vec<String> = symbols_a
                .intersection(&symbols_b)
                .map(|s| s.to_string())
                .collect();
            symbol_overlap.sort();
            if !symbol_overlap.is_empty() {
                let displays: Vec<String> = symbol_overlap.iter().map(|s| symbol_display(s)).collect();
                out.push(build_conflict(
                    &existing,
                    &format!("{}:{}", unit_ids.join(":"), symbol_overlap.join("|")),
                    "symbol_overlap",
                    GATE_RED,
                    unit_ids.clone(),
                    symbol_overlap.clone(),
                    displays.clone(),
                    format!(
                        "{} and {} are both modifying {}",
                        a.callsign,
                        b.callsign,
                        displays.join(", ")
                    ),
                    now,
                ));
                continue;
            }
            // File overlap (red): both units modify the same path.
            let files_a: BTreeSet<&str> = a.changed_files.iter().map(String::as_str).collect();
            let files_b: BTreeSet<&str> = b.changed_files.iter().map(String::as_str).collect();
            let mut file_overlap: Vec<String> = files_a
                .intersection(&files_b)
                .map(|s| s.to_string())
                .collect();
            file_overlap.sort();
            if !file_overlap.is_empty() {
                out.push(build_conflict(
                    &existing,
                    &format!("{}:{}", unit_ids.join(":"), file_overlap.join("|")),
                    "file_overlap",
                    GATE_RED,
                    unit_ids.clone(),
                    file_overlap.clone(),
                    Vec::new(),
                    format!(
                        "{} and {} are both modifying {}",
                        a.callsign,
                        b.callsign,
                        file_overlap.join(", ")
                    ),
                    now,
                ));
                continue;
            }
            // Sector overlap (amber): assigned ownership prefixes intersect/prefix each other.
            let mut sector_overlap: Vec<String> = Vec::new();
            for sa in &a.sector_paths {
                for sb in &b.sector_paths {
                    if sa == sb
                        || sa.starts_with(&format!("{sb}/"))
                        || sb.starts_with(&format!("{sa}/"))
                    {
                        let common = if sa.len() <= sb.len() {
                            sa.clone()
                        } else {
                            sb.clone()
                        };
                        if !sector_overlap.contains(&common) {
                            sector_overlap.push(common);
                        }
                    }
                }
            }
            sector_overlap.sort();
            if !sector_overlap.is_empty() {
                out.push(build_conflict(
                    &existing,
                    &format!("{}:{}", unit_ids.join(":"), sector_overlap.join("|")),
                    "sector_overlap",
                    GATE_AMBER,
                    unit_ids.clone(),
                    sector_overlap.clone(),
                    Vec::new(),
                    format!(
                        "{} and {} have overlapping sectors: {}",
                        a.callsign,
                        b.callsign,
                        sector_overlap.join(", ")
                    ),
                    now,
                ));
            }
        }
    }

    // Call-coupled overlap: changed symbols owned by different units call/reference
    // each other (calls, instantiations, references). Mutual calls escalate to red.
    let active_ids: BTreeSet<&str> = active.iter().map(|u| u.id.as_str()).collect();
    let callsign_by_unit: BTreeMap<&str, &str> = active
        .iter()
        .map(|u| (u.id.as_str(), u.callsign.as_str()))
        .collect();
    let mut owner_by_node: BTreeMap<String, (String, String)> = BTreeMap::new();
    for unit in &active {
        let Some(run_id) = unit.run_id.as_deref() else {
            continue;
        };
        let Some(snapshot) = inputs.get(run_id).and_then(|i| i.snapshot.as_ref()) else {
            continue;
        };
        for sym in &snapshot.symbols {
            owner_by_node.insert(
                sym.node.id.clone(),
                (unit.id.clone(), symbol_key(&sym.node)),
            );
        }
    }
    let mut coupled: BTreeMap<(String, String), (BTreeSet<String>, BTreeSet<String>)> =
        BTreeMap::new();
    let mut directed_pairs: BTreeSet<(String, String)> = BTreeSet::new();
    for unit in &active {
        let Some(run_id) = unit.run_id.as_deref() else {
            continue;
        };
        let Some(snapshot) = inputs.get(run_id).and_then(|i| i.snapshot.as_ref()) else {
            continue;
        };
        for edge in &snapshot.edges {
            if !matches!(
                edge.kind.as_str(),
                "calls" | "instantiates" | "references"
            ) {
                continue;
            }
            let Some((src_unit, src_key)) = owner_by_node.get(&edge.source) else {
                continue;
            };
            let Some((dst_unit, dst_key)) = owner_by_node.get(&edge.target) else {
                continue;
            };
            if src_unit == dst_unit
                || !active_ids.contains(src_unit.as_str())
                || !active_ids.contains(dst_unit.as_str())
            {
                continue;
            }
            if src_key == dst_key {
                continue;
            }
            let pair = if src_unit <= dst_unit {
                (src_unit.clone(), dst_unit.clone())
            } else {
                (dst_unit.clone(), src_unit.clone())
            };
            let entry = coupled.entry(pair).or_default();
            let verb = if edge.kind == "calls" {
                "calls"
            } else if edge.kind == "instantiates" {
                "instantiates"
            } else {
                "references"
            };
            entry.0.insert(format!(
                "{} {} {}",
                symbol_display(src_key),
                verb,
                symbol_display(dst_key)
            ));
            entry.1.insert(src_key.clone());
            entry.1.insert(dst_key.clone());
            directed_pairs.insert((src_unit.clone(), dst_unit.clone()));
        }
    }
    for ((u1, u2), (labels, keys)) in coupled {
        let mutual = directed_pairs.contains(&(u1.clone(), u2.clone()))
            && directed_pairs.contains(&(u2.clone(), u1.clone()));
        let c1 = callsign_by_unit.get(u1.as_str()).copied().unwrap_or("UNIT");
        let c2 = callsign_by_unit.get(u2.as_str()).copied().unwrap_or("UNIT");
        let label_list: Vec<String> = labels.into_iter().collect();
        let key_list: Vec<String> = keys.iter().cloned().collect();
        let symbols: Vec<String> = keys.iter().map(|k| symbol_display(k)).collect();
        let key = format!("{}:{}:{}", u1, u2, key_list.join("|"));
        let message = if mutual {
            format!(
                "{} and {} have mutually calling changed symbols: {}",
                c1,
                c2,
                label_list.join("; ")
            )
        } else {
            format!(
                "{} and {} have call-coupled changed symbols: {}",
                c1,
                c2,
                label_list.join("; ")
            )
        };
        out.push(build_conflict(
            &existing,
            &key,
            "call_coupled",
            if mutual { GATE_RED } else { GATE_AMBER },
            vec![u1, u2],
            key_list,
            symbols,
            message,
            now,
        ));
    }

    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

fn file_touches_sector(path: &str, sectors: &[String]) -> bool {
    sectors.iter().any(|s| {
        path == s || path.starts_with(&format!("{s}/")) || s.starts_with(&format!("{path}/"))
    })
}

/// Refresh changed files/symbols, RoE gates, conflicts and persisted replay checkpoints.
pub fn refresh_mission_in_store(
    store: &mut SwarmStore,
    mission_id: &str,
    inputs: &BTreeMap<String, SwarmReviewInput>,
) -> Result<(SwarmMission, Vec<SwarmEvent>), String> {
    let idx = store
        .missions
        .iter()
        .position(|m| m.id == mission_id)
        .ok_or_else(|| format!("Mission not found: {mission_id}"))?;
    let mut mission = store.missions[idx].clone();
    let now = now_ms();
    let mut new_events: Vec<SwarmEvent> = Vec::new();
    let mut pending_events: Vec<(String, String, String, String, Option<String>)> = Vec::new();
    for unit in &mut mission.units {
        let Some(run_id) = unit.run_id.as_deref() else {
            continue;
        };
        let Some(input) = inputs.get(run_id) else {
            continue;
        };
        let files = &input.files;
        let mut paths: Vec<String> = files.iter().map(|f| f.path.clone()).collect();
        paths.sort();
        paths.dedup();
        let changed = paths != unit.changed_files;
        if changed {
            unit.changed_files = paths.clone();
            unit.updated_at = now;
        }
        if let Some(snapshot) = &input.snapshot {
            let mut symbols: Vec<String> = snapshot
                .symbols
                .iter()
                .map(|s| symbol_key(&s.node))
                .collect();
            symbols.sort();
            symbols.dedup();
            if symbols != unit.changed_symbols {
                unit.changed_symbols = symbols;
                unit.updated_at = now;
            }
        }
        if changed || input.snapshot.is_some() {
            if !paths.is_empty() {
                unit.last_activity = Some(if unit.changed_symbols.is_empty() {
                    format!("Modified {} file(s)", paths.len())
                } else {
                    format!(
                        "Modified {} symbol(s) across {} file(s)",
                        unit.changed_symbols.len(),
                        paths.len()
                    )
                });
            }
        }
        let deleted: Vec<&str> = files
            .iter()
            .filter(|f| f.status == "deleted")
            .map(|f| f.path.as_str())
            .collect();
        let outside: Vec<&str> = if unit.role == ROLE_ENGINEER && !unit.sector_paths.is_empty() {
            paths
                .iter()
                .map(String::as_str)
                .filter(|p| !file_touches_sector(p, &unit.sector_paths))
                .collect()
        } else {
            Vec::new()
        };
        let (next_gate, next_reason) = if !deleted.is_empty() {
            (
                GATE_RED,
                Some(format!(
                    "Deletes files (human authorization required): {}",
                    deleted.join(", ")
                )),
            )
        } else if !outside.is_empty() {
            (
                GATE_AMBER,
                Some(format!(
                    "Touched files outside assigned Sector: {}",
                    outside.join(", ")
                )),
            )
        } else if unit.gate == GATE_RED
            && unit.gate_reason.as_deref() == Some("Human sign-off required before merge")
        {
            (GATE_RED, unit.gate_reason.clone())
        } else {
            (GATE_GREEN, None)
        };
        let gate_changed = unit.gate != next_gate || unit.gate_reason != next_reason;
        if gate_changed {
            unit.gate = next_gate.to_string();
            unit.gate_reason = next_reason;
            unit.updated_at = now;
            let (kind, gate) = if next_gate == GATE_RED {
                ("gate", Some(GATE_RED.to_string()))
            } else if next_gate == GATE_AMBER {
                ("gate", Some(GATE_AMBER.to_string()))
            } else {
                ("status", Some(GATE_GREEN.to_string()))
            };
            let message = unit
                .gate_reason
                .clone()
                .map(|r| format!("{}: {}", unit.callsign, r))
                .unwrap_or_else(|| format!("{}: back inside assigned Sector", unit.callsign));
            pending_events.push((
                kind.to_string(),
                unit.callsign.clone(),
                unit.id.clone(),
                message,
                gate,
            ));
        }
    }
    for (kind, callsign, unit_id, message, gate) in pending_events {
        new_events.push(append_event(
            &mut mission,
            &kind,
            Some(callsign),
            Some(unit_id),
            message,
            gate,
            None,
        ));
    }
    let previous_ids: BTreeSet<String> = mission.conflicts.iter().map(|c| c.id.clone()).collect();
    let conflicts = detect_conflicts(&mission, inputs);
    for conflict in &conflicts {
        if !previous_ids.contains(&conflict.id) {
            new_events.push(append_event(
                &mut mission,
                "conflict",
                None,
                conflict.unit_ids.first().cloned(),
                conflict.message.clone(),
                Some(conflict.severity.clone()),
                Some(serde_json::json!({
                    "conflictId": conflict.id,
                    "kind": conflict.kind,
                    "unitIds": conflict.unit_ids,
                    "paths": conflict.paths,
                    "symbols": conflict.symbols,
                })),
            ));
        }
    }
    mission.conflicts = conflicts;

    // Capture persisted replay checkpoints whenever a unit's snapshot/status/gate changes.
    let unit_views = mission.units.clone();
    for unit in unit_views {
        let Some(run_id) = unit.run_id.as_deref() else {
            continue;
        };
        let Some(input) = inputs.get(run_id) else {
            continue;
        };
        let Some(snapshot) = &input.snapshot else {
            continue;
        };
        let last = store.checkpoints.iter().rev().find(|c| {
            c.mission_id == mission.id && c.unit_id.as_deref() == Some(unit.id.as_str())
        });
        let unchanged = last
            .map(|c| {
                c.files == input.files
                    && c.symbols == snapshot.symbols
                    && c.risk == snapshot.risk
                    && c.validation == snapshot.validation
                    && c.run_status.as_deref() == Some(unit.status.as_str())
                    && c.gate.as_deref() == Some(unit.gate.as_str())
            })
            .unwrap_or(false);
        if unchanged {
            continue;
        }
        let total_rules = snapshot
            .validation
            .as_ref()
            .map(|v| v.results.len())
            .unwrap_or(0);
        let failed_rules = snapshot
            .validation
            .as_ref()
            .map(|v| v.results.iter().filter(|r| r.status == "fail").count())
            .unwrap_or(0);
        let checkpoint = SwarmCheckpoint {
            id: new_id("checkpoint"),
            mission_id: mission.id.clone(),
            unit_id: Some(unit.id.clone()),
            callsign: Some(unit.callsign.clone()),
            ts: now,
            label: format!("{} checkpoint", unit.callsign),
            worktree_path: unit.worktree_path.clone(),
            branch: unit.branch.clone(),
            run_status: Some(unit.status.clone()),
            gate: Some(unit.gate.clone()),
            files: input.files.clone(),
            symbols: snapshot.symbols.clone(),
            risk: snapshot.risk.clone(),
            validation: snapshot.validation.clone(),
            changed_symbols: unit.changed_symbols.clone(),
            conflicts: mission.conflicts.clone(),
        };
        let checkpoint_id = checkpoint.id.clone();
        store.checkpoints.push(checkpoint);
        let passed = total_rules.saturating_sub(failed_rules);
        new_events.push(append_event(
            &mut mission,
            "checkpoint",
            Some(unit.callsign.clone()),
            Some(unit.id.clone()),
            format!(
                "{}: checkpoint captured · {} file(s) · {} symbol(s) · rules {}/{} passed",
                unit.callsign,
                input.files.len(),
                snapshot.symbols.len(),
                passed,
                total_rules
            ),
            Some(unit.gate.clone()),
            Some(serde_json::json!({
                "checkpointId": checkpoint_id,
                "files": input.files.len(),
                "symbols": snapshot.symbols.len(),
                "rulesPassed": passed,
                "rulesFailed": failed_rules,
            })),
        ));
    }
    update_alert_level(&mut mission);
    store.missions[idx] = mission.clone();
    normalize_store(store);
    let final_mission = store
        .missions
        .iter()
        .find(|m| m.id == mission_id)
        .cloned()
        .unwrap_or(mission);
    Ok((final_mission, new_events))
}

/// Reassign a unit's Sector ownership prefixes (human Commander / HQ override).
pub fn set_unit_sector_in_store(
    store: &mut SwarmStore,
    mission_id: &str,
    unit_id: &str,
    sector_paths: &[String],
) -> Result<SwarmMission, String> {
    let mission = find_mission_mut(store, mission_id)?;
    let mut sectors: Vec<String> = sector_paths
        .iter()
        .filter_map(|p| normalize_sector(p))
        .collect();
    sectors.sort();
    sectors.dedup();
    sectors.truncate(MAX_SECTORS_PER_UNIT);
    let now = now_ms();
    let (callsign, unit_id_owned) = {
        let unit = mission
            .units
            .iter_mut()
            .find(|u| u.id == unit_id)
            .ok_or_else(|| format!("Unit not found: {unit_id}"))?;
        unit.sector_paths = sectors.clone();
        unit.updated_at = now;
        (unit.callsign.clone(), unit.id.clone())
    };
    let message = if sectors.is_empty() {
        format!("OVERLORD → {callsign}: Sector ownership cleared")
    } else {
        format!(
            "OVERLORD → {callsign}: Sector reassigned to {}",
            sectors.join(", ")
        )
    };
    append_event(
        mission,
        "order",
        Some(callsign),
        Some(unit_id_owned),
        message,
        Some(GATE_AMBER.to_string()),
        Some(serde_json::json!({ "sectorPaths": sectors })),
    );
    update_alert_level(mission);
    Ok(mission.clone())
}

/// Execute the global ALL STOP kill-switch for a mission.
pub fn all_stop_in_store(
    store: &mut SwarmStore,
    mission_id: &str,
    mut stop_run: impl FnMut(&str) -> Result<(), String>,
) -> Result<(SwarmMission, SwarmEvent), String> {
    let mission = find_mission_mut(store, mission_id)?;
    let active_run_ids: Vec<String> = mission
        .units
        .iter()
        .filter(|u| {
            u.run_id.is_some()
                && !matches!(
                    u.status.as_str(),
                    "complete" | "stopped" | "awaiting_signoff"
                )
        })
        .filter_map(|u| u.run_id.clone())
        .collect();
    let mut stopped = 0usize;
    let mut failures: Vec<String> = Vec::new();
    for run_id in &active_run_ids {
        match stop_run(run_id) {
            Ok(()) => stopped += 1,
            Err(err) => failures.push(format!("{run_id}: {err}")),
        }
    }
    let now = now_ms();
    for unit in &mut mission.units {
        if unit
            .run_id
            .as_deref()
            .map(|r| active_run_ids.iter().any(|id| id == r))
            .unwrap_or(false)
        {
            unit.status = "stopped".to_string();
            unit.phase = "idle".to_string();
            unit.gate = GATE_RED.to_string();
            unit.gate_reason = Some("ALL STOP issued by Human Commander".to_string());
            unit.last_activity = Some("Stopped by ALL STOP".to_string());
            unit.updated_at = now;
        }
    }
    mission.status = "hold".to_string();
    let message = if failures.is_empty() {
        format!(
            "ALL STOP — {stopped} active unit(s) halted. Human authorization required to resume."
        )
    } else {
        format!(
            "ALL STOP — {stopped} halted, {} stop error(s): {}",
            failures.len(),
            failures.join("; ")
        )
    };
    let event = append_event(
        mission,
        "stop",
        None,
        None,
        message,
        Some(GATE_RED.to_string()),
        Some(
            serde_json::json!({ "stopped": stopped, "errors": failures, "runIds": active_run_ids }),
        ),
    );
    update_alert_level(mission);
    Ok((mission.clone(), event))
}

/// Build a payload whose `event` is the latest event in `mission`.
pub fn payload_for_mission(mission: &SwarmMission, event: Option<SwarmEvent>) -> SwarmEventPayload {
    let event = event.or_else(|| mission.events.last().cloned());
    SwarmEventPayload {
        mission: mission.clone(),
        event,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(id: &str, status: &str, title: &str) -> AgentRun {
        AgentRun {
            id: id.to_string(),
            title: title.to_string(),
            prompt: format!("Prompt for {title}"),
            agent: "claude".to_string(),
            model: Some("sonnet".to_string()),
            worktree_path: format!("/tmp/wt/{id}"),
            branch: format!("agent/{id}"),
            slug: id.to_string(),
            status: status.to_string(),
            created_at: 1,
            started_at: Some(1),
            finished_at: None,
            exit_code: None,
            error: None,
        }
    }

    #[test]
    fn mission_roles_callsigns_and_persistence_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("project.db");
        let mission = with_store_mut(&db, |store| {
            create_mission_in_store(
                store,
                Some("Ship risk triage"),
                "Add risk-ranked review queue",
            )
        })
        .unwrap();
        assert_eq!(mission.status, "active");
        assert_eq!(mission.alert_level, 5);
        assert_eq!(mission.events.len(), 1);

        let (unit, payload) = with_store_mut(&db, |store| {
            let run = run("run-alpha", "running", "Engineer backend");
            register_unit_in_store(
                store,
                &mission.id,
                &run,
                "engineer",
                None,
                &["src-tauri/".into(), "./src/".into()],
            )
        })
        .unwrap();
        assert_eq!(unit.callsign, "ENG-ALPHA");
        assert_eq!(unit.role, ROLE_ENGINEER);
        assert_eq!(unit.status, "engaged");
        assert_eq!(unit.gate, GATE_GREEN);
        assert_eq!(
            unit.sector_paths,
            vec!["src".to_string(), "src-tauri".to_string()]
        );
        assert_eq!(payload.mission.alert_level, 4);
        assert_eq!(payload.event.unwrap().kind, "deploy");

        // Second engineer gets BETA; invalid role rejected.
        with_store_mut(&db, |store| {
            register_unit_in_store(
                store,
                &mission.id,
                &run("run-beta", "running", "UI"),
                "engineer",
                None,
                &[],
            )
        })
        .unwrap();
        let second = with_store_mut(&db, |store| {
            register_unit_in_store(
                store,
                &mission.id,
                &run("run-recon", "running", "Scout"),
                "recon",
                None,
                &[],
            )
        })
        .unwrap()
        .0;
        assert_eq!(second.callsign, "SCOUT-1");
        let bad = with_store_mut(&db, |store| {
            register_unit_in_store(
                store,
                &mission.id,
                &run("run-x", "running", "X"),
                "janitor",
                None,
                &[],
            )
        });
        assert!(bad.is_err());

        // Reload from disk yields the same mission and active id.
        let loaded = load_store(&db);
        assert_eq!(
            loaded.active_mission_id.as_deref(),
            Some(mission.id.as_str())
        );
        assert_eq!(loaded.missions.len(), 1);
        assert_eq!(loaded.missions[0].units.len(), 3);
        assert_eq!(loaded.missions[0].units[1].callsign, "ENG-BETA");
    }

    #[test]
    fn agent_events_update_unit_phase_gate_and_signoff() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("project.db");
        let mission = with_store_mut(&db, |store| {
            let m = create_mission_in_store(store, Some("Mission"), "Ship it")?;
            register_unit_in_store(
                store,
                &m.id,
                &run("run-a", "running", "Do work"),
                "engineer",
                None,
                &[],
            )?;
            Ok(m)
        })
        .unwrap();

        let mut event =
            AgentEvent::status(&run("run-a", "running", "Do work"), "editing indexer.rs");
        let payload = with_store_mut(&db, |store| {
            Ok(handle_agent_event_in_store(store, &event).unwrap())
        })
        .unwrap();
        assert_eq!(payload.mission.units[0].status, "engaged");
        assert!(payload
            .event
            .unwrap()
            .message
            .contains("editing indexer.rs"));

        let mut done_run = run("run-a", "succeeded", "Do work");
        done_run.exit_code = Some(0);
        event = AgentEvent::done(&done_run);
        let payload = with_store_mut(&db, |store| {
            Ok(handle_agent_event_in_store(store, &event).unwrap())
        })
        .unwrap();
        let unit = &payload.mission.units[0];
        assert_eq!(unit.phase, "awaiting_signoff");
        assert_eq!(unit.status, "awaiting_signoff");
        assert_eq!(unit.gate, GATE_RED);
        assert_eq!(payload.mission.alert_level, 2);
        assert_eq!(payload.event.unwrap().kind, "signoff");

        // Chunks are ignored by the swarm persistence layer.
        let chunk = AgentEvent::chunk("run-a", "hello");
        assert!(handle_agent_event_in_store(&mut load_store(&db), &chunk).is_none());
        let _ = mission;
    }

    #[test]
    fn conflicts_gates_and_all_stop_work() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("project.db");
        let mission = with_store_mut(&db, |store| {
            let m = create_mission_in_store(store, Some("C2"), "Prevent friendly fire")?;
            register_unit_in_store(
                store,
                &m.id,
                &run("run-a", "running", "A"),
                "engineer",
                Some("ENG-ALPHA"),
                &["src/core".into()],
            )?;
            register_unit_in_store(
                store,
                &m.id,
                &run("run-b", "running", "B"),
                "engineer",
                Some("ENG-BETA"),
                &["src/core".into()],
            )?;
            Ok(m)
        })
        .unwrap();

        let mut files: BTreeMap<String, SwarmReviewInput> = BTreeMap::new();
        files.insert(
            "run-a".into(),
            SwarmReviewInput {
                files: vec![WorktreeChangedFile {
                    path: "src/core/a.ts".into(),
                    status: "modified".into(),
                    additions: 1,
                    deletions: 0,
                }],
                snapshot: None,
            },
        );
        files.insert(
            "run-b".into(),
            SwarmReviewInput {
                files: vec![WorktreeChangedFile {
                    path: "src/core/a.ts".into(),
                    status: "modified".into(),
                    additions: 1,
                    deletions: 0,
                }],
                snapshot: None,
            },
        );
        let (updated, events) = with_store_mut(&db, |store| {
            refresh_mission_in_store(store, &mission.id, &files)
        })
        .unwrap();
        assert!(!updated.conflicts.is_empty());
        let file_conflict = updated
            .conflicts
            .iter()
            .find(|c| c.kind == "file_overlap")
            .unwrap();
        assert_eq!(file_conflict.severity, GATE_RED);
        assert!(events.iter().any(|e| e.kind == "conflict"));
        assert_eq!(updated.alert_level, 2);

        // A unit touching outside its sector or deleting files raises RoE gates.
        let mut outside: BTreeMap<String, SwarmReviewInput> = BTreeMap::new();
        outside.insert(
            "run-a".into(),
            SwarmReviewInput {
                files: vec![
                    WorktreeChangedFile {
                        path: "README.md".into(),
                        status: "modified".into(),
                        additions: 1,
                        deletions: 0,
                    },
                    WorktreeChangedFile {
                        path: "src/core/old.ts".into(),
                        status: "deleted".into(),
                        additions: 0,
                        deletions: 5,
                    },
                ],
                snapshot: None,
            },
        );
        outside.insert(
            "run-b".into(),
            SwarmReviewInput {
                files: vec![],
                snapshot: None,
            },
        );
        let (gated, gate_events) = with_store_mut(&db, |store| {
            refresh_mission_in_store(store, &mission.id, &outside)
        })
        .unwrap();
        let a = gated
            .units
            .iter()
            .find(|u| u.callsign == "ENG-ALPHA")
            .unwrap();
        assert_eq!(a.gate, GATE_RED);
        assert!(a.gate_reason.as_deref().unwrap().contains("Deletes files"));
        let b = gated
            .units
            .iter()
            .find(|u| u.callsign == "ENG-BETA")
            .unwrap();
        assert_eq!(b.gate, GATE_GREEN);
        assert!(gate_events.iter().any(|e| e.kind == "gate"));

        let mut stopped_ids = Vec::new();
        let (held, event) = with_store_mut(&db, |store| {
            all_stop_in_store(store, &mission.id, |run_id| {
                stopped_ids.push(run_id.to_string());
                Ok(())
            })
        })
        .unwrap();
        assert_eq!(held.status, "hold");
        assert_eq!(held.alert_level, 1);
        assert_eq!(event.kind, "stop");
        assert_eq!(stopped_ids.len(), 2);
        assert!(held.units.iter().all(|u| u.status == "stopped"));
        assert!(held.units.iter().all(|u| u.gate == GATE_RED));

        // Sector reassignment persists normalized prefixes and logs an order event.
        let (updated_mission, reassign_event) = with_store_mut(&db, |store| {
            let updated = set_unit_sector_in_store(
                store,
                &mission.id,
                &held.units[0].id,
                &[" src/ui/ ".into(), "src/ui".into()],
            )?;
            let ev = updated.events.last().cloned();
            Ok((updated, ev))
        })
        .unwrap();
        assert_eq!(
            updated_mission.units[0].sector_paths,
            vec!["src/ui".to_string()]
        );
        assert_eq!(reassign_event.unwrap().kind, "order");
    }

    #[test]
    fn mission_status_validation_and_event_cap() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("project.db");
        let mission = with_store_mut(&db, |store| {
            create_mission_in_store(store, None, "Objective only title")?;
            create_mission_in_store(store, Some(""), "   ")
        });
        assert!(mission.is_err());
        let mission = with_store_mut(&db, |store| {
            let m = create_mission_in_store(store, None, "Objective only title")?;
            set_mission_status_in_store(store, &m.id, "paused")?;
            Ok(m)
        })
        .unwrap();
        assert!(with_store_mut(&db, |store| set_mission_status_in_store(
            store,
            &mission.id,
            "nonsense"
        ))
        .is_err());
        let (paused, ev) = with_store_mut(&db, |store| {
            set_mission_status_in_store(store, &mission.id, "hold")
        })
        .unwrap();
        assert_eq!(paused.status, "hold");
        assert_eq!(paused.alert_level, 1);
        assert_eq!(ev.gate.as_deref(), Some("red"));
    }

    #[test]
    fn checkpoints_symbol_overlap_and_call_coupling_conflicts() {
        use crate::rules::{ReviewValidation, RuleHit, RuleResult};
        use wecode_core::{DiffLine, EdgeInfo, NodeRef, SymbolChange};

        fn node(id: &str, name: &str, file: &str) -> NodeRef {
            NodeRef {
                id: id.into(),
                kind: "function".into(),
                name: name.into(),
                qualified_name: name.into(),
                file_path: file.into(),
                start_line: 1,
                end_line: 10,
                signature: None,
                is_exported: true,
            }
        }
        fn symbol(id: &str, name: &str, file: &str) -> SymbolChange {
            SymbolChange {
                node: node(id, name, file),
                change: "modified".into(),
                additions: 2,
                deletions: 1,
                diff: vec![
                    DiffLine { kind: "del".into(), text: "old".into(), old_line: Some(2), new_line: None },
                    DiffLine { kind: "add".into(), text: "new".into(), old_line: None, new_line: Some(2) },
                ],
            }
        }
        fn file(path: &str) -> WorktreeChangedFile {
            WorktreeChangedFile { path: path.into(), status: "modified".into(), additions: 2, deletions: 1 }
        }
        fn edge(source: &str, target: &str) -> EdgeInfo {
            EdgeInfo {
                source: source.into(),
                target: target.into(),
                kind: "calls".into(),
                line: Some(3),
                column: Some(1),
                confidence: 0.9,
                provenance: "tree-sitter".into(),
            }
        }
        fn validation(file: &str) -> ReviewValidation {
            ReviewValidation {
                worktree_path: "/tmp/wt".into(),
                base: "main".into(),
                head: "abc1234".into(),
                passed: false,
                run_at: 1,
                results: vec![RuleResult {
                    id: "no-console".into(),
                    title: "No console".into(),
                    kind: "no_pattern".into(),
                    status: "fail".into(),
                    message: "found console".into(),
                    hits: vec![RuleHit { file: file.into(), line: 2, text: "console.log(1)".into() }],
                }],
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("project.db");
        let mission = with_store_mut(&db, |store| {
            let m = create_mission_in_store(store, Some("Replay"), "Checkpoints")?;
            register_unit_in_store(store, &m.id, &run("run-a", "running", "Alpha"), "engineer", Some("ENG-ALPHA"), &["src/a".into()])?;
            register_unit_in_store(store, &m.id, &run("run-b", "running", "Beta"), "engineer", Some("ENG-BETA"), &["src/b".into()])?;
            Ok(m)
        })
        .unwrap();

        let mut inputs: BTreeMap<String, SwarmReviewInput> = BTreeMap::new();
        inputs.insert(
            "run-a".into(),
            SwarmReviewInput {
                files: vec![file("src/a/alpha.ts")],
                snapshot: Some(SwarmSnapshotData {
                    symbols: vec![symbol("sym-a", "alpha", "src/a/alpha.ts")],
                    risk: vec![ReviewRiskAssessment {
                        symbol_id: "sym-a".into(),
                        score: 90,
                        tier: "high".into(),
                        reasons: vec!["failed_rule".into()],
                        fan_in: 1,
                        fan_out: 1,
                        failed_rules: vec!["No console".into()],
                    }],
                    validation: Some(validation("src/a/alpha.ts")),
                    edges: vec![edge("sym-a", "sym-b")],
                }),
            },
        );
        inputs.insert(
            "run-b".into(),
            SwarmReviewInput {
                files: vec![file("src/b/beta.ts")],
                snapshot: Some(SwarmSnapshotData {
                    symbols: vec![symbol("sym-b", "beta", "src/b/beta.ts")],
                    risk: vec![],
                    validation: Some(validation("src/b/beta.ts")),
                    edges: vec![edge("sym-b", "sym-a")],
                }),
            },
        );

        let (updated, events) = with_store_mut(&db, |store| {
            refresh_mission_in_store(store, &mission.id, &inputs)
        })
        .unwrap();
        let conflict = updated
            .conflicts
            .iter()
            .find(|c| c.kind == "call_coupled")
            .expect("call-coupled conflict");
        assert_eq!(conflict.severity, GATE_RED);
        assert!(conflict.message.contains("mutually"));
        assert!(conflict.symbols.iter().any(|s| s.contains("alpha")));
        assert!(events.iter().any(|e| e.kind == "checkpoint"));

        let store = load_store(&db);
        assert_eq!(store.checkpoints.len(), 2);
        let cp = store
            .checkpoints
            .iter()
            .find(|c| c.callsign.as_deref() == Some("ENG-ALPHA"))
            .unwrap();
        assert_eq!(cp.files.len(), 1);
        assert_eq!(cp.symbols.len(), 1);
        assert_eq!(cp.symbols[0].diff.len(), 2);
        assert_eq!(cp.symbols[0].diff[0].kind, "del");
        assert_eq!(cp.risk[0].tier, "high");
        assert_eq!(cp.risk[0].failed_rules, vec!["No console".to_string()]);
        assert_eq!(cp.validation.as_ref().unwrap().results[0].status, "fail");
        assert!(!cp.conflicts.is_empty());
        let cp_event = updated
            .events
            .iter()
            .find(|e| e.kind == "checkpoint")
            .unwrap();
        let meta = cp_event.meta.as_ref().unwrap();
        assert_eq!(meta["checkpointId"].as_str(), Some(cp.id.as_str()));
        assert_eq!(meta["rulesFailed"].as_u64(), Some(1));

        // Identical inputs reuse the persisted snapshot (no duplicate event/checkpoint).
        let (_, again) = with_store_mut(&db, |store| {
            refresh_mission_in_store(store, &mission.id, &inputs)
        })
        .unwrap();
        assert!(!again.iter().any(|e| e.kind == "checkpoint"));
        assert_eq!(load_store(&db).checkpoints.len(), 2);

        // Modifying a snapshot produces a new persisted checkpoint.
        inputs.get_mut("run-a").unwrap().snapshot.as_mut().unwrap().validation = Some(validation("src/a/alpha.ts"));
        inputs.get_mut("run-a").unwrap().files.push(file("src/a/extra.ts"));
        let (_, changed_events) = with_store_mut(&db, |store| {
            refresh_mission_in_store(store, &mission.id, &inputs)
        })
        .unwrap();
        assert!(changed_events.iter().any(|e| e.kind == "checkpoint"));
        assert_eq!(load_store(&db).checkpoints.len(), 3);

        // Two units modifying the same symbol raise a red symbol_overlap conflict.
        let overlap = with_store_mut(&db, |store| {
            let m = create_mission_in_store(store, Some("Overlap"), "Symbols")?;
            register_unit_in_store(store, &m.id, &run("run-c", "running", "Gamma"), "engineer", Some("ENG-GAMMA"), &["src/shared".into()])?;
            register_unit_in_store(store, &m.id, &run("run-d", "running", "Delta"), "engineer", Some("ENG-DELTA"), &["src/shared".into()])?;
            Ok(m)
        })
        .unwrap();
        let same = symbol("sym-shared", "util", "src/shared/util.ts");
        let mut shared_inputs: BTreeMap<String, SwarmReviewInput> = BTreeMap::new();
        for run_id in ["run-c", "run-d"] {
            shared_inputs.insert(
                run_id.into(),
                SwarmReviewInput {
                    files: vec![file("src/shared/util.ts")],
                    snapshot: Some(SwarmSnapshotData {
                        symbols: vec![same.clone()],
                        risk: vec![],
                        validation: None,
                        edges: vec![],
                    }),
                },
            );
        }
        let (overlapped, _) = with_store_mut(&db, |store| {
            refresh_mission_in_store(store, &overlap.id, &shared_inputs)
        })
        .unwrap();
        let sym_conflict = overlapped
            .conflicts
            .iter()
            .find(|c| c.kind == "symbol_overlap")
            .expect("symbol overlap conflict");
        assert_eq!(sym_conflict.severity, GATE_RED);
        assert!(sym_conflict.symbols[0].contains("util"));
    }
}
