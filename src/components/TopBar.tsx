import {
  Bot,
  ChevronDown,
  Code2,
  FolderOpen,
  GitPullRequest,
  House,
  LogIn,
  Map as MapIcon,
  Maximize2,
  Minimize2,
  PanelLeft,
  PanelLeftClose,
  PanelRightClose,
  PanelRightOpen,
  RefreshCw,
  Route,
  Search,
  Settings,
  Waypoints,
} from "lucide-react";
import { getModelForAgent, useAppSettings } from "../lib/appSettings";
import { agentDisplayName } from "../lib/format";
import { usePopover } from "../hooks/usePopover";
import { computePathConflicts, toggleWatchPanel, useAgentWorkspace } from "../lib/agentWorkspace";
import type { AgentId, AgentInfo } from "../types/wire";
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
  view: ViewId;
  onViewChange: (view: ViewId) => void;
  onOpenPalette: () => void;
  agents: AgentInfo[];
  agentsLoading: boolean;
  selectedAgent: AgentId | null;
  onOpenSettings: () => void;
  focusMode: boolean;
  onToggleFocus: () => void;
  indexing: boolean;
  onReindex: () => void;
  onOpenAnother: () => void;
  onGoHome: () => void;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  inspectorCollapsed: boolean;
  onToggleInspector: () => void;
  /** Whether there is an active selection for the inspector to show. */
  hasSelection?: boolean;
}

export function TopBar({
  projectName,
  projectRoot,
  view,
  onViewChange,
  onOpenPalette,
  agents,
  agentsLoading,
  selectedAgent,
  onOpenSettings,
  focusMode,
  onToggleFocus,
  indexing,
  onReindex,
  onOpenAnother,
  onGoHome,
  sidebarCollapsed,
  onToggleSidebar,
  inspectorCollapsed,
  onToggleInspector,
  hasSelection = true,
}: TopBarProps) {
  const project = usePopover<HTMLDivElement>();
  // Subscribe so the model portion of the chip updates as soon as settings change.
  useAppSettings();
  const agentWs = useAgentWorkspace();
  const conflictCount = computePathConflicts(agentWs.agents).size;

  const isMac =
    typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
  const shortcut = isMac ? "⌘K" : "Ctrl K";
  const selectedInfo = agents.find((a) => a.id === selectedAgent && a.installed) ?? null;
  const detecting = agentsLoading && agents.length === 0;
  const agentName = selectedInfo ? selectedInfo.name || agentDisplayName(selectedInfo.id) : "";
  const model = selectedInfo ? getModelForAgent(selectedInfo.id) : null;

  const agentChipTitle = selectedInfo
    ? `Coding agent: ${agentName}${model ? ` · ${model}` : " · CLI default"} — open Settings`
    : detecting
      ? "Detecting coding agents…"
      : "No coding agent detected — open Settings";

  const showSidebar = !sidebarCollapsed;

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          type="button"
          className="icon-btn topbar-sidebar-toggle"
          onClick={onToggleSidebar}
          title={showSidebar ? "Hide sidebar" : "Show sidebar"}
          aria-label={showSidebar ? "Hide sidebar" : "Show sidebar"}
          aria-pressed={showSidebar}
        >
          {showSidebar ? <PanelLeftClose size={16} /> : <PanelLeft size={16} />}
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

      <button
        type="button"
        className="topbar-search"
        onClick={onOpenPalette}
        title={`Search symbols (${shortcut})`}
        aria-label="Search symbols"
      >
        <Search size={14} className="topbar-search-icon" />
        <span className="topbar-search-text">Search symbols…</span>
        <kbd className="topbar-kbd">{shortcut}</kbd>
      </button>

      <div className="topbar-right">
        <button
          type="button"
          className="settings-agent-chip"
          onClick={onOpenSettings}
          title={agentChipTitle}
          aria-label={agentChipTitle}
        >
          <Bot size={14} className="settings-agent-chip-icon" aria-hidden="true" />
          {detecting ? (
            <span className="settings-agent-chip-label">Detecting…</span>
          ) : selectedInfo ? (
            <>
              <span className="settings-agent-chip-name">{agentName}</span>
              {model ? (
                <>
                  <span className="settings-agent-chip-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="settings-agent-chip-model" title={model}>
                    {model}
                  </span>
                </>
              ) : null}
            </>
          ) : (
            <span className="settings-agent-chip-label">No agent</span>
          )}
          <span
            className={`status-dot ${
              selectedInfo ? "is-ok" : detecting ? "is-pending" : "is-warn"
            }`}
          />
        </button>

        <button
          type="button"
          className="icon-btn topbar-inspector-toggle"
          onClick={onToggleInspector}
          title={inspectorCollapsed ? "Show inspector" : "Hide inspector"}
          aria-label={inspectorCollapsed ? "Show inspector" : "Hide inspector"}
          aria-pressed={!inspectorCollapsed}
          disabled={focusMode || !hasSelection}
        >
          {inspectorCollapsed ? <PanelRightOpen size={16} /> : <PanelRightClose size={16} />}
        </button>

        <button
          type="button"
          className={`icon-btn settings-topbar-btn${focusMode ? " is-active" : ""}`}
          onClick={onToggleFocus}
          title={focusMode ? "Exit focus mode" : "Focus mode — hide panels"}
          aria-label={focusMode ? "Exit focus mode" : "Focus mode — hide panels"}
          aria-pressed={focusMode}
        >
          {focusMode ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
        </button>

        <button
          type="button"
          className="icon-btn settings-topbar-btn"
          onClick={onOpenSettings}
          title="Settings"
          aria-label="Settings"
        >
          <Settings size={16} />
        </button>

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
