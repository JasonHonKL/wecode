import {
  Bot,
  Check,
  ChevronDown,
  Code2,
  FolderOpen,
  GitPullRequest,
  House,
  LogIn,
  Map as MapIcon,
  PanelLeft,
  PanelLeftClose,
  RefreshCw,
  Route,
  Search,
  Waypoints,
} from "lucide-react";
import { agentDisplayName, formatNumber } from "../lib/format";
import { usePopover } from "../hooks/usePopover";
import { computePathConflicts, toggleWatchPanel, useAgentWorkspace } from "../lib/agentWorkspace";
import type { AgentId, AgentInfo, GraphStats } from "../types/wire";
import type { ViewId } from "../types/ui";

const VIEW_TABS: { id: ViewId; label: string; Icon: typeof Waypoints }[] = [
  { id: "graph", label: "Graph", Icon: Waypoints },
  { id: "symbol", label: "Symbol", Icon: Code2 },
  { id: "map", label: "Map", Icon: MapIcon },
  { id: "flow", label: "Flow", Icon: Route },
  { id: "entries", label: "Entries", Icon: LogIn },
];

interface TopBarProps {
  projectName: string;
  projectRoot: string;
  stats: GraphStats | null;
  view: ViewId;
  onViewChange: (view: ViewId) => void;
  onOpenPalette: () => void;
  agents: AgentInfo[];
  agentsLoading: boolean;
  agentsError: string | null;
  selectedAgent: AgentId | null;
  onChooseAgent: (id: AgentId) => void;
  onRefreshAgents: () => void;
  indexing: boolean;
  onReindex: () => void;
  onOpenAnother: () => void;
  onGoHome: () => void;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
}

