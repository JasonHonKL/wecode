import { useMemo, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  Circle,
  Eye,
  FileCode,
  FilePlus2,
  FileX2,
  GitBranch,
  GitPullRequest,
  Layers,
  Plus,
  ShieldAlert,
  Sparkles,
  Waypoints,
  X,
} from "lucide-react";
import { useResizablePanel } from "../hooks/useResizablePanel";
import {
  computePathConflicts,
  selectReviewSection,
  selectWatchedAgent,
  setFilterTreeToWatched,
  setWatchMode,
  spawnDemoAgentTask,
  toggleReviewPathChecked,
  toggleWatchPanel,
  useAgentWorkspace,
  type ChangeStatus,
  type ReviewRiskLevel,
} from "../lib/agentWorkspace";
import { PanelResizeHandle } from "./PanelResizeHandle";
import { PathText } from "./PathText";

interface AgentWatchPanelProps {
  hasSelection: boolean;
  onSwitchToInspector: () => void;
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

function RiskPill({ risk }: { risk: ReviewRiskLevel }) {
  const cls =
    risk === "high" ? "pill--danger" : risk === "medium" ? "pill--warn" : "pill--ok";
  return <span className={`pill ${cls}`}>{risk} risk</span>;
}

export function AgentWatchPanel({
  hasSelection,
  onSwitchToInspector,
  onOpenFile,
  onFocusFileInGraph,
  onSelectFolder,
}: AgentWatchPanelProps) {
  const ws = useAgentWorkspace();
  const { width, dragging, handleProps } = useResizablePanel({
    storageKey: "wecode.agentWatchWidth",
    defaultWidth: 396,
    min: 320,
    max: 640,
    edge: "left",
    label: "Resize multi-agent PR watcher",
  });

  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("Claude · Nested Tree Refactor");
  const [newCli, setNewCli] = useState<"claude" | "codex">("claude");
  const [newBranch, setNewBranch] = useState("feat/compact-tree-virtualizer");
  const [newPrTitle, setNewPrTitle] = useState("feat(explorer): compact nested path folding & virtual rows");
  const [newPath, setNewPath] = useState("src/features/pr/review/checklist/pathWatcher.ts");
  const [newPurpose, setNewPurpose] = useState(
    "Connect nested path watcher state to explorer compact folder badges.",
  );

  const conflicts = useMemo(() => computePathConflicts(ws.agents), [ws.agents]);
  const selectedAgent = useMemo(
    () => ws.agents.find((a) => a.id === ws.selectedAgentId) ?? ws.agents[0] ?? null,
    [ws.agents, ws.selectedAgentId],
  );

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
      paths: [
        {
          path: newPath.trim(),
          purpose: newPurpose.trim() || "Modify target path for new PR task.",
          status: "modified",
        },
      ],
    });
    setCreating(false);
  };

  return (
    <aside
      className="inspector agent-watch-panel"
      aria-label="Multi-Agent & PR Path Watcher"
      style={{ width, flex: "0 0 auto" }}
    >
      <PanelResizeHandle edge="left" dragging={dragging} {...handleProps} />

      <div className="inspector-topbar">
        <div className="aw-topbar-title">
          <GitPullRequest size={14} className="aw-topbar-icon" />
          <span className="inspector-crumb">Path Coordinator</span>
        </div>
        <div className="aw-topbar-actions">
          {hasSelection ? (
            <button
              type="button"
              className="btn btn-quiet btn-sm insp-switch-watch"
              onClick={onSwitchToInspector}
              title="Switch to Explain / Ask Inspector for current selection"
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
                ? "Explorer filtered to watched paths (click to show all files)"
                : "Isolate watched paths in left Explorer tree"
            }
            aria-pressed={ws.filterTreeToWatched}
          >
            <Eye size={13} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            onClick={() => toggleWatchPanel(false)}
            title="Hide Path Coordinator panel"
            aria-label="Hide Path Coordinator panel"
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
          onClick={() => setWatchMode("agents")}
        >
          <Bot size={14} />
          <span>Active Agents</span>
          <span className="aw-tab-count">{ws.agents.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={ws.mode === "review"}
          className={`insp-tab${ws.mode === "review" ? " is-active" : ""}`}
          onClick={() => setWatchMode("review")}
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
                <div className="eyebrow">Parallel PR Builder</div>
                <div className="aw-sub">
                  Click an agent to inspect every path it is modifying and why
                </div>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setCreating((v) => !v)}
              >
                <Plus size={13} /> {creating ? "Cancel" : "Assign Agent"}
              </button>
            </div>

            {conflicts.size > 0 ? (
              <div className="aw-conflict-banner" role="status">
                <AlertTriangle size={14} className="aw-conflict-icon" />
                <div className="aw-conflict-body">
                  <strong>
                    {conflicts.size} overlapping {conflicts.size === 1 ? "path" : "paths"} detected
                  </strong>
                  <span>
                    {Array.from(conflicts.entries()).map(([path, list]) => (
                      <button
                        key={path}
                        type="button"
                        className="aw-conflict-chip"
                        onClick={() => onOpenFile(path)}
                        title={`Modified concurrently by: ${list.map((a) => a.name).join(" & ")}`}
                      >
                        <code>{path}</code> ({list.length} agents)
                      </button>
                    ))}
                  </span>
                </div>
              </div>
            ) : null}

            {creating ? (
              <div className="aw-create-card">
                <div className="section-label">Dispatch New Worktree Agent for PR</div>
                <div className="aw-form-row">
                  <input
                    className="text-input"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder="Agent label (e.g. Claude · Auth Refactor)"
                  />
                </div>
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
                    placeholder="Branch name"
                  />
                </div>
                <div className="aw-form-row">
                  <input
                    className="text-input"
                    value={newPrTitle}
                    onChange={(e) => setNewPrTitle(e.target.value)}
                    placeholder="Target PR title"
                  />
                </div>
                <div className="aw-form-row">
                  <input
                    className="text-input"
                    value={newPath}
                    onChange={(e) => setNewPath(e.target.value)}
                    placeholder="Path to modify (e.g. src/core/graph.ts)"
                  />
                </div>
                <div className="aw-form-row">
                  <input
                    className="text-input"
                    value={newPurpose}
                    onChange={(e) => setNewPurpose(e.target.value)}
                    placeholder="Why is this path being modified?"
                  />
                </div>
                <div className="aw-form-actions">
                  <button type="button" className="btn btn-primary btn-sm" onClick={handleSpawn}>
                    <Sparkles size={12} /> Launch in Worktree
                  </button>
                </div>
              </div>
            ) : null}

            <div className="aw-agent-list" role="listbox" aria-label="Active agents working on repo">
              {ws.agents.map((agent) => {
                const isSelected = selectedAgent?.id === agent.id;
                const agentHasConflict = agent.paths.some((p) => conflicts.has(p.path));
                return (
                  <button
                    key={agent.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`aw-agent-card${isSelected ? " is-selected" : ""}`}
                    onClick={() => selectWatchedAgent(agent.id)}
                  >
                    <div className="aw-agent-top">
                      <span
                        className="aw-agent-swatch"
                        style={{ background: agent.color }}
                        aria-hidden="true"
                      />
                      <span className="aw-agent-name">{agent.name}</span>
                      {agentHasConflict ? (
                        <span className="pill pill--warn" title="Touches a file another agent is editing">
                          overlap
                        </span>
                      ) : null}
                      <span
                        className={`pill ${
                          agent.state === "ready_for_pr" ? "pill--ok" : "pill--accent"
                        }`}
                      >
                        {agent.state === "ready_for_pr" ? "PR ready" : "modifying"}
                      </span>
                    </div>
                    <div className="aw-agent-pr">{agent.prTitle}</div>
                    <div className="aw-agent-meta">
                      <span className="aw-branch">
                        <GitBranch size={11} /> {agent.branch}
                      </span>
                      <span className="dot-sep">·</span>
                      <span>{agent.paths.length} paths</span>
                      <span className="dot-sep">·</span>
                      <span>{agent.updatedAt}</span>
                    </div>
                  </button>
                );
              })}
            </div>

            {selectedAgent ? (
              <div className="aw-detail">
                <div className="aw-detail-head">
                  <div className="aw-detail-title-row">
                    <span
                      className="aw-agent-swatch"
                      style={{ background: selectedAgent.color }}
                    />
                    <h3 className="aw-detail-title">{selectedAgent.name}</h3>
                    <span className="aw-worktree-tag" title="Isolated git worktree">
                      {selectedAgent.worktree}
                    </span>
                  </div>
                  <p className="aw-mission">{selectedAgent.mission}</p>
                </div>

                <div className="aw-paths-header">
                  <span className="section-label">
                    Modified Paths & Purpose ({selectedAgent.paths.length})
                  </span>
                  <span className="aw-paths-hint">Click path to inspect code or graph</span>
                </div>

                <div className="aw-path-cards">
                  {selectedAgent.paths.map((mod) => {
                    const sharedWith = (conflicts.get(mod.path) ?? []).filter(
                      (a) => a.id !== selectedAgent.id,
                    );
                    const parentDir = mod.path.includes("/")
                      ? mod.path.slice(0, mod.path.lastIndexOf("/"))
                      : ".";
                    return (
                      <div
                        key={mod.path}
                        className={`aw-path-card${sharedWith.length > 0 ? " is-conflict" : ""}`}
                      >
                        <div className="aw-path-top">
                          <button
                            type="button"
                            className="aw-path-link"
                            onClick={() => onOpenFile(mod.path)}
                            title={`Open ${mod.path} in Symbol view`}
                          >
                            <StatusGlyph status={mod.status} />
                            <PathText path={mod.path} maxDirChars={26} />
                          </button>
                          <div className="aw-diff-stat">
                            <span className="is-add">+{mod.additions}</span>
                            <span className="is-del">-{mod.deletions}</span>
                          </div>
                        </div>

                        <p className="aw-path-purpose">{mod.purpose}</p>

                        {sharedWith.length > 0 ? (
                          <div className="aw-path-overlap">
                            <AlertTriangle size={11} />
                            <span>
                              Also being modified by{" "}
                              <strong>{sharedWith.map((a) => a.name).join(", ")}</strong>
                            </span>
                          </div>
                        ) : null}

                        <div className="aw-path-foot">
                          {mod.symbols.length > 0 ? (
                            <div className="aw-sym-pills">
                              {mod.symbols.map((sym) => (
                                <span key={sym} className="aw-sym-pill">
                                  {sym}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span />
                          )}
                          <div className="aw-path-actions">
                            <button
                              type="button"
                              className="aw-mini-btn"
                              onClick={() => onFocusFileInGraph(mod.path)}
                              title="Focus file neighborhood in Graph view"
                            >
                              <Waypoints size={11} /> Graph
                            </button>
                            <button
                              type="button"
                              className="aw-mini-btn"
                              onClick={() => onSelectFolder(parentDir)}
                              title={`Inspect module folder (${parentDir})`}
                            >
                              <Layers size={11} /> Module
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
                  <span className="section-label">Watched Path Review Progress</span>
                  <span className="aw-pr-pct">
                    {reviewStats.done} of {reviewStats.total} paths verified ({reviewStats.pct}%)
                  </span>
                </div>
                <div className="idx-bar">
                  <div className="idx-bar-fill" style={{ width: `${reviewStats.pct}%` }} />
                </div>
              </div>
            </div>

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
                      onClick={() =>
                        selectReviewSection(isFocused ? null : sec.id)
                      }
                    >
                      <div className="aw-review-sec-title-row">
                        <span className="aw-review-sec-title">{sec.title}</span>
                        <RiskPill risk={sec.risk} />
                      </div>
                      <p className="aw-review-sec-rationale">{sec.rationale}</p>
                      <div className="aw-review-sec-meta">
                        <span>Guided by {sec.reviewerAgent}</span>
                        <span className="dot-sep">·</span>
                        <span>
                          {doneCount}/{sec.paths.length} watched paths checked
                        </span>
                      </div>
                    </button>

                    <div className="aw-review-paths">
                      {sec.paths.map((item) => (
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
                              title={item.reviewed ? "Mark path unreviewed" : "Mark path reviewed"}
                              aria-pressed={Boolean(item.reviewed)}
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
                                selectReviewSection(sec.id);
                                onOpenFile(item.path);
                              }}
                              title={`Inspect ${item.path}`}
                            >
                              <StatusGlyph status={item.status} />
                              <PathText path={item.path} maxDirChars={24} />
                            </button>
                            <div className="aw-diff-stat">
                              <span className="is-add">+{item.additions}</span>
                              <span className="is-del">-{item.deletions}</span>
                            </div>
                          </div>

                          <p className="aw-path-purpose">{item.purpose}</p>
                          <div className="aw-review-note">
                            <strong>Watch point:</strong> {item.reviewNote}
                          </div>

                          <div className="aw-path-foot">
                            <div className="aw-sym-pills">
                              {item.symbols.map((sym) => (
                                <span key={sym} className="aw-sym-pill">
                                  {sym}
                                </span>
                              ))}
                            </div>
                            <div className="aw-path-actions">
                              <button
                                type="button"
                                className="aw-mini-btn"
                                onClick={() => {
                                  selectReviewSection(sec.id);
                                  onFocusFileInGraph(item.path);
                                }}
                                title="Watch blast radius in Graph view"
                              >
                                <Waypoints size={11} /> Blast radius
                              </button>
                              <button
                                type="button"
                                className="aw-mini-btn"
                                onClick={() => toggleReviewPathChecked(sec.id, item.path)}
                              >
                                <Check size={11} /> {item.reviewed ? "Done" : "Sign off"}
                              </button>
                            </div>
                          </div>
                        </div>
                      ))}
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
