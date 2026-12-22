import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useNodesInitialized,
  useReactFlow,
  type Edge as FlowEdge,
  type Node as FlowNode,
  type NodeProps,
} from "@xyflow/react";
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Check,
  Clock,
  FileCode,
  GitBranch,
  GitPullRequest,
  LoaderCircle,
  Map as MapIcon,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Square,
  Users,
  X,
} from "lucide-react";
import { tCount, useI18n } from "../../i18n";
import { getModelForAgent, getResolvedTheme, useAppSettings } from "../../lib/appSettings";
import { agentDisplayName, errMsg, formatRelativeTime, shortenPath } from "../../lib/format";
import { getMap } from "../../lib/ipc";
import { prefersReducedMotion } from "../../lib/prReview";
import {
  activeMission,
  activeUnits,
  ALERT_LEVEL_LABELS,
  alertLevelLabel,
  conflictSummary,
  currentMissionPhase,
  filterMissionEvents,
  formatSymbolKey,
  missionPhaseStates,
  summarizeCheckpoint,
  SWARM_EVENT_KIND_LABELS,
  SWARM_GATE_LABELS,
  SWARM_ROLE_LABELS,
  unitById,
  type MissionPhaseId,
} from "../../lib/swarm";
import {
  allStopSwarmAction,
  createSwarmMissionAction,
  loadSwarmCheckpointAction,
  refreshSwarm,
  refreshSwarmMissionAction,
  selectSwarmMission,
  setSwarmMissionStatusAction,
  setSwarmUnitSectorAction,
  useSwarmStore,
} from "../../lib/swarmStore";
import { startRun, refreshRuns, useAgentsList } from "../../lib/agentsStore";
import {
  buildTacticalLayout,
  type TacticalLink,
  type TacticalSector,
} from "../../lib/tacticalLayout";
import type {
  AgentId,
  AgentInfo,
  MapPayload,
  ReviewRiskAssessment,
  ReviewValidation,
  SwarmCheckpoint,
  SwarmEvent,
  SwarmMission,
  SwarmRole,
  SwarmUnit,
} from "../../types/wire";

/* ------------------------------- Flow nodes ------------------------------- */

interface CommandNodeData extends Record<string, unknown> {
  label: string;
}

interface SectorNodeData extends Record<string, unknown> {
  sector: TacticalSector;
  callsigns: string[];
}

interface UnitNodeData extends Record<string, unknown> {
  unit: SwarmUnit;
  selected: boolean;
}

type CommandFlowNode = FlowNode<CommandNodeData, "command">;
type SectorFlowNode = FlowNode<SectorNodeData, "sector">;
type UnitFlowNode = FlowNode<UnitNodeData, "unit">;

const CommandMapNode = memo(function CommandMapNode({ data }: NodeProps<CommandFlowNode>) {
  return (
    <>
      <div className="tactical-command-node">
        <span className="tactical-command-eyebrow">COMMAND</span>
        <span className="tactical-command-name">{data.label}</span>
      </div>
      <Handle type="target" position={Position.Top} isConnectable={false} className="tactical-handle" />
      <Handle type="source" position={Position.Bottom} isConnectable={false} className="tactical-handle" />
    </>
  );
});