export function TopBar({
  projectName,
  projectRoot,
  stats,
  view,
  onViewChange,
  onOpenPalette,
  agents,
  agentsLoading,
  agentsError,
  selectedAgent,
  onChooseAgent,
  onRefreshAgents,
  indexing,
  onReindex,
  onOpenAnother,
  onGoHome,
  sidebarCollapsed,
  onToggleSidebar,
}: TopBarProps) {
  const project = usePopover<HTMLDivElement>();
  const agent = usePopover<HTMLDivElement>();
  const agentWs = useAgentWorkspace();
  const conflictCount = computePathConflicts(agentWs.agents).size;

  const isMac =
    typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
  const shortcut = isMac ? "⌘K" : "Ctrl K";
  const selectedInfo = agents.find((a) => a.id === selectedAgent && a.installed) ?? null;
  const anyInstalled = agents.some((a) => a.installed);

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          type="button"
          className="icon-btn topbar-sidebar-toggle"
          onClick={onToggleSidebar}
          title={sidebarCollapsed ? "Show sidebar" : "Hide sidebar"}
          aria-label={sidebarCollapsed ? "Show sidebar" : "Hide sidebar"}
          aria-pressed={!sidebarCollapsed}
        >
          {sidebarCollapsed ? <PanelLeft size={16} /> : <PanelLeftClose size={16} />}
        </button>

        <div className="brand" title="WeCode">
          <span className="brand-mark" aria-hidden="true">
            W
          </span>
          <span className="brand-name">WeCode</span>
        </div>

        <span className="topbar-divider" aria-hidden="true" />

        <div className="popover-wrap" ref={project.ref}>
          <button
            type="button"
            className={`project-btn${project.open ? " is-open" : ""}`}
            onClick={project.toggle}
            title={projectRoot}
            aria-haspopup="menu"
            aria-expanded={project.open}
          >
            <span className="project-btn-name">{projectName}</span>
            <ChevronDown size={12} className="project-btn-chevron" />
          </button>
          {project.open ? (
            <div className="popover project-popover" role="menu">
              <div className="popover-head">
                <span>Project</span>
              </div>
              <div className="popover-path" title={projectRoot}>
                {projectRoot}
              </div>
              <button
                type="button"
                className="menu-item"
                role="menuitem"
                onClick={() => {
                  project.setOpen(false);
                  onOpenAnother();
                }}
              >
                <FolderOpen size={14} /> Open another folder…
              </button>
              <button
                type="button"
                className="menu-item"
                role="menuitem"
                onClick={() => {
                  project.setOpen(false);
                  onReindex();
                }}
                disabled={indexing}
              >
                <RefreshCw size={14} className={indexing ? "spin" : ""} />{" "}
                {indexing ? "Indexing…" : "Reindex project"}
              </button>
              <div className="popover-sep" />
              <button
                type="button"
                className="menu-item"
                role="menuitem"
                onClick={() => {
                  project.setOpen(false);
                  onGoHome();
                }}
              >
                <House size={14} /> Back to start
              </button>
            </div>
          ) : null}
        </div>

        {stats ? (
          <div className="topbar-stats" title="Indexed files · symbols · edges">
            <span>{formatNumber(stats.files)} files</span>
            <span className="dot-sep">·</span>
            <span>{formatNumber(stats.nodes)} nodes</span>
            <span className="dot-sep">·</span>
            <span>{formatNumber(stats.edges)} edges</span>
          </div>
        ) : null}
      </div>

      <nav className="topbar-tabs" role="tablist" aria-label="Views">
        {VIEW_TABS.map(({ id, label, Icon }) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={view === id}
            className={`view-tab${view === id ? " is-active" : ""}`}
            onClick={() => onViewChange(id)}
          >
            <Icon size={14} />
            <span>{label}</span>
          </button>
        ))}
      </nav>

      <div className="topbar-right">
        <button
          type="button"
          className="topbar-search"
          onClick={onOpenPalette}
          title={`Search symbols (${shortcut})`}
          aria-label="Search symbols"
        >
          <Search size={14} className="topbar-search-icon" />
          <span className="topbar-search-text">Search…</span>
          <kbd className="topbar-kbd">{shortcut}</kbd>
        </button>

        <div className="popover-wrap" ref={agent.ref}>
          <button
            type="button"
            className={`agent-btn${agent.open ? " is-open" : ""}`}
            onClick={agent.toggle}
            aria-haspopup="menu"
            aria-expanded={agent.open}
            title="Coding agent"
          >
            <Bot size={14} />
            <span className="agent-btn-label">
              {agentsLoading && agents.length === 0
                ? "Detecting…"
                : selectedInfo
                  ? selectedInfo.name
                  : "No agent"}
            </span>
            <span
              className={`status-dot ${
                selectedInfo ? "is-ok" : agentsLoading && agents.length === 0 ? "is-pending" : "is-warn"
              }`}
            />
            <ChevronDown size={12} className="agent-btn-chevron" />
          </button>
          {agent.open ? (
            <div className="popover agent-popover" role="menu">
              <div className="popover-head">
                <span>Default coding agent</span>
                <button
                  type="button"
                  className="icon-btn icon-btn--sm"
                  onClick={onRefreshAgents}
                  title="Re-scan for installed CLIs"
                  aria-label="Re-scan for installed CLIs"
                >
                  <RefreshCw size={12} className={agentsLoading ? "spin" : ""} />
                </button>
              </div>
              {agentsError ? (
                <div className="inline-error">Agent detection failed: {agentsError}</div>
              ) : null}
              <div className="agent-list">
                {agents.length === 0 && !agentsLoading && !agentsError ? (
                  <div className="popover-empty">No coding-agent CLIs detected.</div>
                ) : null}
                {agents.map((a) => {
                  const isSelected = a.id === selectedAgent;
                  return (
                    <button
                      key={a.id}
                      type="button"
                      className={`agent-row${isSelected ? " is-selected" : ""}`}
                      disabled={!a.installed}
                      role="menuitemradio"
                      aria-checked={isSelected}
                      onClick={() => {
                        onChooseAgent(a.id);
                        agent.setOpen(false);
                      }}
                    >
                      <span className={`status-dot ${a.installed ? "is-ok" : "is-off"}`} />
                      <span className="agent-row-main">
                        <span className="agent-row-name">{a.name || agentDisplayName(a.id)}</span>
                        <span className="agent-row-sub">
                          {a.installed
                            ? [a.version, a.path].filter(Boolean).join(" · ") || "installed"
                            : "not found on PATH"}
                        </span>
                      </span>
                      {isSelected ? <Check size={13} className="agent-row-check" /> : null}
                    </button>
                  );
                })}
              </div>
              {!agentsLoading && !anyInstalled ? (
                <div className="popover-note">
                  No coding-agent CLI found — install Claude Code, Codex, or opencode, then re-scan.
                </div>
              ) : null}
              <div className="popover-foot">Used for Explain and Ask. Runs locally, read-only.</div>
            </div>
          ) : null}
        </div>

        <button
          type="button"
          className="btn btn-ghost btn-sm topbar-reindex"
          onClick={onReindex}
          disabled={indexing}
          title="Rebuild the code graph from source"
        >
          <RefreshCw size={13} className={indexing ? "spin" : ""} />
          <span className="topbar-reindex-label">{indexing ? "Indexing…" : "Reindex"}</span>
        </button>

        <button
          type="button"
          className={`btn btn-sm topbar-watch-btn${agentWs.panelOpen ? " is-active" : ""}`}
          onClick={() => toggleWatchPanel()}
          title="Toggle Multi-Agent PR & Review Path Coordinator"
          aria-pressed={agentWs.panelOpen}
        >
          <GitPullRequest size={13} />
          <span>Agents &amp; PR</span>
          <span className="topbar-watch-badge">{agentWs.agents.length}</span>
          {conflictCount > 0 ? (
            <span className="topbar-conflict-dot" title={`${conflictCount} overlapping path(s)`} />
          ) : null}
        </button>
      </div>
    </header>
  );
}
