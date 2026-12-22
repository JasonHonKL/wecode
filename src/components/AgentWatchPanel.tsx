import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  Circle,
  Code2,
  CornerDownRight,
  ExternalLink,
  Eye,
  FileCode,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  LoaderCircle,
  Maximize2,
  Plus,
  ShieldAlert,
  Sparkles,
  UploadCloud,
  X,
} from "lucide-react";
import { predictPromptPaths } from "../lib/ipc";
import { useDebouncedValue } from "../hooks/useDebouncedValue";
import { useResizablePanel } from "../hooks/useResizablePanel";
import {
  computePathConflicts,
  launchAgentWithWorktree,
  loadLivePrReview,
  sectorForFilePath,
  selectReviewSection,
  selectWatchedAgent,
  setEnlargedSector,
  setFilterTreeToWatched,
  setWatchMode,
  syncAgentWorktreeGit,
  toggleReviewPathChecked,
  toggleWatchPanel,
  useAgentWorkspace,
  type ReviewRiskLevel,
  type SymbolOpType,
} from "../lib/agentWorkspace";
import type { PredictedPath } from "../types/wire";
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

function OpBadge({ op }: { op: SymbolOpType }) {
  if (op === "add") return <span className="tac-op-tag is-add">+ Add</span>;
  if (op === "delete") return <span className="tac-op-tag is-del">− Del</span>;
  return <span className="tac-op-tag is-mod">~ Edit</span>;
}

function RiskPill({ risk }: { risk: ReviewRiskLevel }) {
  const cls =
    risk === "high" ? "pill--danger" : risk === "medium" ? "pill--warn" : "pill--ok";
  return <span className={`pill ${cls}`}>{risk}</span>;
}

