import { useMemo, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  Circle,
  Code2,
  Crosshair,
  Eye,
  FileCode,
  FilePlus2,
  FileX2,
  GitBranch,
  Maximize2,
  Plus,
  Radar,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import { useResizablePanel } from "../hooks/useResizablePanel";
import {
  computePathConflicts,
  sectorForFilePath,
  selectReviewSection,
  selectWatchedAgent,
  setEnlargedSector,
  setFilterTreeToWatched,
  setWatchMode,
  spawnDemoAgentTask,
  toggleReviewPathChecked,
  toggleWatchPanel,
  useAgentWorkspace,
  type ChangeStatus,
  type ReviewRiskLevel,
  type SymbolOpType,
} from "../lib/agentWorkspace";
import { PanelResizeHandle } from "./PanelResizeHandle";
import { PathText } from "./PathText";

interface AgentWatchPanelProps {
  hasSelection: boolean;
  onSwitchToInspector: () => void;
  onShowPlanGraph: () => void;
  onOpenFile: (filePath: string) => void;
  onFocusFileInGraph: (filePath: string) => void;
  onSelectFolder: (folderPath: string) => void;
}

function StatusGlyph({ status }: { status: ChangeStatus }) {
  if (status === "added") {
    return <FilePlus2 size={13} className="aw-status-icon is-added" />;
  }
  if (status === "deleted") {
    return <FileX2 size={13} className="aw-status-icon is-deleted" />;
  }
  return <FileCode size={13} className="aw-status-icon is-modified" />;
}

function OpBadge({ op }: { op: SymbolOpType }) {
  if (op === "add") return <span className="tac-op-tag is-add">+ ADD</span>;
  if (op === "delete") return <span className="tac-op-tag is-del">− DEL</span>;
  return <span className="tac-op-tag is-mod">~ MOD</span>;
}

function RiskPill({ risk }: { risk: ReviewRiskLevel }) {
  const cls =
    risk === "high" ? "pill--danger" : risk === "medium" ? "pill--warn" : "pill--ok";
  return <span className={`pill ${cls}`}>{risk} risk</span>;
}

export function AgentWatchPanel({
  hasSelection,
  onSwitchToInspector,
  onShowPlanGraph,
  onOpenFile,
}: AgentWatchPanelProps) {
  const ws = useAgentWorkspace();
  const { width, dragging, handleProps } = useResizablePanel({
    storageKey: "wecode.agentWatchWidth.v2",
    defaultWidth: 348,
    min: 300,
    max: 580,
    edge: "left",
    label: "Resize Tactical Command Roster",
  });

  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("Claude · Worktree Lock Guard");
  const [newCli, setNewCli] = useState<"claude" | "codex">("claude");
  const [newBranch, setNewBranch] = useState("feat/worktree-lock-guard");
  const [newPrTitle] = useState("feat(core): prevent concurrent function edits");
  const [newPath, setNewPath] = useState("src/core/config.ts");
  const [newFnOp, setNewFnOp] = useState<SymbolOpType>("add");
  const [newFnName, setNewFnName] = useState("acquireSymbolLock");
  const [newPurpose, setNewPurpose] = useState(
    "Locks target function IDs before an agent begins modifying a sector.",
  );

  const conflicts = useMemo(() => computePathConflicts(ws.agents), [ws.agents]);
  const selectedAgent = useMemo(
    () =>
      ws.selectedAgentId
        ? ws.agents.find((a) => a.id === ws.selectedAgentId) ?? null
        : null,
    [ws.agents, ws.selectedAgentId],
  );
  const detailAgent = selectedAgent ?? ws.agents[0] ?? null;

  const reviewStats = useMemo(() => {
    let total = 0;
    let done = 0;
    for (const sec of ws.prReview.sections) {
      for (const p of sec.paths) {
        total += 1;
        if (p.reviewed) done += 1;
      }
    }
    return { total, done, pct: total > 0 ? Math.round((done / total) * 100) : 0 };
  }, [ws.prReview]);

  const handleSpawn = () => {
    if (!newName.trim() || !newPath.trim()) return;
    spawnDemoAgentTask({
      name: newName.trim(),
      cli: newCli,
      branch: newBranch.trim() || "feat/agent-task",
      prTitle: newPrTitle.trim() || "feat: agent PR draft",
      mission: newPurpose.trim(),
      path: newPath.trim(),
      fnOp: newFnOp,
      fnName: newFnName.trim() || "newAgentHelper",
      purpose: newPurpose.trim() || "Planned function operation.",
    });
    setEnlargedSector(null);
    onShowPlanGraph();
    setCreating(false);
  };

  return (
    <aside
      className="inspector agent-watch-panel"
      aria-label="Tactical Command Roster"
      style={{ width, flex: "0 0 auto" }}
    >
      <PanelResizeHandle edge="left" dragging={dragging} {...handleProps} />

      <div className="inspector-topbar">
        <div className="aw-topbar-title">
          <Radar size={14} className="aw-topbar-icon" />
          <span className="inspector-crumb">Command Roster</span>
        </div>
        <div className="aw-topbar-actions">
          {hasSelection ? (
            <button
              type="button"
              className="btn btn-quiet btn-sm insp-switch-watch"
              onClick={onSwitchToInspector}
              title="Switch to Explain / Ask Inspector for current symbol"
            >
              <Sparkles size={12} />
              <span>Explain</span>
            </button>
          ) : null}
          <button
            type="button"
            className={`icon-btn icon-btn--sm${ws.filterTreeToWatched ? " is-toggled" : ""}`}
            onClick={() => setFilterTreeToWatched(!ws.filterTreeToWatched)}
            title={
              ws.filterTreeToWatched
                ? "Explorer filtered to active paths (click to show all files)"
                : "Filter left Explorer tree to active paths"
            }
            aria-pressed={ws.filterTreeToWatched}
          >
            <Eye size={13} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            onClick={() => toggleWatchPanel(false)}
            title="Hide Command Roster"
            aria-label="Hide Command Roster"
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div className="insp-tabs" role="tablist" aria-label="Coordinator modes">
        <button
          type="button"
          role="tab"
          aria-selected={ws.mode === "agents"}
          className={`insp-tab${ws.mode === "agents" ? " is-active" : ""}`}
          onClick={() => {
            setWatchMode("agents");
            onShowPlanGraph();
          }}
        >
          <Bot size={14} />
          <span>Active Units</span>
          <span className="aw-tab-count">{ws.agents.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={ws.mode === "review"}
          className={`insp-tab${ws.mode === "review" ? " is-active" : ""}`}
          onClick={() => {
            setWatchMode("review");
            onShowPlanGraph();
          }}
        >
          <ShieldAlert size={14} />
          <span>PR Review</span>
          <span className="aw-tab-count">
            {reviewStats.done}/{reviewStats.total}
          </span>
        </button>
      </div>

      <div className="inspector-scroll aw-scroll">
        {ws.mode === "agents" ? (
          <>
            <div className="aw-section-head">
              <div>
                <div className="eyebrow">Deployed Agent Units</div>
                <div className="aw-sub">
                  Spotlights sectors on the map · click sector to enlarge
                </div>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setCreating((v) => !v)}
              >
                <Plus size={13} /> {creating ? "Cancel" : "Deploy Unit"}
              </button>
            </div>

            {conflicts.size > 0 ? (
              <div className="aw-conflict-banner" role="status">
                <AlertTriangle size={14} className="aw-conflict-icon" />
                <div className="aw-conflict-body">
                  <strong>Contested Sector Alert</strong>
                  <span>
                    {Array.from(conflicts.entries()).map(([path, list]) => (
                      <button
                        key={path}
                        type="button"
                        className="aw-conflict-chip"
                        onClick={() => {
                          setEnlargedSector(sectorForFilePath(path));
                          onShowPlanGraph();
                        }}
                        title="Click to enlarge contested sector blueprint on the map"
                      >
                        <code>{path}</code> ({list.map((a) => a.callsign).join(" + ")}) ⤢
                      </button>
                    ))}
                  </span>
                </div>
              </div>
            ) : null}

            {creating ? (
              <div className="aw-create-card">
                <div className="section-label">Deploy New Worktree Agent</div>
                <input
                  className="text-input"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="Unit name"
                />
                <div className="aw-form-split">
                  <select
                    className="agent-select aw-select"
                    value={newCli}
                    onChange={(e) => setNewCli(e.target.value as "claude" | "codex")}
                  >
                    <option value="claude">Claude Code</option>
                    <option value="codex">Codex CLI</option>
                  </select>
                  <input
                    className="text-input"
                    value={newBranch}
                    onChange={(e) => setNewBranch(e.target.value)}
                    placeholder="Branch"
                  />
                </div>
                <input
                  className="text-input"
                  value={newPath}
                  onChange={(e) => setNewPath(e.target.value)}
                  placeholder="Target file path (e.g. src/core/config.ts)"
                />
                <div className="aw-form-split">
                  <select
                    className="agent-select aw-select"
                    value={newFnOp}
                    onChange={(e) => setNewFnOp(e.target.value as SymbolOpType)}
                  >
                    <option value="add">+ ADD fn</option>
                    <option value="modify">~ MOD fn</option>
                    <option value="delete">− DEL fn</option>
                  </select>
                  <input
                    className="text-input"
                    value={newFnName}
                    onChange={(e) => setNewFnName(e.target.value)}
                    placeholder="Exact function name"
                  />
                </div>
                <input
                  className="text-input"
                  value={newPurpose}
                  onChange={(e) => setNewPurpose(e.target.value)}
                  placeholder="Why add/modify this function?"
                />
                <div className="aw-form-actions">
                  <button type="button" className="btn btn-primary btn-sm" onClick={handleSpawn}>
                    <Sparkles size={12} /> Deploy to Map
                  </button>
                </div>
              </div>
            ) : null}

            {/* Theatre All-Units button */}
            <button
              type="button"
              className={`aw-theatre-btn${ws.selectedAgentId === null && !ws.enlargedSectorPath ? " is-selected" : ""}`}
              onClick={() => {
                selectWatchedAgent(null);
                setEnlargedSector(null);
                onShowPlanGraph();
              }}
            >
              <Crosshair size={13} />
              <span>Full Theatre Radar (All {ws.agents.length} Units)</span>
            </button>

            <div className="aw-agent-list" role="listbox" aria-label="Deployed agent units">
              {ws.agents.map((agent) => {
                const isSelected = ws.selectedAgentId === agent.id;
                const agentHasConflict = agent.paths.some((p) => conflicts.has(p.path));
                const fnCount = agent.paths.reduce((s, p) => s + p.operations.length, 0);
                return (
                  <button
                    key={agent.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`aw-agent-card${isSelected ? " is-selected" : ""}`}
                    onClick={() => {
                      selectWatchedAgent(isSelected ? null : agent.id);
                      setEnlargedSector(null);
                      onShowPlanGraph();
                    }}
                  >
                    <div className="aw-agent-top">
                      <span
                        className="tac-unit-chip"
                        style={{ borderColor: `${agent.color}88`, color: agent.color }}
                      >
                        <span className="tac-unit-pulse" style={{ background: agent.color }} />
                        {agent.callsign}
                      </span>
                      <span className="aw-agent-name">{agent.name}</span>
                      {agentHasConflict ? <span className="pill pill--warn">contested</span> : null}
                    </div>
                    <div className="aw-agent-pr">{agent.prTitle}</div>
                    <div className="aw-agent-meta">
                      <span className="aw-branch">
                        <GitBranch size={11} /> {agent.branch}
                      </span>
                      <span className="dot-sep">·</span>
                      <span>
                        {agent.paths.length} files · {fnCount} fn ops
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>

            {detailAgent ? (
              <div className="aw-detail">
                <div className="aw-detail-head">
                  <div className="aw-detail-title-row">
                    <span
                      className="tac-unit-chip"
                      style={{ borderColor: `${detailAgent.color}88`, color: detailAgent.color }}
                    >
                      <span className="tac-unit-pulse" style={{ background: detailAgent.color }} />
                      UNIT {detailAgent.callsign}
                    </span>
                    <h3 className="aw-detail-title">{detailAgent.name}</h3>
                  </div>
                  <p className="aw-mission">{detailAgent.mission}</p>
                </div>

                <div className="aw-paths-header">
                  <span className="section-label">
                    Planned Function Operations ({detailAgent.paths.length} files)
                  </span>
                </div>

                <div className="aw-path-cards">
                  {detailAgent.paths.map((mod) => {
                    const sharedWith = (conflicts.get(mod.path) ?? []).filter(
                      (a) => a.id !== detailAgent.id,
                    );
                    const sectorPath = sectorForFilePath(mod.path);
                    return (
                      <div
                        key={mod.path}
                        className={`aw-path-card${sharedWith.length > 0 ? " is-conflict" : ""}`}
                      >
                        <div className="aw-path-top">
                          <button
                            type="button"
                            className="aw-path-link"
                            onClick={() => {
                              setEnlargedSector(sectorPath);
                              onShowPlanGraph();
                            }}
                            title={`Click to enlarge sector "${sectorPath}" on the Command Map`}
                          >
                            <StatusGlyph status={mod.status} />
                            <PathText path={mod.path} maxDirChars={24} />
                          </button>
                          <div className="aw-diff-stat">
                            <span className="is-add">+{mod.additions}</span>
                            <span className="is-del">−{mod.deletions}</span>
                          </div>
                        </div>

                        {/* Explicit Per-Function +ADD / ~MOD / -DEL List */}
                        <div className="aw-fn-ops">
                          {mod.operations.map((op) => (
                            <div key={`${op.op}:${op.name}`} className="aw-fn-op-item">
                              <div className="aw-fn-op-head">
                                <OpBadge op={op.op} />
                                <code className={`aw-fn-name${op.op === "delete" ? " is-strike" : ""}`}>
                                  {op.name}()
                                </code>
                                <span className="aw-fn-kind">{op.kind}</span>
                              </div>
                              <div className="aw-fn-summary">{op.summary}</div>
                            </div>
                          ))}
                        </div>

                        {sharedWith.length > 0 ? (
                          <div className="aw-path-overlap">
                            <AlertTriangle size={11} />
                            <span>
                              Contested with{" "}
                              <strong>
                                {sharedWith.map((a) => `${a.callsign} (${a.name})`).join(", ")}
                              </strong>
                            </span>
                          </div>
                        ) : null}

                        <div className="aw-path-foot">
                          <span className="aw-sector-tag">Sector: {sectorPath}</span>
                          <div className="aw-path-actions">
                            <button
                              type="button"
                              className="aw-mini-btn"
                              onClick={() => {
                                setEnlargedSector(sectorPath);
                                onShowPlanGraph();
                              }}
                              title="Enlarge this sector on the Command Map"
                            >
                              <Maximize2 size={10} /> Enlarge Sector
                            </button>
                            <button
                              type="button"
                              className="aw-mini-btn"
                              onClick={() => onOpenFile(mod.path)}
                              title="Inspect full file source code"
                            >
                              <Code2 size={11} /> Code
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </>
        ) : (
          <>
            <div className="aw-pr-hero">
              <div className="aw-pr-top">
                <span className="pill pill--accent">PR #{ws.prReview.number}</span>
                <span className="aw-branch">
                  <GitBranch size={11} /> {ws.prReview.headBranch} → {ws.prReview.baseBranch}
                </span>
              </div>
              <h3 className="aw-pr-title">{ws.prReview.title}</h3>
              <p className="aw-pr-summary">{ws.prReview.summary}</p>

              <div className="aw-pr-progress">
                <div className="aw-pr-progress-row">
                  <span className="section-label">Sector Path Verification</span>
                  <span className="aw-pr-pct">
                    {reviewStats.done}/{reviewStats.total} verified ({reviewStats.pct}%)
                  </span>
                </div>
                <div className="idx-bar">
                  <div className="idx-bar-fill" style={{ width: `${reviewStats.pct}%` }} />
                </div>
              </div>
            </div>

            <button
              type="button"
              className={`aw-theatre-btn${ws.selectedReviewSectionId === null && !ws.enlargedSectorPath ? " is-selected" : ""}`}
              onClick={() => {
                selectReviewSection(null);
                setEnlargedSector(null);
                onShowPlanGraph();
              }}
            >
              <Crosshair size={13} />
              <span>Full PR Tactical Map (All Zones)</span>
            </button>

            <div className="aw-review-sections">
              {ws.prReview.sections.map((sec) => {
                const isFocused = ws.selectedReviewSectionId === sec.id;
                const doneCount = sec.paths.filter((p) => p.reviewed).length;
                return (
                  <div
                    key={sec.id}
                    className={`aw-review-sec${isFocused ? " is-focused" : ""}`}
                  >
                    <button
                      type="button"
                      className="aw-review-sec-head"
                      onClick={() => {
                        selectReviewSection(isFocused ? null : sec.id);
                        setEnlargedSector(null);
                        onShowPlanGraph();
                      }}
                    >
                      <div className="aw-review-sec-title-row">
                        <span className="aw-review-sec-title">{sec.title}</span>
                        <RiskPill risk={sec.risk} />
                      </div>
                      <p className="aw-review-sec-rationale">{sec.rationale}</p>
                      <div className="aw-review-sec-meta">
                        <span>{sec.reviewerAgent}</span>
                        <span className="dot-sep">·</span>
                        <span>
                          {doneCount}/{sec.paths.length} paths checked
                        </span>
                      </div>
                    </button>

                    <div className="aw-review-paths">
                      {sec.paths.map((item) => {
                        const secPath = sectorForFilePath(item.path);
                        return (
                          <div
                            key={item.path}
                            className={`aw-path-card aw-review-path-card${
                              item.reviewed ? " is-reviewed" : ""
                            }`}
                          >
                            <div className="aw-path-top">
                              <button
                                type="button"
                                className="aw-check-btn"
                                onClick={() => toggleReviewPathChecked(sec.id, item.path)}
                                title={item.reviewed ? "Mark unreviewed" : "Mark reviewed"}
                              >
                                {item.reviewed ? (
                                  <CheckCircle2 size={15} className="is-checked" />
                                ) : (
                                  <Circle size={15} />
                                )}
                              </button>
                              <button
                                type="button"
                                className="aw-path-link"
                                onClick={() => {
                                  setEnlargedSector(secPath);
                                  onShowPlanGraph();
                                }}
                              >
                                <StatusGlyph status={item.status} />
                                <PathText path={item.path} maxDirChars={22} />
                              </button>
                              <div className="aw-diff-stat">
                                <span className="is-add">+{item.additions}</span>
                                <span className="is-del">−{item.deletions}</span>
                              </div>
                            </div>

                            <div className="aw-fn-ops">
                              {item.operations.map((op) => (
                                <div key={`${op.op}:${op.name}`} className="aw-fn-op-item">
                                  <div className="aw-fn-op-head">
                                    <OpBadge op={op.op} />
                                    <code className={`aw-fn-name${op.op === "delete" ? " is-strike" : ""}`}>
                                      {op.name}()
                                    </code>
                                  </div>
                                  <div className="aw-fn-summary">{op.summary}</div>
                                </div>
                              ))}
                            </div>

                            <div className="aw-review-note">
                              <strong>Watch:</strong> {item.reviewNote}
                            </div>

                            <div className="aw-path-foot">
                              <span className="aw-sector-tag">Sector: {secPath}</span>
                              <div className="aw-path-actions">
                                <button
                                  type="button"
                                  className="aw-mini-btn"
                                  onClick={() => {
                                    setEnlargedSector(secPath);
                                    onShowPlanGraph();
                                  }}
                                >
                                  <Maximize2 size={10} /> Enlarge
                                </button>
                                <button
                                  type="button"
                                  className="aw-mini-btn"
                                  onClick={() => toggleReviewPathChecked(sec.id, item.path)}
                                >
                                  <Check size={11} /> {item.reviewed ? "Done" : "Verify"}
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>
    </aside>
  );
}
