import {
  BookOpenText,
  Bot,
  ChevronDown,
  Code2,
  FolderOpen,
  GitPullRequest,
  GraduationCap,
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
  ShieldCheck,
  Users,
  Waves,
  Waypoints,
} from "lucide-react";
import { getModelForAgent, useAppSettings } from "../lib/appSettings";
import { toggleHarness, useHarness } from "../lib/harnessStore";
import { agentDisplayName } from "../lib/format";
import { usePopover } from "../hooks/usePopover";
import { getPathConflicts, toggleWatchPanel, useAgentWorkspace } from "../lib/agentWorkspace";
import type { AgentId, AgentInfo } from "../types/wire";
import type { ViewId } from "../types/ui";
import { useI18n } from "../i18n";

const VIEW_TABS: { id: ViewId; label: string; Icon: typeof Waypoints }[] = [
  { id: "graph", label: "Graph", Icon: Waypoints },
  { id: "symbol", label: "Symbol", Icon: Code2 },
  { id: "map", label: "Map", Icon: MapIcon },
  { id: "flow", label: "Flow", Icon: Route },
  { id: "entries", label: "Entries", Icon: LogIn },
  { id: "review", label: "Review", Icon: GitPullRequest },
  { id: "agents", label: "Agents", Icon: Users },
  { id: "rules", label: "Rules", Icon: ShieldCheck },
  { id: "learn", label: "Learn", Icon: GraduationCap },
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
  calmMode: boolean;
  onToggleCalm: () => void;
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
  calmMode,
  onToggleCalm,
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
  const { t } = useI18n();
  const project = usePopover<HTMLDivElement>();
  const harness = useHarness();
  // Subscribe so the model portion of the chip updates as soon as settings change.
  useAppSettings();
  const agentWs = useAgentWorkspace();
  const conflictCount = getPathConflicts(agentWs.agents).size;

  const isMac =
    typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
  const shortcut = isMac ? "⌘K" : "Ctrl K";
  const selectedInfo = agents.find((a) => a.id === selectedAgent && a.installed) ?? null;
  const detecting = agentsLoading && agents.length === 0;
  const agentName = selectedInfo ? selectedInfo.name || agentDisplayName(selectedInfo.id) : "";
  const model = selectedInfo ? getModelForAgent(selectedInfo.id) : null;

  const agentChipTitle = selectedInfo
    ? model
      ? t("Coding agent: {agent} · {model} — open Settings", { agent: agentName, model })
      : t("Coding agent: {agent} · CLI default — open Settings", { agent: agentName })
    : detecting
      ? t("Detecting coding agents…")
      : t("No coding agent detected — open Settings");

  const showSidebar = !sidebarCollapsed;

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          type="button"
          className="icon-btn topbar-sidebar-toggle"
          onClick={onToggleSidebar}
          title={showSidebar ? t("Hide sidebar") : t("Show sidebar")}
          aria-label={showSidebar ? t("Hide sidebar") : t("Show sidebar")}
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
                <span>{t("Project")}</span>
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
                <FolderOpen size={14} /> {t("Open another folder…")}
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
                {indexing ? t("Indexing…") : t("Reindex project")}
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
                <House size={14} /> {t("Back to start")}
              </button>
            </div>
          ) : null}
        </div>
      </div>

      <nav className="topbar-tabs" role="tablist" aria-label={t("Views")}>
        {VIEW_TABS.map(({ id, label, Icon }) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={view === id}
            aria-label={t(label)}
            title={t(label)}
            className={`view-tab${view === id ? " is-active" : ""}`}
            onClick={() => onViewChange(id)}
          >
            <Icon size={14} />
            <span>{t(label)}</span>
          </button>
        ))}
      </nav>

      <button
        type="button"
        className="topbar-search"
        onClick={onOpenPalette}
        title={t("Search symbols ({shortcut})", { shortcut })}
        aria-label={t("Search symbols")}
      >
        <Search size={14} className="topbar-search-icon" />
        <span className="topbar-search-text">{t("Search symbols…")}</span>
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
            <span className="settings-agent-chip-label">{t("Detecting…")}</span>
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
            <span className="settings-agent-chip-label">{t("No agent")}</span>
          )}
          <span
            className={`status-dot ${
              selectedInfo ? "is-ok" : detecting ? "is-pending" : "is-warn"
            }`}
          />
        </button>

        <button
          type="button"
          className={`icon-btn settings-topbar-btn harness-topbar-btn${
            harness.open ? " is-active" : ""
          }`}
          onClick={toggleHarness}
          title={t("Harness side panel — docs & web")}
          aria-label={t("Harness side panel — docs & web")}
          aria-pressed={harness.open}
        >
          <BookOpenText size={16} />
        </button>

        <button
          type="button"
          className="icon-btn topbar-inspector-toggle"
          onClick={onToggleInspector}
          title={inspectorCollapsed ? t("Show inspector panel") : t("Hide inspector panel")}
          aria-label={inspectorCollapsed ? t("Show inspector panel") : t("Hide inspector panel")}
          aria-pressed={!inspectorCollapsed}
          disabled={focusMode || !hasSelection}
        >
          {inspectorCollapsed ? <PanelRightOpen size={16} /> : <PanelRightClose size={16} />}
        </button>

        <button
          type="button"
          className={`icon-btn settings-topbar-btn${calmMode ? " is-active" : ""}`}
          onClick={onToggleCalm}
          title={calmMode ? t("Turn off calm mode") : t("Calm mode — quieter UI")}
          aria-label={calmMode ? t("Turn off calm mode") : t("Calm mode — quieter UI")}
          aria-pressed={calmMode}
        >
          <Waves size={15} />
        </button>

        <button
          type="button"
          className={`icon-btn settings-topbar-btn${focusMode ? " is-active" : ""}`}
          onClick={onToggleFocus}
          title={focusMode ? t("Exit focus mode") : t("Focus mode — hide panels")}
          aria-label={focusMode ? t("Exit focus mode") : t("Focus mode — hide panels")}
          aria-pressed={focusMode}
        >
          {focusMode ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
        </button>

        <button
          type="button"
          className="icon-btn settings-topbar-btn"
          onClick={onOpenSettings}
          title={t("Settings")}
          aria-label={t("Settings")}
        >
          <Settings size={16} />
        </button>

        <button
          type="button"
          className="btn btn-ghost btn-sm topbar-reindex"
          onClick={onReindex}
          disabled={indexing}
          title={t("Rebuild the code graph from source")}
        >
          <RefreshCw size={13} className={indexing ? "spin" : ""} />
          <span className="topbar-reindex-label">{indexing ? t("Indexing…") : t("Reindex")}</span>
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