export function AgentWatchPanel({
  hasSelection,
  onSwitchToInspector,
  onShowPlanGraph,
  onOpenFile,
}: AgentWatchPanelProps) {
  const ws = useAgentWorkspace();
  const { width, dragging, handleProps } = useResizablePanel({
    storageKey: "wecode.agentWatchWidth.v3",
    defaultWidth: 344,
    min: 300,
    max: 560,
    edge: "left",
    label: "Resize Agents & PR panel",
  });

  /* ---------- Spawn New Agent / Sub-agent State ---------- */
  const [creating, setCreating] = useState(false);
  const [parentAgentId, setParentAgentId] = useState<string>("");
  const [taskTitle, setTaskTitle] = useState("");
  const [cli, setCli] = useState<"claude" | "codex">("claude");
  const [prompt, setPrompt] = useState(
    "Save per-worktree agent settings in config and send updates over ipc",
  );
  const [predicted, setPredicted] = useState<PredictedPath[]>([]);
  const [selectedPredPaths, setSelectedPredPaths] = useState<Set<string>>(new Set());
  const [predicting, setPredicting] = useState(false);
  const [launching, setLaunching] = useState(false);

  const debouncedPrompt = useDebouncedValue(prompt.trim(), 200);

  useEffect(() => {
    if (!creating) return;
    if (!debouncedPrompt) {
      setPredicted([]);
      setSelectedPredPaths(new Set());
      return;
    }
    let alive = true;
    setPredicting(true);
    predictPromptPaths(debouncedPrompt, 4)
      .then((list) => {
        if (!alive) return;
        const arr = Array.isArray(list) ? list : [];
        setPredicted(arr);
        setSelectedPredPaths(new Set(arr.map((p) => p.path)));
      })
      .catch(() => {
        if (alive) setPredicted([]);
      })
      .finally(() => {
        if (alive) setPredicting(false);
      });
    return () => {
      alive = false;
    };
  }, [creating, debouncedPrompt]);

  /* ---------- Worktree Commit / Push / PR Busy State ---------- */
  const [gitBusyId, setGitBusyId] = useState<string | null>(null);
  const [gitError, setGitError] = useState<string | null>(null);

  /* ---------- Load Real PR / Branch Diff State ---------- */
  const [prRefInput, setPrRefInput] = useState("");
  const [prLoading, setPrLoading] = useState(false);
  const [prError, setPrError] = useState<string | null>(null);

  const handleLoadPr = async (overrideRef?: string) => {
    if (prLoading) return;
    setPrLoading(true);
    setPrError(null);
    try {
      const target = (overrideRef ?? prRefInput).trim() || null;
      await loadLivePrReview(target);
      onShowPlanGraph();
    } catch (e) {
      setPrError(e instanceof Error ? e.message : String(e));
    } finally {
      setPrLoading(false);
    }
  };

  const conflicts = useMemo(() => computePathConflicts(ws.agents), [ws.agents]);
  const detailAgent = useMemo(
    () =>
      (ws.selectedAgentId
        ? ws.agents.find((a) => a.id === ws.selectedAgentId)
        : ws.agents[0]) ?? null,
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

  const previewSlug = useMemo(() => {
    const base = (taskTitle.trim() || prompt.trim().split(/\s+/).slice(0, 3).join("-"))
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 24);
    return base || "new-task";
  }, [taskTitle, prompt]);

  const handleLaunch = async () => {
    if (!prompt.trim() || launching) return;
    setLaunching(true);
    try {
      const autoTitle =
        taskTitle.trim() ||
        prompt
          .trim()
          .split(/\s+/)
          .slice(0, 3)
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(" ");
      const chosen = predicted.filter((p) => selectedPredPaths.has(p.path));
      await launchAgentWithWorktree({
        parentAgentId: parentAgentId || null,
        title: autoTitle,
        cli,
        prompt: prompt.trim(),
        predictedPaths: chosen.map((c) => ({
          path: c.path,
          symbols: c.symbols,
          reason: c.reason,
        })),
      });
      setCreating(false);
      setTaskTitle("");
      onShowPlanGraph();
    } finally {
      setLaunching(false);
    }
  };

  const handleGitAction = async (agentId: string, createPr: boolean) => {
    if (gitBusyId) return;
    setGitBusyId(agentId);
    setGitError(null);
    try {
      await syncAgentWorktreeGit(agentId, { createPr });
    } catch (e) {
      setGitError(e instanceof Error ? e.message : String(e));
    } finally {
      setGitBusyId(null);
    }
  };

  const openSubAgentComposer = (forAgentId: string) => {
    setParentAgentId(forAgentId);
    setTaskTitle("Add Unit Tests");
    setPrompt("Write regression tests for the modified functions in this worktree");
    setCreating(true);
  };

  return (
    <aside
      className="inspector agent-watch-panel"
      aria-label="Agents & PR Panel"
      style={{ width, flex: "0 0 auto" }}
    >
      <PanelResizeHandle edge="left" dragging={dragging} {...handleProps} />

      <div className="inspector-topbar">
        <div className="aw-topbar-title">
          <GitPullRequest size={14} className="aw-topbar-icon" />
          <span className="inspector-crumb">Agents &amp; PR</span>
        </div>
        <div className="aw-topbar-actions">
          {hasSelection ? (
            <button
              type="button"
              className="btn btn-quiet btn-sm insp-switch-watch"
              onClick={onSwitchToInspector}
              title="Open AI Explain / Ask for selected symbol"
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
                ? "Showing only active files in Explorer (click to show all)"
                : "Filter Explorer tree to active files only"
            }
            aria-pressed={ws.filterTreeToWatched}
          >
            <Eye size={13} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            onClick={() => toggleWatchPanel(false)}
            title="Close panel"
            aria-label="Close panel"
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div className="insp-tabs" role="tablist">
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
          <span>Agents</span>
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
            {/* Compact Top Action Bar */}
            <div className="aw-top-controls">
              <button
                type="button"
                className={`btn btn-sm ${ws.selectedAgentId === null ? "btn-ghost" : "btn-quiet"}`}
                onClick={() => {
                  selectWatchedAgent(null);
                  setEnlargedSector(null);
                  onShowPlanGraph();
                }}
              >
                Show All ({ws.agents.length})
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  setParentAgentId("");
                  setCreating((v) => !v);
                }}
              >
                <Plus size={13} /> {creating ? "Cancel" : "New Agent"}
              </button>
            </div>

            {/* File Conflict Alert (Plain English) */}
            {conflicts.size > 0 ? (
              <div className="aw-conflict-banner" role="status">
                <AlertTriangle size={14} className="aw-conflict-icon" />
                <div className="aw-conflict-body">
                  <strong>Same-file overlap</strong>
                  {Array.from(conflicts.entries()).map(([path, list]) => (
                    <button
                      key={path}
                      type="button"
                      className="aw-conflict-chip"
                      onClick={() => {
                        setEnlargedSector(sectorForFilePath(path));
                        onShowPlanGraph();
                      }}
                    >
                      <code>{path}</code> — {list.map((a) => a.shortLabel).join(" & ")}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {/* Spawn New Agent / Sub-agent Composer with Predicted Paths */}
            {creating ? (
              <div className="aw-create-card">
                <div className="aw-create-head">
                  <span className="section-label">
                    {parentAgentId ? "New Sub-agent" : "New Worktree Agent"}
                  </span>
                </div>

                <label className="aw-field-label">
                  1. Prompt (what should it do?)
                  <textarea
                    className="aw-textarea"
                    rows={2}
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder="Describe the feature or fix…"
                  />
                </label>

                <div className="aw-form-split">
                  <select
                    className="agent-select aw-select"
                    value={cli}
                    onChange={(e) => setCli(e.target.value as "claude" | "codex")}
                  >
                    <option value="claude">Claude</option>
                    <option value="codex">Codex</option>
                  </select>
                  <select
                    className="agent-select aw-select"
                    value={parentAgentId}
                    onChange={(e) => setParentAgentId(e.target.value)}
                    title="Run in a fresh git worktree, or as a sub-agent"
                  >
                    <option value="">New git worktree</option>
                    {ws.agents.map((ag) => (
                      <option key={ag.id} value={ag.id}>
                        Sub-agent of {ag.shortLabel} ({ag.name})
                      </option>
                    ))}
                  </select>
                </div>

                <input
                  className="text-input"
                  value={taskTitle}
                  onChange={(e) => setTaskTitle(e.target.value)}
                  placeholder={`Short label (default: ${previewSlug})`}
                />

                {/* Auto-predicted Potential Paths from Code Graph */}
                <div className="aw-predicted-box">
                  <div className="aw-predicted-head">
                    <span>2. Potential paths it will touch</span>
                    {predicting ? <LoaderCircle size={11} className="spin" /> : null}
                  </div>
                  {predicted.length === 0 ? (
                    <div className="aw-predicted-empty">
                      Type keywords (e.g. <code>graph</code>, <code>config</code>, <code>ipc</code>) to preview affected paths.
                    </div>
                  ) : (
                    <div className="aw-predicted-list">
                      {predicted.map((item) => {
                        const checked = selectedPredPaths.has(item.path);
                        const willConflict = ws.agents.some((a) =>
                          a.paths.some((p) => p.path === item.path),
                        );
                        return (
                          <label key={item.path} className="aw-predicted-row">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => {
                                setSelectedPredPaths((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(item.path)) next.delete(item.path);
                                  else next.add(item.path);
                                  return next;
                                });
                              }}
                            />
                            <div className="aw-predicted-main">
                              <div className="aw-predicted-path">
                                <PathText path={item.path} maxDirChars={22} />
                                {willConflict ? (
                                  <span className="aw-pred-warn" title="Another agent is already editing this path">
                                    overlap
                                  </span>
                                ) : null}
                              </div>
                              {item.symbols.length > 0 ? (
                                <div className="aw-predicted-syms">
                                  Functions: {item.symbols.join(", ")}
                                </div>
                              ) : null}
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Isolated Git Worktree Preview */}
                <div className="aw-wt-preview">
                  <FolderGit2 size={12} />
                  {parentAgentId ? (
                    <span>
                      Shares parent worktree:{" "}
                      <code>
                        {ws.agents.find((a) => a.id === parentAgentId)?.worktree}
                      </code>
                    </span>
                  ) : (
                    <span>
                      Creates worktree <code>.worktrees/{previewSlug}</code> on{" "}
                      <code>agent/{previewSlug}</code>
                    </span>
                  )}
                </div>

                <div className="aw-form-actions">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => void handleLaunch()}
                    disabled={!prompt.trim() || launching}
                  >
                    {launching ? <LoaderCircle size={12} className="spin" /> : <Sparkles size={12} />}
                    {parentAgentId ? "Start Sub-agent" : "Create Worktree & Start"}
                  </button>
                </div>
              </div>
            ) : null}

            {/* Concise Agent List (1 clean row per agent + indented sub-agents) */}
            <div className="aw-agent-list" role="listbox" aria-label="Running agents">
              {ws.agents.map((agent) => {
                const isSelected = detailAgent?.id === agent.id;
                const hasOverlap = agent.paths.some((p) => conflicts.has(p.path));
                return (
                  <div key={agent.id} className="aw-agent-group">
                    <button
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      className={`aw-agent-row-compact${isSelected ? " is-selected" : ""}`}
                      onClick={() => {
                        selectWatchedAgent(agent.id);
                        onShowPlanGraph();
                      }}
                    >
                      <span
                        className="aw-agent-swatch"
                        style={{ background: agent.color }}
                      />
                      <span className="aw-agent-row-title">
                        <strong>{agent.shortLabel}</strong> · {agent.name}
                      </span>
                      {hasOverlap ? (
                        <AlertTriangle
                          size={12}
                          className="tree-conflict-icon"
                          aria-label="File conflict"
                        />
                      ) : null}
                      <span className="aw-agent-row-count">{agent.paths.length} files</span>
                    </button>

                    {agent.subAgents.map((sub) => (
                      <button
                        key={sub.id}
                        type="button"
                        className="aw-subagent-pill"
                        onClick={() => {
                          selectWatchedAgent(agent.id);
                          onShowPlanGraph();
                        }}
                        title={`Prompt: ${sub.prompt}`}
                      >
                        <CornerDownRight size={11} />
                        <span>Sub: {sub.name}</span>
                        <span className="aw-sub-status">
                          {sub.state === "done" ? "done" : "running"}
                        </span>
                      </button>
                    ))}
                  </div>
                );
              })}
            </div>

            {/* Selected Agent Details: 1. Prompt -> 2. Worktree Commit/Push/PR -> 3. Files */}
            {detailAgent ? (
              <div className="aw-detail">
                <div className="aw-detail-title-row">
                  <span
                    className="aw-agent-swatch"
                    style={{ background: detailAgent.color }}
                  />
                  <h3 className="aw-detail-title">
                    {detailAgent.shortLabel} · {detailAgent.name}
                  </h3>
                  <span className="aw-cli-tag">{detailAgent.cli}</span>
                  <button
                    type="button"
                    className="aw-mini-btn"
                    style={{ marginLeft: "auto" }}
                    onClick={() => openSubAgentComposer(detailAgent.id)}
                    title="Delegate a subtask to a sub-agent in this worktree"
                  >
                    <Plus size={10} /> Sub-agent
                  </button>
                </div>

                {/* 1. Original Prompt */}
                <div className="aw-prompt-card">
                  <span className="aw-prompt-label">Original Prompt</span>
                  <p className="aw-prompt-text">“{detailAgent.prompt}”</p>
                </div>

                {/* 2. Isolated Worktree + Commit / Push / Create PR */}
                <div className="aw-worktree-box">
                  <div className="aw-wt-meta">
                    <span title="Isolated git worktree directory">
                      <FolderGit2 size={12} /> <code>{detailAgent.worktree}</code>
                    </span>
                    <span title="Git branch">
                      <GitBranch size={12} /> <code>{detailAgent.branch}</code>
                    </span>
                  </div>

                  <div className="aw-wt-actions">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={gitBusyId === detailAgent.id}
                      onClick={() => void handleGitAction(detailAgent.id, false)}
                      title={`Commit & push inside ${detailAgent.worktree} without touching main`}
                    >
                      {gitBusyId === detailAgent.id ? (
                        <LoaderCircle size={12} className="spin" />
                      ) : (
                        <UploadCloud size={12} />
                      )}
                      Commit &amp; Push
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={gitBusyId === detailAgent.id}
                      onClick={() => void handleGitAction(detailAgent.id, true)}
                      title="Commit, push worktree branch, and open Pull Request"
                    >
                      <GitPullRequest size={12} /> Create PR
                    </button>
                  </div>

                  {detailAgent.syncMessage ? (
                    <div className="aw-wt-status">
                      <Check size={11} /> {detailAgent.syncMessage}
                      {detailAgent.prUrl ? (
                        <a
                          href={detailAgent.prUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="aw-pr-link"
                        >
                          Open PR <ExternalLink size={10} />
                        </a>
                      ) : null}
                    </div>
                  ) : null}
                  {gitError ? <div className="inline-error">{gitError}</div> : null}
                </div>

                {/* 3. Sub-agents (if any) */}
                {detailAgent.subAgents.length > 0 ? (
                  <div className="aw-subs-section">
                    <div className="section-label">Sub-agents ({detailAgent.subAgents.length})</div>
                    {detailAgent.subAgents.map((sub) => (
                      <div key={sub.id} className="aw-sub-card">
                        <div className="aw-sub-card-top">
                          <CornerDownRight size={12} />
                          <strong>{sub.name}</strong>
                          <span className={`pill ${sub.state === "done" ? "pill--ok" : "pill--muted"}`}>
                            {sub.state}
                          </span>
                        </div>
                        <div className="aw-sub-prompt">“{sub.prompt}”</div>
                      </div>
                    ))}
                  </div>
                ) : null}

                {/* 4. Files & Functions This Agent Is Editing */}
                <div className="aw-paths-header">
                  <span className="section-label">
                    Files Edited ({detailAgent.paths.length})
                  </span>
                </div>

                <div className="aw-path-cards">
                  {detailAgent.paths.map((mod) => {
                    const sharedWith = (conflicts.get(mod.path) ?? []).filter(
                      (a) => a.id !== detailAgent.id,
                    );
                    const folderPath = sectorForFilePath(mod.path);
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
                              setEnlargedSector(folderPath);
                              onShowPlanGraph();
                            }}
                          >
                            <FileCode size={13} className="aw-status-icon is-modified" />
                            <PathText path={mod.path} maxDirChars={24} />
                          </button>
                          <div className="aw-diff-stat">
                            <span className="is-add">+{mod.additions}</span>
                            <span className="is-del">−{mod.deletions}</span>
                          </div>
                        </div>

                        {mod.subAgentName ? (
                          <div className="aw-sub-owner-tag">
                            <CornerDownRight size={10} /> {mod.subAgentName}
                          </div>
                        ) : null}

                        <div className="aw-fn-ops">
                          {mod.operations.map((op) => (
                            <div key={`${op.op}:${op.name}`} className="aw-fn-op-compact">
                              <OpBadge op={op.op} />
                              <code className={`aw-fn-name${op.op === "delete" ? " is-strike" : ""}`}>
                                {op.name}()
                              </code>
                              <span className="aw-fn-why">— {op.summary}</span>
                            </div>
                          ))}
                        </div>

                        {sharedWith.length > 0 ? (
                          <div className="aw-path-overlap">
                            <AlertTriangle size={11} />
                            <span>
                              Also edited by{" "}
                              <strong>
                                {sharedWith.map((a) => `${a.shortLabel} (${a.name})`).join(", ")}
                              </strong>
                            </span>
                          </div>
                        ) : null}

                        <div className="aw-path-foot">
                          <button
                            type="button"
                            className="aw-mini-btn"
                            onClick={() => {
                              setEnlargedSector(folderPath);
                              onShowPlanGraph();
                            }}
                          >
                            <Maximize2 size={10} /> Zoom on Map
                          </button>
                          <button
                            type="button"
                            className="aw-mini-btn"
                            onClick={() => onOpenFile(mod.path)}
                          >
                            <Code2 size={11} /> View Code
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </>
        ) : (
          /* ---------------- PR Review Tab (Clean & Guided) ---------------- */
          <>
            <form
              className="aw-pr-loader"
              onSubmit={(e) => {
                e.preventDefault();
                void handleLoadPr();
              }}
            >
              <input
                className="text-input"
                value={prRefInput}
                onChange={(e) => setPrRefInput(e.target.value)}
                placeholder="PR # or URL (empty = current branch)"
                aria-label="Pull request number or URL"
              />
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={prLoading}
              >
                {prLoading ? <LoaderCircle size={12} className="spin" /> : null}
                Load PR
              </button>
            </form>
            {prError ? <div className="inline-error aw-pr-error">{prError}</div> : null}

            <div className="aw-pr-hero">
              <div className="aw-pr-top">
                <span className="pill pill--accent">PR #{ws.prReview.number}</span>
                {ws.prReview.source && ws.prReview.source !== "demo" ? (
                  <span className="pill pill--ok">
                    {ws.prReview.source === "github" ? "live GitHub" : "local git"}
                  </span>
                ) : null}
                <span className="aw-branch">
                  <GitBranch size={11} /> {ws.prReview.headBranch} → {ws.prReview.baseBranch}
                </span>
              </div>
              <h3 className="aw-pr-title">
                {ws.prReview.title}
                {ws.prReview.url ? (
                  <a
                    href={ws.prReview.url}
                    target="_blank"
                    rel="noreferrer"
                    className="aw-pr-ext"
                    title="Open PR on GitHub"
                  >
                    <ExternalLink size={12} />
                  </a>
                ) : null}
              </h3>
              <div className="aw-pr-progress">
                <div className="aw-pr-progress-row">
                  <span className="section-label">Reviewed Paths</span>
                  <span className="aw-pr-pct">
                    {reviewStats.done}/{reviewStats.total} ({reviewStats.pct}%)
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
                                <PathText path={item.path} maxDirChars={22} />
                              </button>
                              <div className="aw-diff-stat">
                                <span className="is-add">+{item.additions}</span>
                                <span className="is-del">−{item.deletions}</span>
                              </div>
                            </div>

                            <div className="aw-review-note">{item.reviewNote}</div>

                            {item.operations.length > 0 ? (
                              <div className="aw-fn-ops">
                                {item.operations.map((op) => (
                                  <div key={`${op.op}:${op.name}`} className="aw-fn-op-compact">
                                    <OpBadge op={op.op} />
                                    <code className={`aw-fn-name${op.op === "delete" ? " is-strike" : ""}`}>
                                      {op.name}()
                                    </code>
                                    <span className="aw-fn-why">— {op.summary}</span>
                                  </div>
                                ))}
                              </div>
                            ) : null}

                            <div className="aw-path-foot">
                              <button
                                type="button"
                                className="aw-mini-btn"
                                onClick={() => {
                                  setEnlargedSector(secPath);
                                  onShowPlanGraph();
                                }}
                              >
                                <Maximize2 size={10} /> Zoom on Map
                              </button>
                              <button
                                type="button"
                                className="aw-mini-btn"
                                onClick={() => onOpenFile(item.path)}
                              >
                                <Code2 size={11} /> View Code
                              </button>
                              <button
                                type="button"
                                className="aw-mini-btn"
                                onClick={() => toggleReviewPathChecked(sec.id, item.path)}
                              >
                                <Check size={11} /> {item.reviewed ? "Done" : "Mark Reviewed"}
                              </button>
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