const SectorMapNode = memo(function SectorMapNode({ data }: NodeProps<SectorFlowNode>) {
  const { sector, callsigns } = data;
  return (
    <div
      className={`tactical-sector-node is-${sector.heat}`}
      title={`${sector.path}\n${sector.fileCount} files · ${sector.symbolCount} symbols · ${sector.dependents} dependents`}
    >
      <div className="tactical-sector-head">
        <MapIcon size={12} aria-hidden="true" />
        <span className="tactical-sector-name">{sector.label}</span>
        {sector.heat === "red" ? <AlertTriangle size={11} aria-hidden="true" /> : null}
      </div>
      <div className="tactical-sector-path">{shortenPath(sector.path, 30)}</div>
      <div className="tactical-sector-stats">
        <span>{sector.fileCount} files</span>
        <span>·</span>
        <span>{sector.symbolCount} symbols</span>
        {sector.dependents > 0 ? (
          <>
            <span>·</span>
            <span>{sector.dependents} depended on</span>
          </>
        ) : null}
      </div>
      {callsigns.length > 0 ? (
        <div className="tactical-sector-units">
          {callsigns.slice(0, 4).map((c) => (
            <span key={c} className="tactical-sector-unit-chip">
              {c}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
});

const UnitMapNode = memo(function UnitMapNode({ data }: NodeProps<UnitFlowNode>) {
  const { unit, selected } = data;
  const active = ["engaged", "verifying"].includes(unit.status);
  return (
    <>
      <Handle type="target" position={Position.Top} isConnectable={false} className="tactical-handle" />
      <div
        className={`tactical-unit-node is-${unit.role} is-${unit.gate} is-status-${unit.status}${
          selected ? " is-selected" : ""
        }${active ? " is-active" : ""}`}
        title={`${unit.callsign} · ${SWARM_ROLE_LABELS[unit.role] ?? unit.role}\n${unit.title}\n${
          unit.lastActivity ?? SWARM_GATE_LABELS[unit.gate] ?? unit.gate
        }`}
      >
        <span className="tactical-unit-badge" aria-hidden="true">
          <Bot size={12} />
        </span>
        <span className="tactical-unit-copy">
          <span className="tactical-unit-callsign">{unit.callsign}</span>
          <span className="tactical-unit-role">
            {SWARM_ROLE_LABELS[unit.role] ?? unit.role} · {unit.phase}
          </span>
        </span>
        <span className={`tactical-unit-status is-${unit.gate}`} aria-label={unit.status}>
          <span className="tactical-unit-dot" aria-hidden="true" />
        </span>
      </div>
      <Handle type="source" position={Position.Bottom} isConnectable={false} className="tactical-handle" />
    </>
  );
});

const nodeTypes = {
  command: CommandMapNode,
  sector: SectorMapNode,
  unit: UnitMapNode,
};

function FitOnLayout({ fitKey }: { fitKey: string }) {
  const { fitView } = useReactFlow();
  const initialized = useNodesInitialized();
  useEffect(() => {
    if (!initialized) return;
    const timer = window.setTimeout(() => {
      void fitView({ padding: 0.14, duration: 0, maxZoom: 1.1 });
    }, 30);
    return () => window.clearTimeout(timer);
  }, [fitKey, initialized, fitView]);
  return null;
}

/* ---------------------------- Command helpers ---------------------------- */

const ROLE_OPTIONS: { id: SwarmRole; label: string }[] = [
  { id: "engineer", label: "ENGINEER" },
  { id: "recon", label: "RECON" },
  { id: "verifier", label: "VERIFIER" },
  { id: "planner", label: "PLANNER" },
];

function clockTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "";
  }
}

function MissionLauncher({
  busy,
  error,
  onCreate,
}: {
  busy: boolean;
  error: string | null;
  onCreate: (objective: string, title: string) => void;
}) {
  const { t: tr } = useI18n();
  const [objective, setObjective] = useState("");
  const [title, setTitle] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!objective.trim() || busy) return;
    onCreate(objective.trim(), title.trim());
  };
  return (
    <form className="tactical-launcher" onSubmit={submit} aria-label={tr("Launch a new mission")}>
      <div className="tactical-launcher-head">
        <span className="tactical-launcher-title">{tr("Launch a C2 mission")}</span>
        <p>
          {tr(
            "Give the swarm a mission objective. Deploy Recon, Engineer and Verifier units, watch the sector map, and keep human authority at the sign-off gate.",
          )}
        </p>
      </div>
      <div className="tactical-launcher-grid">
        <label className="tactical-field tactical-field--title">
          <span>{tr("Mission title")} <em>{tr("optional")}</em></span>
          <input
            className="agents-input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={tr("e.g. Ship risk-ranked human review")}
            disabled={busy}
            autoComplete="off"
          />
        </label>
        <label className="tactical-field tactical-field--objective">
          <span>{tr("Mission objective")}</span>
          <textarea
            className="agents-textarea"
            rows={3}
            value={objective}
            onChange={(e) => setObjective(e.target.value)}
            placeholder={tr("Describe the outcome, scope and constraints the swarm should execute…")}
            disabled={busy}
            spellCheck={false}
          />
        </label>
      </div>
      {error ? (
        <div className="agents-form-error" role="alert">
          <AlertTriangle size={12} aria-hidden="true" /> <span>{error}</span>
        </div>
      ) : null}
      <div className="tactical-launcher-actions">
        <button type="submit" className="btn btn-primary btn-sm" disabled={!objective.trim() || busy}>
          {busy ? <LoaderCircle size={12} className="spin" aria-hidden="true" /> : <Play size={12} aria-hidden="true" />}
          {busy ? tr("Launching…") : tr("Launch mission")}
        </button>
      </div>
    </form>
  );
}

/* ------------------------------- Main view ------------------------------- */

interface TacticalMapViewProps {
  projectRoot: string;
  agents: AgentInfo[];
  agentsError: string | null;
  selectedAgent: AgentId | null;
  refreshTick: number;
  onOpenReview: (worktreePath: string) => void;
  onFocusRun: (runId: string) => void;
}

export function TacticalMapView({
  projectRoot,
  agents,
  agentsError,
  selectedAgent,
  refreshTick,
  onOpenReview,
  onFocusRun,
}: TacticalMapViewProps) {
  const { t: tr } = useI18n();
  const settings = useAppSettings();
  const silentTheme = getResolvedTheme();
  const calm = Boolean(settings.ui?.calmMode) || prefersReducedMotion();
  const swarm = useSwarmStore();
  const list = useAgentsList();
  const mission = activeMission(swarm.store);
  const [map, setMap] = useState<MapPayload | null>(null);
  const [mapLoading, setMapLoading] = useState(false);
  const [mapError, setMapError] = useState<string | null>(null);
  const [selectedUnitId, setSelectedUnitId] = useState<string | null>(null);
  const [missionError, setMissionError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newMissionOpen, setNewMissionOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const [deployOpen, setDeployOpen] = useState(false);
  const [deployTitle, setDeployTitle] = useState("");
  const [deployPrompt, setDeployPrompt] = useState("");
  const [deployRole, setDeployRole] = useState<SwarmRole>("engineer");
  const [deployAgent, setDeployAgent] = useState<string>("");
  const [deploySector, setDeploySector] = useState("");
  const [deployError, setDeployError] = useState<string | null>(null);
  const [deploying, setDeploying] = useState(false);
  const [orderText, setOrderText] = useState("");
  const [orderSending, setOrderSending] = useState(false);
  const [orderError, setOrderError] = useState<string | null>(null);
  const [radioKind, setRadioKind] = useState<string>("all");
  const [radioSelectedOnly, setRadioSelectedOnly] = useState(false);
  const [phaseFilter, setPhaseFilter] = useState<MissionPhaseId | null>(null);
  const [replayEventId, setReplayEventId] = useState<string | null>(null);
  const [replayCheckpoint, setReplayCheckpoint] = useState<SwarmCheckpoint | null>(null);
  const [replayLoading, setReplayLoading] = useState(false);
  const [replayError, setReplayError] = useState<string | null>(null);
  const [sectorSaving, setSectorSaving] = useState(false);

  const installedAgents = useMemo(
    () => agents.filter((a) => a.installed),
    [agents],
  );
  const selectedUnit = useMemo(
    () => unitById(mission, selectedUnitId),
    [mission, selectedUnitId],
  );

  // Load swarm state + graph map + runs.
  useEffect(() => {
    void refreshSwarm().catch(() => {});
    void refreshRuns().catch(() => {});
  }, [projectRoot, refreshTick]);

  useEffect(() => {
    let alive = true;
    setMapLoading(true);
    setMapError(null);
    getMap(2)
      .then((payload) => {
        if (!alive) return;
        setMap(payload ?? null);
        setMapLoading(false);
      })
      .catch((e) => {
        if (!alive) return;
        setMap(null);
        setMapError(errMsg(e));
        setMapLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [projectRoot, refreshTick]);

  // Recompute changed files / conflicts when runs settle + periodic patrol.
  const runsKey = useMemo(
    () => list.runs.map((r) => `${r.id}:${r.status}`).join("|"),
    [list.runs],
  );
  useEffect(() => {
    if (!mission?.id) return;
    void refreshSwarmMissionAction(mission.id).catch(() => {});
  }, [mission?.id, runsKey]);
  useEffect(() => {
    if (!mission?.id || mission.status !== "active") return;
    const timer = window.setInterval(() => {
      void refreshSwarmMissionAction(mission.id).catch(() => {});
    }, 8000);
    return () => window.clearInterval(timer);
  }, [mission?.id, mission?.status]);

  // Keep selected unit valid.
  useEffect(() => {
    if (!mission) {
      setSelectedUnitId(null);
      return;
    }
    if (selectedUnitId && !mission.units.some((u) => u.id === selectedUnitId)) {
      setSelectedUnitId(null);
    }
  }, [mission, selectedUnitId]);

  const layout = useMemo(() => buildTacticalLayout(mission, map), [mission, map]);
  const missionUnitsById = useMemo(() => {
    const mapUnits = new Map<string, SwarmUnit>();
    for (const u of mission?.units ?? []) mapUnits.set(u.id, u);
    return mapUnits;
  }, [mission]);

  const flowNodes = useMemo<FlowNode[]>(() => {
    const nodes: FlowNode[] = [
      {
        id: layout.command.id,
        type: "command",
        position: { x: layout.command.x, y: layout.command.y },
        data: { label: layout.command.label },
        style: { width: layout.command.width, height: layout.command.height },
        draggable: false,
        selectable: false,
      },
    ];
    for (const sector of layout.sectors) {
      const callsigns = (mission?.units ?? [])
        .filter((u) => sector.unitIds.includes(u.id))
        .map((u) => u.callsign);
      nodes.push({
        id: sector.id,
        type: "sector",
        position: { x: sector.x, y: sector.y },
        data: { sector, callsigns },
        style: { width: sector.width, height: sector.height },
        draggable: false,
        selectable: false,
      });
    }
    for (const unit of layout.units) {
      const full = missionUnitsById.get(unit.unitId);
      if (!full) continue;
      nodes.push({
        id: unit.id,
        type: "unit",
        position: { x: unit.x, y: unit.y },
        data: { unit: full, selected: selectedUnitId === unit.unitId },
        style: { width: unit.width, height: unit.height },
        draggable: false,
        selectable: true,
      });
    }
    return nodes;
  }, [layout, mission, missionUnitsById, selectedUnitId]);

  const flowEdges = useMemo<FlowEdge[]>(() => {
    const active = new Set<string>([
      "engaged",
      "verifying",
      "awaiting_signoff",
      "failed",
    ]);
    return layout.links.map((link: TacticalLink) => {
      const conflict = link.kind === "conflict";
      const color = conflict
        ? link.severity === "red"
          ? "var(--red)"
          : "var(--amber)"
        : link.kind === "verify"
          ? "var(--green)"
          : link.kind === "intel"
            ? "var(--purple)"
            : "var(--teal)";
      const sourceUnitId = link.source.startsWith("unit:") ? link.source.slice(5) : null;
      const targetUnitId = link.target.startsWith("unit:") ? link.target.slice(5) : null;
      const sourceStatus = sourceUnitId ? missionUnitsById.get(sourceUnitId)?.status : "active";
      const targetStatus = targetUnitId ? missionUnitsById.get(targetUnitId)?.status : "active";
      const animated =
        !calm &&
        (conflict ||
          (sourceStatus ? active.has(sourceStatus) : true) ||
          (targetStatus ? active.has(targetStatus) : true));
      return {
        id: link.id,
        source: link.source,
        target: link.target,
        label: link.label,
        animated,
        selectable: false,
        style: {
          stroke: color,
          strokeWidth: conflict ? 2 : 1.5,
          strokeDasharray: conflict ? "6 4" : link.kind === "intel" ? "3 3" : undefined,
          opacity: conflict ? 0.95 : 0.65,
        },
        labelStyle: {
          fill: color,
          fontSize: 9,
          fontFamily: "var(--font-mono)",
          fontWeight: 600,
        },
        labelBgStyle: { fill: "transparent" },
      } as FlowEdge;
    });
  }, [layout.links, missionUnitsById, calm]);

  const activeUnitsList = useMemo(() => activeUnits(mission), [mission]);
  const conflicts = useMemo(() => conflictSummary(mission?.conflicts), [mission]);
  const phases = useMemo(() => missionPhaseStates(mission), [mission]);
  const currentPhase = useMemo(() => currentMissionPhase(mission), [mission]);

  const phaseKinds = useMemo<Record<MissionPhaseId, string[]> | null>(() => {
    if (!phaseFilter) return null;
    switch (phaseFilter) {
      case "brief":
        return { brief: ["mission", "order"], recon: [], execute: [], verify: [], signoff: [] };
      case "recon":
        return { brief: [], recon: ["deploy", "intel", "status"], execute: [], verify: [], signoff: [] };
      case "execute":
        return { brief: [], recon: [], execute: ["deploy", "status", "conflict", "gate", "checkpoint"], verify: [], signoff: [] };
      case "verify":
        return { brief: [], recon: [], execute: [], verify: ["verification", "status", "gate", "checkpoint"], signoff: [] };
      case "signoff":
        return { brief: [], recon: [], execute: [], verify: [], signoff: ["signoff", "gate", "stop", "complete", "mission", "checkpoint"] };
    }
  }, [phaseFilter]);

  const radioEvents = useMemo(() => {
    const events = filterMissionEvents(mission?.events, {
      kind: radioKind === "all" ? null : radioKind,
      unitId: radioSelectedOnly ? selectedUnitId : null,
    });
    const filtered = phaseKinds
      ? events.filter((ev) => (phaseKinds[phaseFilter as MissionPhaseId] ?? []).includes(ev.kind))
      : events;
    return [...filtered].sort((a, b) => b.ts - a.ts || b.id.localeCompare(a.id)).slice(0, 160);
  }, [mission?.events, radioKind, radioSelectedOnly, selectedUnitId, phaseFilter, phaseKinds]);

  const kindOptions = useMemo(() => {
    const present = new Set<string>((mission?.events ?? []).map((e) => e.kind));
    return [
      "all",
      ...[
        "mission",
        "deploy",
        "status",
        "conflict",
        "gate",
        "verification",
        "signoff",
        "stop",
        "complete",
        "checkpoint",
      ].filter((k) => present.has(k)),
    ];
  }, [mission?.events]);

  const handleCreateMission = useCallback(async (objective: string, title: string) => {
    setCreating(true);
    setMissionError(null);
    try {
      const created = await createSwarmMissionAction(objective, title || null);
      setNewMissionOpen(false);
      setPhaseFilter(null);
      setRadioKind("all");
      setSelectedUnitId(null);
      void created;
    } catch (e) {
      setMissionError(errMsg(e));
    } finally {
      setCreating(false);
    }
  }, []);

  const handleStatus = async (status: string) => {
    if (!mission) return;
    setBusyAction(`status:${status}`);
    setMissionError(null);
    try {
      await setSwarmMissionStatusAction(mission.id, status);
    } catch (e) {
      setMissionError(errMsg(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRefreshMission = async () => {
    if (!mission) return;
    setBusyAction("refresh");
    setMissionError(null);
    try {
      await refreshSwarmMissionAction(mission.id);
    } catch (e) {
      setMissionError(errMsg(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleAllStop = async () => {
    if (!mission) return;
    if (!confirmStop) {
      setConfirmStop(true);
      return;
    }
    setBusyAction("stop");
    setMissionError(null);
    setConfirmStop(false);
    try {
      await allStopSwarmAction(mission.id);
    } catch (e) {
      setMissionError(errMsg(e));
    } finally {
      setBusyAction(null);
    }
  };

  const closeReplay = () => {
    setReplayEventId(null);
    setReplayCheckpoint(null);
    setReplayLoading(false);
    setReplayError(null);
  };

  const handleRadioEventClick = (ev: SwarmEvent) => {
    setReplayEventId(ev.id);
    if (ev.unitId) setSelectedUnitId(ev.unitId);
    const meta = ev.meta ?? null;
    const checkpointId =
      meta && typeof meta.checkpointId === "string" ? meta.checkpointId : null;
    if (!checkpointId || !mission) {
      setReplayCheckpoint(null);
      setReplayLoading(false);
      setReplayError(null);
      return;
    }
    setReplayCheckpoint(null);
    setReplayError(null);
    setReplayLoading(true);
    void loadSwarmCheckpointAction(mission.id, checkpointId)
      .then((cp) => {
        setReplayCheckpoint(cp);
        if (!cp) setReplayError(tr("Checkpoint snapshot not found"));
      })
      .catch((e) => setReplayError(errMsg(e)))
      .finally(() => setReplayLoading(false));
  };

  const handleDeploy = async (e: FormEvent) => {
    e.preventDefault();
    if (!mission) return;
    setDeployError(null);
    const agent = deployAgent || selectedAgent || installedAgents[0]?.id || "";
    if (!agent) {
      setDeployError(tr("Install a coding agent first."));
      return;
    }
    if (!deployTitle.trim() || !deployPrompt.trim()) {
      setDeployError(tr("Title and prompt are required."));
      return;
    }
    setDeploying(true);
    try {
      const sectorPaths = deploySector
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      await startRun({
        title: deployTitle.trim(),
        prompt: deployPrompt.trim(),
        agent: agent as AgentId,
        model: getModelForAgent(agent as AgentId),
        missionId: mission.id,
        role: deployRole,
        sectorPaths: sectorPaths.length > 0 ? sectorPaths : null,
      });
      setDeployTitle("");
      setDeployPrompt("");
      setDeploySector("");
      setDeployOpen(false);
      void refreshSwarm();
    } catch (err) {
      setDeployError(errMsg(err));
    } finally {
      setDeploying(false);
    }
  };

  const handleReassignSector = async (unit: SwarmUnit, sectorPaths: string[]) => {
    if (!mission) return;
    setSectorSaving(true);
    setMissionError(null);
    try {
      await setSwarmUnitSectorAction(mission.id, unit.id, sectorPaths);
    } catch (e) {
      setMissionError(errMsg(e));
    } finally {
      setSectorSaving(false);
    }
  };

  const handleSendOrder = async (unit: SwarmUnit, order: string) => {
    if (!mission || !order.trim()) return;
    const agent = unit.agent || selectedAgent || installedAgents[0]?.id || "";
    if (!agent) {
      setOrderError(tr("Install a coding agent first."));
      return;
    }
    setOrderSending(true);
    setOrderError(null);
    try {
      await startRun({
        title: `Order → ${unit.callsign}`,
        prompt: `Direct order from Human Commander to ${unit.callsign}:\n${order.trim()}\n\nContinue in the existing worktree (${unit.branch}) and report results.`,
        worktreePath: unit.worktreePath || null,
        agent: agent as AgentId,
        model: unit.model ?? getModelForAgent(agent as AgentId),
        missionId: mission.id,
        role: unit.role,
        sectorPaths: unit.sectorPaths.length > 0 ? unit.sectorPaths : null,
      });
      setOrderText("");
      void refreshSwarm();
    } catch (err) {
      setOrderError(errMsg(err));
    } finally {
      setOrderSending(false);
    }
  };

  const handleNodeClick = useCallback(
    (_: unknown, node: FlowNode) => {
      if (node.type === "unit") {
        const data = node.data as UnitNodeData;
        setSelectedUnitId(data.unit?.id ?? null);
      }
    },
    [],
  );

  if (swarm.loading && !swarm.loaded) {
    return (
      <div className="tactical-view">
        <div className="tactical-loading" role="status">
          <LoaderCircle size={16} className="spin" aria-hidden="true" />
          <span>{tr("Loading tactical operations center…")}</span>
        </div>
      </div>
    );
  }

  return (
    <div className={`tactical-view${calm ? " is-calm" : ""}`} data-theme={silentTheme}>
      <header className="tactical-hud">
        <div className="tactical-hud-main">
          <div className="tactical-hud-title">
            <span className="tactical-eyebrow">{tr("Tactical Operations Center")}</span>
            {mission ? (
              <>
                <h2 title={mission.objective}>{mission.title}</h2>
                <p className="tactical-objective" title={mission.objective}>
                  {mission.objective}
                </p>
              </>
            ) : (
              <h2>{tr("No active mission")}</h2>
            )}
          </div>
          {mission ? (
            <div className="tactical-hud-status">
              <span className={`tactical-status-pill is-${mission.status}`}>
                {tr("Mission")} · {mission.status.toUpperCase()}
              </span>
              <span
                className={`tactical-alert-pill is-level-${mission.alertLevel}`}
                title={alertLevelLabel(mission.alertLevel)}
              >
                {alertLevelLabel(mission.alertLevel)}
              </span>
              <span className="tactical-hud-metric" title={tr("Active units")}>
                <Users size={12} aria-hidden="true" />
                {activeUnitsList.length}/{mission.units.length} {tr("active")}
              </span>
              {conflicts.red + conflicts.amber > 0 ? (
                <span className={`tactical-conflict-pill${conflicts.red > 0 ? " is-red" : " is-amber"}`}>
                  <AlertTriangle size={11} aria-hidden="true" />
                  {conflicts.red + conflicts.amber} {tr("conflict(s)")}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="tactical-hud-actions">
          {swarm.store.missions.length > 1 ? (
            <select
              className="tactical-select"
              aria-label={tr("Select mission")}
              value={mission?.id ?? ""}
              onChange={(e) => {
                selectSwarmMission(e.target.value);
                setSelectedUnitId(null);
                setPhaseFilter(null);
              }}
            >
              {swarm.store.missions.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.title}
                </option>
              ))}
            </select>
          ) : null}
          {mission ? (
            <>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => void handleRefreshMission()}
                disabled={busyAction === "refresh"}
                title={tr("Refresh changed files, conflicts and gates")}
              >
                <RefreshCw
                  size={12}
                  className={busyAction === "refresh" ? "spin" : ""}
                  aria-hidden="true"
                />
                {tr("Patrol")}
              </button>
              {mission.status === "active" ? (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => void handleStatus("paused")}
                  disabled={Boolean(busyAction)}
                  title={tr("Pause mission")}
                >
                  <Pause size={12} aria-hidden="true" /> {tr("Pause")}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => void handleStatus("active")}
                  disabled={Boolean(busyAction)}
                  title={tr("Resume mission")}
                >
                  <Play size={12} aria-hidden="true" /> {tr("Resume")}
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setDeployOpen((v) => !v)}
                title={tr("Deploy a new unit to this mission")}
              >
                <Plus size={12} aria-hidden="true" /> {tr("Deploy unit")}
              </button>
              <button
                type="button"
                className={`btn btn-sm tactical-stop-btn${confirmStop ? " is-confirming" : ""}`}
                onClick={() => void handleAllStop()}
                disabled={busyAction === "stop"}
                title={tr("ALL STOP: halt every active unit immediately")}
              >
                <Square size={11} aria-hidden="true" />
                {confirmStop ? tr("CONFIRM ALL STOP") : tr("ALL STOP")}
              </button>
            </>
          ) : null}
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setNewMissionOpen((v) => !v)}
            title={tr("New mission")}
          >
            <Plus size={12} aria-hidden="true" /> {tr("New mission")}
          </button>
        </div>
      </header>

      {missionError || agentsError || swarm.error ? (
        <div className="tactical-banner is-error" role="alert">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>{missionError || agentsError || swarm.error}</span>
          <button type="button" className="link-btn" onClick={() => setMissionError(null)}>
            {tr("Dismiss")}
          </button>
        </div>
      ) : null}

      {newMissionOpen ? (
        <div className="tactical-new-mission-panel">
          <button
            type="button"
            className="icon-btn icon-btn--sm tactical-panel-close"
            onClick={() => setNewMissionOpen(false)}
            aria-label={tr("Close")}
            title={tr("Close")}
          >
            <X size={13} />
          </button>
          <MissionLauncher busy={creating} error={missionError} onCreate={(o, ti) => void handleCreateMission(o, ti)} />
        </div>
      ) : null}

      {deployOpen && mission ? (
        <form className="tactical-deploy-panel" onSubmit={handleDeploy} aria-label={tr("Deploy unit")}>
          <div className="tactical-deploy-head">
            <span className="section-label">{tr("Deploy unit")}</span>
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              onClick={() => setDeployOpen(false)}
              aria-label={tr("Close")}
            >
              <X size={13} />
            </button>
          </div>
          <div className="tactical-deploy-grid">
            <label className="tactical-field">
              <span>{tr("Role")}</span>
              <select
                className="agents-select"
                value={deployRole}
                onChange={(e) => setDeployRole(e.target.value as SwarmRole)}
                disabled={deploying}
              >
                {ROLE_OPTIONS.map((r) => (
                  <option key={r.id} value={r.id}>
                    {SWARM_ROLE_LABELS[r.id] ?? r.id}
                  </option>
                ))}
              </select>
            </label>
            <label className="tactical-field">
              <span>{tr("Agent")}</span>
              <select
                className="agents-select"
                value={deployAgent || selectedAgent || installedAgents[0]?.id || ""}
                onChange={(e) => setDeployAgent(e.target.value)}
                disabled={deploying || installedAgents.length === 0}
              >
                {installedAgents.length === 0 ? (
                  <option value="">{tr("No agent installed")}</option>
                ) : (
                  installedAgents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))
                )}
              </select>
            </label>
            <label className="tactical-field tactical-field--wide">
              <span>{tr("Title")}</span>
              <input
                className="agents-input"
                value={deployTitle}
                onChange={(e) => setDeployTitle(e.target.value)}
                placeholder={tr("e.g. Harden indexer paths")}
                disabled={deploying}
                autoComplete="off"
              />
            </label>
            <label className="tactical-field tactical-field--wide">
              <span>{tr("Sector paths")} <em>{tr("optional, comma separated")}</em></span>
              <input
                className="agents-input agents-input--mono"
                value={deploySector}
                onChange={(e) => setDeploySector(e.target.value)}
                placeholder="src-tauri/crates/core, src/lib"
                disabled={deploying}
                autoComplete="off"
              />
            </label>
            <label className="tactical-field tactical-field--wide">
              <span>{tr("Orders / prompt")}</span>
              <textarea
                className="agents-textarea"
                rows={3}
                value={deployPrompt}
                onChange={(e) => setDeployPrompt(e.target.value)}
                placeholder={tr("Clear, self-contained objective for this unit…")}
                disabled={deploying}
                spellCheck={false}
              />
            </label>
          </div>
          {deployError ? (
            <div className="agents-form-error" role="alert">
              <AlertTriangle size={12} aria-hidden="true" /> <span>{deployError}</span>
            </div>
          ) : null}
          <div className="tactical-deploy-actions">
            <button
              type="button"
              className="btn btn-quiet btn-sm"
              onClick={() => setDeployOpen(false)}
              disabled={deploying}
            >
              {tr("Cancel")}
            </button>
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={deploying || installedAgents.length === 0}
            >
              {deploying ? (
                <LoaderCircle size={12} className="spin" aria-hidden="true" />
              ) : (
                <Play size={12} aria-hidden="true" />
              )}
              {deploying ? tr("Deploying…") : tr("Deploy")}
            </button>
          </div>
        </form>
      ) : null}

      {!mission ? (
        <div className="tactical-empty-wrap">
          <MissionLauncher busy={creating} error={missionError} onCreate={(o, ti) => void handleCreateMission(o, ti)} />
        </div>
      ) : (
        <div className="tactical-body">
          <section className="tactical-map-panel" aria-label={tr("Tactical codebase map")}>
            <div className="tactical-map-head">
              <div>
                <span className="section-label">{tr("Tactical codebase map")}</span>
                <span className="tactical-map-sub">
                  {mapLoading
                    ? tr("Loading sectors…")
                    : mapError
                      ? tr("Map unavailable: {error}", { error: mapError })
                      : tr("{n} sector(s) · click a unit token to inspect or issue orders", {
                          n: layout.sectors.length,
                        })}
                </span>
              </div>
              <div className="tactical-legend">
                <span><i className="tactical-legend-dot is-active" /> {tr("Engaged")}</span>
                <span><i className="tactical-legend-dot is-amber" /> {tr("Amber gate")}</span>
                <span><i className="tactical-legend-dot is-red" /> {tr("Red gate / conflict")}</span>
              </div>
            </div>
            <div className="tactical-map-canvas">
              <ReactFlowProvider>
                <ReactFlow
                  nodes={flowNodes}
                  edges={flowEdges}
                  nodeTypes={nodeTypes}
                  onNodeClick={handleNodeClick}
                  nodesDraggable={false}
                  nodesConnectable={false}
                  elementsSelectable
                  onlyRenderVisibleElements
                  panOnScroll={false}
                  zoomOnScroll
                  zoomOnPinch
                  minZoom={0.3}
                  maxZoom={1.5}
                  fitView
                  fitViewOptions={{ padding: 0.14, maxZoom: 1.1 }}
                  colorMode={silentTheme}
                  deleteKeyCode={null}
                  selectionKeyCode={null}
                  multiSelectionKeyCode={null}
                  proOptions={{ hideAttribution: true }}
                  aria-label={tr("Tactical operations map")}
                >
                  <Background
                    variant={BackgroundVariant.Lines}
                    gap={28}
                    size={1}
                    color={silentTheme === "dark" ? "#29271f" : "#ddd8ca"}
                  />
                  <Controls showInteractive={false} position="bottom-left" />
                  <FitOnLayout fitKey={`${mission.id}:${layout.sectors.length}:${layout.units.length}`} />
                </ReactFlow>
              </ReactFlowProvider>
            </div>
            <div className="tactical-timeline" aria-label={tr("Mission phases timeline")}>
              {phases.map((phase) => (
                <button
                  key={phase.id}
                  type="button"
                  className={`tactical-phase is-${phase.state}${currentPhase === phase.id ? " is-current" : ""}${
                    phaseFilter === phase.id ? " is-filtered" : ""
                  }`}
                  onClick={() => setPhaseFilter((cur) => (cur === phase.id ? null : phase.id))}
                  title={tr("Click to replay the {phase} phase events", { phase: tr(phase.labelKey) })}
                  aria-pressed={phaseFilter === phase.id}
                >
                  <span className="tactical-phase-dot" aria-hidden="true">
                    {phase.state === "done" ? <Check size={9} /> : null}
                  </span>
                  <span>{tr(phase.labelKey)}</span>
                </button>
              ))}
              {phaseFilter ? (
                <button
                  type="button"
                  className="link-btn tactical-phase-clear"
                  onClick={() => setPhaseFilter(null)}
                >
                  {tr("Show all timeline")}
                </button>
              ) : null}
            </div>
          </section>

          <aside className="tactical-side">
            <section
              className="tactical-inspector"
              aria-label={tr("Unit inspector")}
              hidden={Boolean(replayLoading || replayError || replayCheckpoint)}
            >
              <div className="tactical-side-head">
                <span className="section-label">{tr("Unit inspector")}</span>
                {selectedUnit ? (
                  <button
                    type="button"
                    className="icon-btn icon-btn--sm"
                    onClick={() => setSelectedUnitId(null)}
                    title={tr("Back to mission overview")}
                    aria-label={tr("Back to mission overview")}
                  >
                    <X size={12} />
                  </button>
                ) : null}
              </div>
              {selectedUnit ? (
                <UnitInspector
                  unit={selectedUnit}
                  mission={mission}
                  orderText={orderText}
                  onOrderText={setOrderText}
                  orderSending={orderSending}
                  orderError={orderError}
                  onSendOrder={(order) => void handleSendOrder(selectedUnit, order)}
                  onReassignSector={(paths) => void handleReassignSector(selectedUnit, paths)}
                  sectorSaving={sectorSaving}
                  onOpenReview={onOpenReview}
                  onFocusRun={onFocusRun}
                  onRefresh={() => void handleRefreshMission()}
                />
              ) : (
                <div className="tactical-mission-overview">
                  <div className="tactical-overview-grid">
                    <div>
                      <span>{tr("Units")}</span>
                      <strong>{mission.units.length}</strong>
                    </div>
                    <div>
                      <span>{tr("Engaged")}</span>
                      <strong>{activeUnitsList.length}</strong>
                    </div>
                    <div>
                      <span>{tr("Conflicts")}</span>
                      <strong>{mission.conflicts.length}</strong>
                    </div>
                    <div>
                      <span>{tr("Alert")}</span>
                      <strong>{mission.alertLevel}</strong>
                    </div>
                  </div>
                  {mission.conflicts.length > 0 ? (
                    <ul className="tactical-conflicts">
                      {mission.conflicts.map((c) => (
                        <li key={c.id} className={`tactical-conflict is-${c.severity}`}>
                          <AlertTriangle size={11} aria-hidden="true" />
                          <span>{c.message}</span>
                          {c.unitIds[0] ? (
                            <button
                              type="button"
                              className="link-btn"
                              onClick={() => setSelectedUnitId(c.unitIds[0])}
                            >
                              {tr("Inspect")}
                            </button>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  <div className="tactical-roe" aria-label={tr("Rules of Engagement")}>
                    <span className="tactical-roe-title">{tr("Rules of Engagement")}</span>
                    <span className="tactical-roe-chip is-green">
                      {tr("GREEN Autonomous")}
                    </span>
                    <span className="tactical-roe-chip is-amber">
                      {tr("AMBER Notify & Pause")}
                    </span>
                    <span className="tactical-roe-chip is-red">
                      {tr("RED Human Authorization")}
                    </span>
                  </div>
                  <div className="tactical-unit-list" role="list" aria-label={tr("Mission units")}>
                    {mission.units.length === 0 ? (
                      <p className="tactical-muted">
                        {tr("No units deployed yet. Use Deploy unit or spawn tasks from the Manager.")}
                      </p>
                    ) : (
                      mission.units.map((u) => (
                        <button
                          key={u.id}
                          type="button"
                          role="listitem"
                          className={`tactical-unit-row is-${u.gate}`}
                          onClick={() => setSelectedUnitId(u.id)}
                        >
                          <span className={`tactical-unit-dot is-${u.gate}`} aria-hidden="true" />
                          <span className="tactical-unit-row-copy">
                            <strong>{u.callsign}</strong>
                            <span>{SWARM_ROLE_LABELS[u.role] ?? u.role} · {u.status}</span>
                          </span>
                          <ArrowRight size={11} aria-hidden="true" />
                        </button>
                      ))
                    )}
                  </div>
                </div>
              )}
            </section>

            {replayLoading || replayError || replayCheckpoint ? (
              <section
                className="tactical-inspector tactical-replay-panel"
                aria-label={tr("Checkpoint replay")}
              >
                <CheckpointReplayInspector
                  checkpoint={replayCheckpoint}
                  loading={replayLoading}
                  error={replayError}
                  onClose={closeReplay}
                />
              </section>
            ) : null}

            <section className="tactical-radio" aria-label={tr("Radio / event log")}>
              <div className="tactical-side-head">
                <span className="section-label">{tr("Radio / event log")}</span>
                <span className="tactical-radio-count">{radioEvents.length}</span>
              </div>
              <div className="tactical-radio-filters">
                <select
                  className="tactical-select tactical-radio-kind"
                  aria-label={tr("Filter events by kind")}
                  value={radioKind}
                  onChange={(e) => setRadioKind(e.target.value)}
                >
                  {kindOptions.map((kind) => (
                    <option key={kind} value={kind}>
                      {kind === "all" ? tr("All events") : tr(SWARM_EVENT_KIND_LABELS[kind] ?? kind)}
                    </option>
                  ))}
                </select>
                {selectedUnitId ? (
                  <button
                    type="button"
                    className={`tactical-filter-chip${radioSelectedOnly ? " is-active" : ""}`}
                    onClick={() => setRadioSelectedOnly((v) => !v)}
                    aria-pressed={radioSelectedOnly}
                  >
                    {selectedUnit?.callsign ?? tr("Selected unit")}
                  </button>
                ) : null}
                {phaseFilter ? (
                  <span className="tactical-filter-chip is-active">
                    {tr(phases.find((p) => p.id === phaseFilter)?.labelKey ?? phaseFilter)}
                  </span>
                ) : null}
              </div>
              {replayEventId ? (
                <div className="tactical-replay-note" role="status">
                  <Clock size={11} aria-hidden="true" />
                  <span>
                    {tr("Inspecting checkpoint {time}", {
                      time: clockTime(
                        mission.events.find((e) => e.id === replayEventId)?.ts ?? Date.now(),
                      ),
                    })}
                  </span>
                  <button
                    type="button"
                    className="link-btn"
                    onClick={closeReplay}
                  >
                    {tr("Back to live")}
                  </button>
                </div>
              ) : null}
              <ol className="tactical-radio-feed">
                {radioEvents.length === 0 ? (
                  <li className="tactical-muted">{tr("No radio traffic matching this filter.")}</li>
                ) : (
                  radioEvents.map((ev) => {
                    const owner = ev.unitId ? missionUnitsById.get(ev.unitId) : null;
                    return (
                      <li
                        key={ev.id}
                        className={`tactical-radio-row is-${ev.kind}${replayEventId === ev.id ? " is-replay" : ""}`}
                      >
                        <button
                          type="button"
                          className="tactical-radio-main"
                          onClick={() => handleRadioEventClick(ev)}
                          title={`${clockTime(ev.ts)} · ${ev.kind} · ${ev.message}`}
                        >
                          <span className="tactical-radio-time">{clockTime(ev.ts)}</span>
                          <span className={`tactical-radio-kind-badge is-${ev.kind}`}>
                            {tr(SWARM_EVENT_KIND_LABELS[ev.kind] ?? ev.kind)}
                          </span>
                          {ev.callsign ? <span className="tactical-radio-callsign">{ev.callsign}</span> : null}
                          <span className="tactical-radio-message">{ev.message}</span>
                          {ev.gate ? (
                            <span
                              className={`tactical-radio-gate is-${ev.gate}`}
                              aria-label={ev.gate}
                            >
                              <span className="tactical-unit-dot" aria-hidden="true" />
                            </span>
                          ) : null}
                          {owner && replayEventId === ev.id ? (
                            <span className="tactical-radio-replay-tag">{tr("checkpoint")}</span>
                          ) : null}
                        </button>
                      </li>
                    );
                  })
                )}
              </ol>
            </section>
          </aside>
        </div>
      )}
    </div>
  );
}

/* ------------------------------ Unit inspector ------------------------------ */

function UnitInspector({
  unit,
  mission,
  orderText,
  onOrderText,
  orderSending,
  orderError,
  onSendOrder,
  onReassignSector,
  sectorSaving,
  onOpenReview,
  onFocusRun,
  onRefresh,
}: {
  unit: SwarmUnit;
  mission: SwarmMission;
  orderText: string;
  onOrderText: (value: string) => void;
  orderSending: boolean;
  orderError: string | null;
  onSendOrder: (order: string) => void;
  onReassignSector: (sectorPaths: string[]) => void;
  sectorSaving: boolean;
  onOpenReview: (worktreePath: string) => void;
  onFocusRun: (runId: string) => void;
  onRefresh: () => void;
}) {
  const { t: tr } = useI18n();
  const roleLabel = SWARM_ROLE_LABELS[unit.role] ?? unit.role;
  const [sectorDraft, setSectorDraft] = useState(unit.sectorPaths.join(", "));
  const sectorKey = unit.sectorPaths.join("|");
  useEffect(() => {
    setSectorDraft(unit.sectorPaths.join(", "));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unit.id, sectorKey]);
  return (
    <div className="tactical-unit-inspector">
      <div className="tactical-unit-head">
        <span className={`tactical-unit-badge is-${unit.role}`} aria-hidden="true">
          <Bot size={14} />
        </span>
        <div>
          <div className="tactical-unit-callsign-lg">{unit.callsign}</div>
          <div className="tactical-unit-sub">{roleLabel} · {unit.branch || tr("no branch")}</div>
        </div>
        <span className={`tactical-gate-badge is-${unit.gate}`}>
          <ShieldCheck size={11} aria-hidden="true" />
          {tr(unit.gate.toUpperCase())}
        </span>
      </div>
      <p className="tactical-unit-objective">{unit.title}</p>
      {unit.gateReason ? (
        <div className={`tactical-gate-reason is-${unit.gate}`}>
          <AlertTriangle size={11} aria-hidden="true" />
          <span>{unit.gateReason}</span>
        </div>
      ) : null}
      <dl className="tactical-facts">
        <div><dt>{tr("Status")}</dt><dd>{unit.status} · {unit.phase}</dd></div>
        <div><dt>{tr("Alert")}</dt><dd>{ALERT_LEVEL_LABELS[mission.alertLevel] ?? mission.alertLevel}</dd></div>
        <div>
          <dt>{tr("Agent")}</dt>
          <dd>
            <Bot size={10} aria-hidden="true" /> {agentDisplayName(unit.agent)}
            {unit.model ? ` · ${unit.model}` : ""}
          </dd>
        </div>
        <div>
          <dt>{tr("Worktree")}</dt>
          <dd title={unit.worktreePath || undefined}>{shortenPath(unit.worktreePath || "—", 36)}</dd>
        </div>
        <div>
          <dt>{tr("Sector")}</dt>
          <dd className="tactical-fact-mono">
            {unit.sectorPaths.length > 0 ? unit.sectorPaths.join(", ") : tr("unassigned")}
            <details className="tactical-sector-edit">
              <summary>{tr("Reassign sector")}</summary>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (sectorSaving) return;
                  onReassignSector(
                    sectorDraft
                      .split(/[\n,]+/)
                      .map((s) => s.trim())
                      .filter(Boolean),
                  );
                }}
              >
                <input
                  className="agents-input agents-input--mono"
                  value={sectorDraft}
                  onChange={(e) => setSectorDraft(e.target.value)}
                  placeholder="src/lib, src-tauri/crates/core"
                  disabled={sectorSaving}
                  aria-label={tr("Sector paths")}
                />
                <button type="submit" className="btn btn-primary btn-sm" disabled={sectorSaving}>
                  {sectorSaving ? tr("Saving…") : tr("Save")}
                </button>
              </form>
            </details>
          </dd>
        </div>
        <div>
          <dt>{tr("Changed files")}</dt>
          <dd>
            {unit.changedFiles.length > 0 ? (
              <details className="tactical-changed-files">
                <summary>{tCount(unit.changedFiles.length, "{n} file", "{n} files")}</summary>
                <ul>
                  {unit.changedFiles.slice(0, 30).map((f) => (
                    <li key={f}><FileCode size={10} aria-hidden="true" /> {shortenPath(f, 34)}</li>
                  ))}
                </ul>
              </details>
            ) : (
              tr("none yet")
            )}
          </dd>
        </div>
        {unit.lastActivity ? (
          <div><dt>{tr("Last activity")}</dt><dd>{unit.lastActivity}</dd></div>
        ) : null}
        <div>
          <dt>{tr("Updated")}</dt>
          <dd>{formatRelativeTime(unit.updatedAt)}</dd>
        </div>
      </dl>
      <div className="tactical-unit-actions">
        {unit.worktreePath ? (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => onOpenReview(unit.worktreePath)}
            title={tr("Promote this worktree into Human Review triage")}
          >
            <GitPullRequest size={12} aria-hidden="true" /> {tr("Open in Review")}
          </button>
        ) : null}
        {unit.runId ? (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => onFocusRun(unit.runId as string)}
            title={tr("Show this unit's live run log")}
          >
            <GitBranch size={12} aria-hidden="true" /> {tr("Focus run")}
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={onRefresh}
          title={tr("Refresh unit activity")}
        >
          <RefreshCw size={12} aria-hidden="true" /> {tr("Patrol")}
        </button>
      </div>
      <form
        className="tactical-order-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!orderText.trim() || orderSending) return;
          onSendOrder(orderText.trim());
        }}
      >
        <label className="tactical-field" htmlFor={`tactical-order-${unit.id}`}>
          <span>{tr("Direct order")}</span>
          <textarea
            id={`tactical-order-${unit.id}`}
            className="agents-textarea"
            rows={2}
            value={orderText}
            onChange={(e) => onOrderText(e.target.value)}
            placeholder={tr("Targeted order for this unit…")}
            disabled={orderSending}
            spellCheck={false}
          />
        </label>
        {orderError ? (
          <div className="agents-form-error" role="alert">
            <AlertTriangle size={12} aria-hidden="true" /> <span>{orderError}</span>
          </div>
        ) : null}
        <button
          type="submit"
          className="btn btn-primary btn-sm"
          disabled={!orderText.trim() || orderSending}
        >
          {orderSending ? (
            <LoaderCircle size={12} className="spin" aria-hidden="true" />
          ) : (
            <Send size={12} aria-hidden="true" />
          )}
          {orderSending ? tr("Transmitting…") : tr("Send order")}
        </button>
      </form>
    </div>
  );
}

/* --------------------------- Checkpoint replay UI --------------------------- */

function CheckpointReplayInspector({
  checkpoint,
  loading,
  error,
  onClose,
}: {
  checkpoint: SwarmCheckpoint | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
}) {
  const { t: tr } = useI18n();
  const riskMap = useMemo(() => {
    const map = new Map<string, ReviewRiskAssessment>();
    for (const item of checkpoint?.risk ?? []) map.set(item.symbolId, item);
    return map;
  }, [checkpoint?.risk]);
  const summary = useMemo(() => summarizeCheckpoint(checkpoint), [checkpoint]);
  const validation: ReviewValidation | null = checkpoint?.validation ?? null;
  return (
    <div className="tactical-replay">
      <div className="tactical-side-head">
        <span className="section-label">{tr("Checkpoint replay")}</span>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={onClose}
          title={tr("Back to live")}
        >
          <X size={12} aria-hidden="true" /> {tr("Back to live")}
        </button>
      </div>
      {loading ? (
        <div className="tactical-muted" role="status">
          <LoaderCircle size={12} className="spin" aria-hidden="true" />{" "}
          {tr("Loading persisted checkpoint…")}
        </div>
      ) : error ? (
        <div className="agents-form-error" role="alert">
          <AlertTriangle size={12} aria-hidden="true" /> <span>{error}</span>
        </div>
      ) : checkpoint ? (
        <>
          <div className="tactical-replay-head">
            <div>
              <div className="tactical-unit-callsign-lg">{checkpoint.callsign || tr("Unit")}</div>
              <div className="tactical-unit-sub">
                <Clock size={10} aria-hidden="true" />{" "}
                {new Date(checkpoint.ts).toLocaleString()} · {checkpoint.runStatus || "—"} ·{" "}
                {checkpoint.branch || tr("no branch")}
              </div>
            </div>
            <span className={`tactical-gate-badge is-${checkpoint.gate || "green"}`}>
              <ShieldCheck size={11} aria-hidden="true" />{" "}
              {tr((checkpoint.gate || "green").toUpperCase())}
            </span>
          </div>
          <div className="tactical-replay-summary">
            <span>
              <FileCode size={10} aria-hidden="true" /> {summary.files} {tr("files")}
            </span>
            <span>
              <GitBranch size={10} aria-hidden="true" /> {summary.symbols} {tr("symbols")}
            </span>
            <span>
              {tr("rules")} {summary.rulesPassed}/{summary.rulesTotal}
            </span>
            {summary.highRisk > 0 ? (
              <span className="review-risk-pill is-high">
                {tr("High")} {summary.highRisk}
              </span>
            ) : null}
            {summary.conflicts > 0 ? (
              <span className="tactical-conflict-pill is-red">
                <AlertTriangle size={10} aria-hidden="true" /> {summary.conflicts}
              </span>
            ) : null}
          </div>
          <div className="tactical-replay-worktree" title={checkpoint.worktreePath}>
            <GitBranch size={10} aria-hidden="true" />{" "}
            <code>{shortenPath(checkpoint.worktreePath || "—", 42)}</code>
          </div>

          {checkpoint.conflicts && checkpoint.conflicts.length > 0 ? (
            <div className="tactical-replay-section">
              <div className="tactical-replay-section-title">{tr("Conflicts at checkpoint")}</div>
              <ul className="tactical-conflicts">
                {checkpoint.conflicts.map((c) => (
                  <li key={c.id} className={`tactical-conflict is-${c.severity}`}>
                    <AlertTriangle size={11} aria-hidden="true" />
                    <span>{c.message}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <div className="tactical-replay-section">
            <div className="tactical-replay-section-title">
              {tr("Validation / test output")}
              {validation ? (
                <span className={`review-risk-pill ${validation.passed ? "is-low" : "is-high"}`}>
                  {validation.passed ? tr("Passed") : tr("Failed")}
                </span>
              ) : null}
            </div>
            {!validation ? (
              <p className="tactical-muted">{tr("No validation results captured.")}</p>
            ) : validation.results.length === 0 ? (
              <p className="tactical-muted">{tr("No enabled rules ran.")}</p>
            ) : (
              <ul className="tactical-replay-validation-list">
                {validation.results.map((result) => (
                  <li
                    key={result.id}
                    className={`tactical-replay-validation is-${result.status}`}
                  >
                    <div className="tactical-replay-validation-head">
                      {result.status === "pass" ? (
                        <Check size={11} aria-hidden="true" />
                      ) : result.status === "fail" ? (
                        <AlertTriangle size={11} aria-hidden="true" />
                      ) : (
                        <Clock size={11} aria-hidden="true" />
                      )}
                      <strong>{result.title || result.id}</strong>
                      <span className="tactical-replay-validation-kind">{result.kind}</span>
                      <span className="tactical-replay-validation-status">
                        {tr(result.status.toUpperCase())}
                      </span>
                    </div>
                    {result.message ? (
                      <div className="tactical-replay-validation-msg">{result.message}</div>
                    ) : null}
                    {result.hits && result.hits.length > 0 ? (
                      <ul className="tactical-replay-hits">
                        {result.hits.slice(0, 8).map((hit, i) => (
                          <li key={i}>
                            <code>
                              {hit.file}:{hit.line}
                            </code>{" "}
                            {hit.text}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="tactical-replay-section">
            <div className="tactical-replay-section-title">
              {tr("Changed files")} <span>{checkpoint.files.length}</span>
            </div>
            {checkpoint.files.length === 0 ? (
              <p className="tactical-muted">{tr("No changed files in this snapshot.")}</p>
            ) : (
              <ul className="tactical-replay-files">
                {checkpoint.files.map((f) => (
                  <li key={f.path}>
                    <span className={`tactical-replay-file-status is-${f.status}`}>
                      {f.status}
                    </span>
                    <code>{f.path}</code>
                    <span className="review-add">+{f.additions}</span>
                    <span className="review-del">−{f.deletions}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="tactical-replay-section">
            <div className="tactical-replay-section-title">
              {tr("Changed symbols & diffs")} <span>{checkpoint.symbols.length}</span>
            </div>
            {checkpoint.symbols.length === 0 ? (
              <p className="tactical-muted">{tr("No changed symbols captured.")}</p>
            ) : (
              checkpoint.symbols.map((sym, idx) => {
                const risk = riskMap.get(sym.node.id);
                const firstOpen = idx === 0 || risk?.tier === "high";
                return (
                  <details
                    key={sym.node.id}
                    className="tactical-replay-symbol"
                    open={firstOpen}
                  >
                    <summary className="tactical-replay-symbol-head">
                      {risk ? (
                        <span className={`review-risk-pill is-${risk.tier}`}>
                          {tr(risk.tier.toUpperCase())} {risk.score}
                        </span>
                      ) : null}
                      <strong>{sym.node.name}</strong>
                      <span className="tactical-replay-symbol-meta">
                        {sym.change} · {shortenPath(sym.node.filePath, 30)}:{sym.node.startLine}
                      </span>
                      <span className="review-add">+{sym.additions}</span>
                      <span className="review-del">−{sym.deletions}</span>
                    </summary>
                    {risk?.failedRules && risk.failedRules.length > 0 ? (
                      <div className="tactical-replay-failed-rules">
                        {tr("Failed rules")}: {risk.failedRules.join(", ")}
                      </div>
                    ) : null}
                    {sym.diff.length === 0 ? (
                      <div className="tactical-muted">{tr("No line-level diff captured.")}</div>
                    ) : (
                      <div className="tactical-replay-diff">
                        {sym.diff.map((line, i) => (
                          <div
                            key={i}
                            className={`tactical-replay-diffline is-${line.kind}`}
                          >
                            <span className="tactical-replay-lineno">
                              {line.newLine ?? line.oldLine ?? ""}
                            </span>
                            <span className="tactical-replay-sign">
                              {line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}
                            </span>
                            <span className="tactical-replay-code">{line.text}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </details>
                );
              })
            )}
          </div>
          {checkpoint.changedSymbols && checkpoint.changedSymbols.length > 0 ? (
            <details className="tactical-replay-changed-symbols">
              <summary>{tr("Owned symbol keys")}</summary>
              <ul>
                {checkpoint.changedSymbols.map((k) => (
                  <li key={k}><code>{formatSymbolKey(k)}</code></li>
                ))}
              </ul>
            </details>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/* ----------------------------- Root export ------------------------------ */

export function TacticalOperationsView(props: TacticalMapViewProps) {
  return <TacticalMapView {...props} />;
}

/** Alias matching the plan's component name. */
export const TacticalMapViewAlias = TacticalOperationsView;

export default TacticalMapView;
