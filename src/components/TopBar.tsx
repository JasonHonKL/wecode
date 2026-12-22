import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  BookOpenText,
  Bot,
  Check,
  ChevronDown,
  Code2,
  Ellipsis,
  FolderOpen,
  Github,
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
import { useOpenPrs } from "../lib/pullRequests";
import type { AgentId, AgentInfo } from "../types/wire";
import type { ViewId } from "../types/ui";
import { useI18n } from "../i18n";

/** The four primary destinations that stay one click away. */
const PRIMARY_TABS: { id: ViewId; label: string; Icon: typeof Waypoints }[] = [
  { id: "graph", label: "Graph", Icon: Waypoints },
  { id: "review", label: "Review", Icon: GitPullRequest },
  { id: "agents", label: "Agents", Icon: Users },
  { id: "learn", label: "Learn", Icon: GraduationCap },
];

/** Secondary views tucked into the More menu. */
const MORE_VIEWS: { id: ViewId; label: string; Icon: typeof Waypoints }[] = [
  { id: "map", label: "Map", Icon: MapIcon },
  { id: "flow", label: "Flow", Icon: Route },
  { id: "entries", label: "Entries", Icon: LogIn },
  { id: "symbol", label: "Symbol", Icon: Code2 },
  { id: "rules", label: "Rules", Icon: ShieldCheck },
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
  prPanelOpen: boolean;
  onTogglePrPanel: () => void;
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
  prPanelOpen,
  onTogglePrPanel,
}: TopBarProps) {
  const { t } = useI18n();
  const project = usePopover<HTMLDivElement>();
  const more = usePopover<HTMLDivElement>();
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const pendingMoreFocusRef = useRef<"first" | "last">("first");
  const harness = useHarness();
  // Subscribe so the model portion of the chip tooltip updates as soon as settings change.
  useAppSettings();
  const { prs } = useOpenPrs();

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
  const activeMoreView = MORE_VIEWS.find((item) => item.id === view) ?? null;
  const moreLabel = activeMoreView
    ? `${t("More")} · ${t(activeMoreView.label)}`
    : t("More");

  // Move focus into the menu when it opens, and close on Escape with focus restored to the trigger.
  useEffect(() => {
    if (!more.open) return;
    const menu = moreMenuRef.current;
    const items = menu
      ? Array.from(menu.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([disabled])'))
      : [];
    const target = pendingMoreFocusRef.current === "last" ? items[items.length - 1] : items[0];
    target?.focus();

    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      more.setOpen(false);
      moreBtnRef.current?.focus();
    };
    // Capture phase so Escape only closes the menu (and does not also exit focus mode).
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [more.open, more.setOpen]);

  const openMore = (focus: "first" | "last") => {
    pendingMoreFocusRef.current = focus;
    more.setOpen(true);
  };

  const closeMoreAndFocus = () => {
    more.setOpen(false);
    moreBtnRef.current?.focus();
  };

  const runMoreAction = (action: () => void) => {
    closeMoreAndFocus();
    action();
  };

  const onMoreMenuKeyDown = (ev: ReactKeyboardEvent<HTMLDivElement>) => {
    const menu = moreMenuRef.current;
    if (!menu) return;
    const items = Array.from(
      menu.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([disabled])'),
    );
    if (items.length === 0) return;
    const current = document.activeElement as HTMLElement | null;
    const idx = current ? items.indexOf(current) : -1;
    let next = -1;
    if (ev.key === "ArrowDown") next = idx < 0 ? 0 : (idx + 1) % items.length;
    else if (ev.key === "ArrowUp") next = idx <= 0 ? items.length - 1 : idx - 1;
    else if (ev.key === "Home") next = 0;
    else if (ev.key === "End") next = items.length - 1;
    else if (ev.key === "Tab") {
      more.setOpen(false);
      return;
    }
    if (next >= 0) {
      ev.preventDefault();
      items[next].focus();
    }
  };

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

      <div className="topbar-nav">
        <nav className="topbar-tabs" role="tablist" aria-label={t("Views")}>
          {PRIMARY_TABS.map(({ id, label, Icon }) => (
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
              <Icon size={14} aria-hidden="true" />
              <span>{t(label)}</span>
            </button>
          ))}
        </nav>

        <div className={`popover-wrap topbar-more-wrap${more.open ? " is-open" : ""}`} ref={more.ref}>
          <button
            ref={moreBtnRef}
            type="button"
            className={`topbar-more-btn${more.open ? " is-open" : ""}${
              activeMoreView ? " is-current" : ""
            }`}
            onClick={() => {
              if (more.open) more.setOpen(false);
              else openMore("first");
            }}
            onKeyDown={(ev) => {
              if (ev.key === "ArrowDown") {
                ev.preventDefault();
                openMore("first");
              } else if (ev.key === "ArrowUp") {
                ev.preventDefault();
                openMore("last");
              }
            }}
            aria-haspopup="menu"
            aria-expanded={more.open}
            aria-controls={more.open ? "topbar-more-menu" : undefined}
            aria-label={moreLabel}
            title={moreLabel}
          >
            <Ellipsis size={15} aria-hidden="true" />
            <span className="topbar-more-text" aria-hidden="true">
              {t("More")}
              {activeMoreView ? (
                <span className="topbar-more-current"> · {t(activeMoreView.label)}</span>
              ) : null}
            </span>
            {activeMoreView ? <span className="topbar-more-dot" aria-hidden="true" /> : null}
          </button>

          {more.open ? (
            <div
              id="topbar-more-menu"
              className="popover topbar-more-menu"
              role="menu"
              aria-label={t("More")}
              ref={moreMenuRef}
              onKeyDown={onMoreMenuKeyDown}
            >
              <div role="group" aria-labelledby="topbar-more-views-label">
                <div className="popover-head" id="topbar-more-views-label">
                  <span>{t("Views")}</span>
                </div>
                {MORE_VIEWS.map(({ id, label, Icon }) => {
                  const current = view === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={current}
                      aria-current={current ? "page" : undefined}
                      tabIndex={-1}
                      className={`menu-item topbar-more-item${current ? " is-current" : ""}`}
                      onClick={() => runMoreAction(() => onViewChange(id))}
                    >
                      <Icon size={14} aria-hidden="true" />
                      <span className="topbar-more-item-label">{t(label)}</span>
                      {current ? (
                        <Check size={14} className="topbar-more-check" aria-hidden="true" />
                      ) : null}
                    </button>
                  );
                })}
              </div>

              <div className="popover-sep" role="separator" />

              <div role="group" aria-labelledby="topbar-more-tools-label">
                <div className="popover-head" id="topbar-more-tools-label">
                  <span>{t("Tools")}</span>
                </div>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={prPanelOpen}
                  aria-label={
                    prs.length > 0 ? t("Pull requests ({n})", { n: prs.length }) : t("Pull requests")
                  }
                  tabIndex={-1}
                  className={`menu-item topbar-more-item${prPanelOpen ? " is-checked" : ""}`}
                  onClick={() => runMoreAction(onTogglePrPanel)}
                >
                  <Github size={14} aria-hidden="true" />
                  <span className="topbar-more-item-label">{t("Pull requests")}</span>
                  {prs.length > 0 ? (
                    <span className="topbar-more-badge" aria-hidden="true">
                      {prs.length}
                    </span>
                  ) : null}
                  {prPanelOpen ? (
                    <Check size={14} className="topbar-more-check" aria-hidden="true" />
                  ) : null}
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={harness.open}
                  tabIndex={-1}
                  className={`menu-item topbar-more-item${harness.open ? " is-checked" : ""}`}
                  onClick={() => runMoreAction(toggleHarness)}
                >
                  <BookOpenText size={14} aria-hidden="true" />
                  <span className="topbar-more-item-label">{t("Docs & web")}</span>
                  {harness.open ? (
                    <Check size={14} className="topbar-more-check" aria-hidden="true" />
                  ) : null}
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={calmMode}
                  tabIndex={-1}
                  className={`menu-item topbar-more-item${calmMode ? " is-checked" : ""}`}
                  onClick={() => runMoreAction(onToggleCalm)}
                >
                  <Waves size={14} aria-hidden="true" />
                  <span className="topbar-more-item-label">{t("Calm mode")}</span>
                  {calmMode ? (
                    <Check size={14} className="topbar-more-check" aria-hidden="true" />
                  ) : null}
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={focusMode}
                  tabIndex={-1}
                  className={`menu-item topbar-more-item${focusMode ? " is-checked" : ""}`}
                  onClick={() => runMoreAction(onToggleFocus)}
                >
                  {focusMode ? (
                    <Minimize2 size={14} aria-hidden="true" />
                  ) : (
                    <Maximize2 size={14} aria-hidden="true" />
                  )}
                  <span className="topbar-more-item-label">
                    {focusMode ? t("Exit focus mode") : t("Focus mode")}
                  </span>
                  {focusMode ? (
                    <Check size={14} className="topbar-more-check" aria-hidden="true" />
                  ) : null}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      <button
        type="button"
        className="topbar-search"
        onClick={onOpenPalette}
        title={t("Search symbols ({shortcut})", { shortcut })}
        aria-label={t("Search symbols")}
      >
        <Search size={14} className="topbar-search-icon" aria-hidden="true" />
        <span className="topbar-search-text">{t("Search symbols…")}</span>
        <kbd className="topbar-kbd" aria-hidden="true">
          {shortcut}
        </kbd>
      </button>

      <div className="topbar-right">
        <button
          type="button"
          className="settings-agent-chip"
          onClick={onOpenSettings}
          title={agentChipTitle}
          aria-label={agentChipTitle}
        >
          <Bot size={15} className="settings-agent-chip-icon" aria-hidden="true" />
          {detecting ? (
            <span className="settings-agent-chip-label">{t("Detecting…")}</span>
          ) : selectedInfo ? (
            <span className="settings-agent-chip-name">{agentName}</span>
          ) : (
            <span className="settings-agent-chip-label">{t("No agent")}</span>
          )}
          <span
            className={`status-dot ${
              selectedInfo ? "is-ok" : detecting ? "is-pending" : "is-warn"
            }`}
            aria-hidden="true"
          />
        </button>

        {hasSelection && !focusMode ? (
          <button
            type="button"
            className="icon-btn topbar-inspector-toggle"
            onClick={onToggleInspector}
            title={inspectorCollapsed ? t("Show inspector panel") : t("Hide inspector panel")}
            aria-label={inspectorCollapsed ? t("Show inspector panel") : t("Hide inspector panel")}
            aria-pressed={!inspectorCollapsed}
          >
            {inspectorCollapsed ? <PanelRightOpen size={16} /> : <PanelRightClose size={16} />}
          </button>
        ) : null}

        <button
          type="button"
          className="icon-btn settings-topbar-btn"
          onClick={onOpenSettings}
          title={t("Settings")}
          aria-label={t("Settings")}
        >
          <Settings size={16} />
        </button>
      </div>
    </header>
  );
}
