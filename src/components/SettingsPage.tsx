import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  AlertCircle,
  Braces,
  Check,
  ChevronRight,
  Languages,
  Monitor,
  Moon,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Sun,
  Terminal,
  X,
} from "lucide-react";
import { agentDisplayName } from "../lib/format";
import { useI18n } from "../i18n";
import type {
  AgentId,
  AgentInfo,
  DefaultViewSetting,
  LanguageSetting,
  Settings,
  TextSizeSetting,
  ThemeSetting,
  UiSettings,
} from "../types/wire";
import { ModelCombobox } from "./settings/ModelCombobox";

const AGENT_ORDER: AgentId[] = ["claude", "codex", "opencode"];

const AGENT_META: Record<
  AgentId,
  { label: string; Icon: typeof Sparkles; tone: "claude" | "codex" | "opencode" }
> = {
  claude: { label: "Claude Code", Icon: Sparkles, tone: "claude" },
  codex: { label: "Codex", Icon: Terminal, tone: "codex" },
  opencode: { label: "opencode", Icon: Braces, tone: "opencode" },
};

const THEME_OPTIONS: { value: ThemeSetting; label: string; hint: string; Icon: typeof Sun }[] = [
  { value: "dark", label: "Dark", hint: "Warm charcoal", Icon: Moon },
  { value: "light", label: "Light", hint: "Warm paper", Icon: Sun },
  { value: "system", label: "System", hint: "Match your OS", Icon: Monitor },
];

const TEXT_SIZES: { value: TextSizeSetting; label: string }[] = [
  { value: "compact", label: "Compact" },
  { value: "comfortable", label: "Comfortable" },
  { value: "large", label: "Large" },
];

const VIEW_OPTIONS: { value: DefaultViewSetting; label: string }[] = [
  { value: "graph", label: "Graph" },
  { value: "symbol", label: "Symbol" },
  { value: "map", label: "Map" },
  { value: "flow", label: "Flow" },
  { value: "entries", label: "Entries" },
  { value: "review", label: "Review changes" },
  { value: "agents", label: "Agents" },
  { value: "rules", label: "Rules" },
  { value: "learn", label: "Learn" },
];

const LANGUAGE_OPTIONS: { value: LanguageSetting; label: string }[] = [
  { value: "en", label: "English" },
  { value: "zh", label: "简体中文" },
];

export interface SettingsPageProps {
  open: boolean;
  onClose: () => void;
  agents: AgentInfo[];
  agentsLoading: boolean;
  agentsError: string | null;
  onRefreshAgents: () => void;
  selectedAgent: AgentId | null;
  onChooseAgent: (id: AgentId) => void | Promise<unknown>;
  settings: Settings;
  onUpdateSettings: (patch: Partial<Settings>) => Promise<string | null>;
}

export function SettingsPage({
  open,
  onClose,
  agents,
  agentsLoading,
  agentsError,
  onRefreshAgents,
  selectedAgent,
  onChooseAgent,
  settings,
  onUpdateSettings,
}: SettingsPageProps) {
  const { t, lang } = useI18n();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const resetTimerRef = useRef<number | null>(null);
  const [interfaceErrors, setInterfaceErrors] = useState<Record<string, string>>({});
  const [widthsReset, setWidthsReset] = useState(false);

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus({ preventScroll: true });
  }, [open]);

  useEffect(
    () => () => {
      if (resetTimerRef.current != null) window.clearTimeout(resetTimerRef.current);
    },
    [],
  );

  if (!open) return null;

  const ui = settings.ui ?? {};
  const textSize: TextSizeSetting =
    ui.textSize === "compact" || ui.textSize === "large" ? ui.textSize : "comfortable";
  const defaultView: DefaultViewSetting = VIEW_OPTIONS.some((v) => v.value === ui.defaultView)
    ? (ui.defaultView as DefaultViewSetting)
    : "graph";
  const reduceMotion = Boolean(ui.reduceMotion);
  const calmMode = Boolean(ui.calmMode);
  const theme: ThemeSetting = ui.theme === "light" || ui.theme === "system" ? ui.theme : "dark";

  const pendingAgents = agentsLoading && agents.length === 0;
  const agentRows = AGENT_ORDER.map((id) => {
    const info = agents.find((a) => a.id === id);
    const meta = AGENT_META[id];
    return {
      id,
      name: info?.name || meta.label || agentDisplayName(id),
      installed: Boolean(info?.installed),
      version: info?.version ?? null,
      path: info?.path ?? null,
      Icon: meta.Icon,
      tone: meta.tone,
    };
  });
  const installedCount = agentRows.filter((row) => row.installed).length;

  const selectedAgentName = selectedAgent
    ? agents.find((a) => a.id === selectedAgent)?.name ||
      AGENT_META[selectedAgent].label ||
      agentDisplayName(selectedAgent)
    : "";

  const saveUi = async (key: string, patch: UiSettings) => {
    setInterfaceErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    const err = await onUpdateSettings({ ui: patch });
    if (err) setInterfaceErrors((prev) => ({ ...prev, [key]: err }));
  };

  const renderUiError = (key: string, label: string) =>
    interfaceErrors[key] ? (
      <div className="settings-inline-error" role="alert">
        <AlertCircle size={13} />
        <span>
          {t("Couldn’t save {label}: {error}. Previous setting restored — try again.", {
            label,
            error: interfaceErrors[key],
          })}
        </span>
      </div>
    ) : null;

  const resetPanelWidths = () => {
    try {
      window.localStorage.removeItem("wecode.sidebarWidth");
      window.localStorage.removeItem("wecode.inspectorWidth");
    } catch {
      // localStorage can be unavailable — still broadcast the reset to mounted panels.
    }
    window.dispatchEvent(new CustomEvent("wecode:layout-reset"));
    setWidthsReset(true);
    if (resetTimerRef.current != null) window.clearTimeout(resetTimerRef.current);
    resetTimerRef.current = window.setTimeout(() => {
      resetTimerRef.current = null;
      setWidthsReset(false);
    }, 2200);
  };

  const onBackdropMouseDown = (ev: ReactMouseEvent<HTMLDivElement>) => {
    if (ev.target === ev.currentTarget) onClose();
  };

  const onBackdropKeyDown = (ev: ReactKeyboardEvent<HTMLDivElement>) => {
    if (ev.key !== "Escape" || ev.defaultPrevented) return;
    ev.preventDefault();
    ev.stopPropagation();
    onClose();
  };

  return (
    <div
      className="settings-modal-backdrop"
      role="presentation"
      onMouseDown={onBackdropMouseDown}
      onKeyDown={onBackdropKeyDown}
    >
      <div
        className="settings-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-modal-title"
        tabIndex={-1}
        ref={panelRef}
      >
        <header className="settings-modal-head">
          <h2 id="settings-modal-title" className="settings-modal-title">
            {t("Settings")}
          </h2>
          <button
            type="button"
            className="settings-modal-close"
            onClick={onClose}
            title={t("Close settings")}
            aria-label={t("Close settings")}
          >
            <X size={16} />
          </button>
        </header>

        <div className="settings-modal-body">
          {/* 1. Agent + model override */}
          <section className="settings-section" aria-labelledby="settings-agent-heading">
            <div className="settings-section-head">
              <div className="settings-section-headtext">
                <h3 id="settings-agent-heading" className="settings-section-title">
                  {t("Agent")}
                </h3>
                <p className="settings-section-desc">
                  {t("Choose the local CLI for Explain and Ask.")}
                </p>
              </div>
              <button
                type="button"
                className="settings-refresh"
                onClick={onRefreshAgents}
                disabled={agentsLoading}
                title={t("Re-scan for installed CLIs")}
              >
                <RefreshCw size={13} className={agentsLoading ? "spin" : ""} />
                <span>{agentsLoading ? t("Refreshing…") : t("Refresh")}</span>
              </button>
            </div>

            <div className="settings-agent-grid" role="radiogroup" aria-label={t("Coding agent")}>
              {agentRows.map((row) => {
                const isSelected = selectedAgent === row.id;
                const disabled = !row.installed || pendingAgents;
                const Icon = row.Icon;
                return (
                  <button
                    key={row.id}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    className={`settings-agent-card${isSelected ? " is-selected" : ""}`}
                    disabled={disabled}
                    onClick={() => {
                      if (!isSelected && !disabled) void onChooseAgent(row.id);
                    }}
                    title={row.installed && row.path ? row.path : undefined}
                  >
                    <span className={`settings-agent-glyph is-${row.tone}`} aria-hidden="true">
                      <Icon size={15} />
                    </span>
                    <span className="settings-agent-main">
                      <span className="settings-agent-name">{row.name}</span>
                      {row.installed ? (
                        <span className="settings-agent-status is-ok">
                          <Check size={12} /> {t("Installed")}
                          {row.version ? ` · ${row.version}` : ""}
                        </span>
                      ) : pendingAgents ? (
                        <span className="settings-agent-status">{t("Checking…")}</span>
                      ) : (
                        <span className="settings-agent-status is-missing">{t("Not found")}</span>
                      )}
                    </span>
                    <span
                      className={`settings-radio${isSelected ? " is-selected" : ""}`}
                      aria-hidden="true"
                    >
                      {isSelected ? <Check size={11} /> : null}
                    </span>
                  </button>
                );
              })}
            </div>

            {agentsError ? (
              <div className="settings-inline-error" role="alert">
                <AlertCircle size={13} />
                <span>
                  {t("Couldn’t detect coding agents: {error}. Use Refresh to scan again.", {
                    error: agentsError,
                  })}
                </span>
              </div>
            ) : null}
            {!pendingAgents && installedCount === 0 && !agentsError ? (
              <p className="settings-note">
                {t(
                  "No coding-agent CLI was found on your PATH. Install Claude Code, Codex, or opencode, then refresh.",
                )}
              </p>
            ) : null}

            <div className="settings-model-block">
              <div className="settings-model-head">
                <h4 id="settings-model-heading" className="settings-subheading">
                  {t("Model")}
                  {selectedAgent ? (
                    <span className="settings-subheading-meta">{selectedAgentName}</span>
                  ) : null}
                </h4>
                <p className="settings-row-help">
                  {t("Used for Explain, Ask, and agent rules.")}
                </p>
              </div>
              {selectedAgent ? (
                <ModelCombobox
                  key={selectedAgent}
                  agent={selectedAgent}
                  agentName={selectedAgentName}
                  storedValue={settings.models?.[selectedAgent] ?? ""}
                  onUpdateSettings={onUpdateSettings}
                />
              ) : (
                <p className="settings-note settings-note--tight">
                  {t("Select an installed coding agent above to configure its model.")}
                </p>
              )}
            </div>
          </section>

          {/* 2. Appearance */}
          <section className="settings-section" aria-labelledby="settings-appearance-heading">
            <div className="settings-section-head">
              <div className="settings-section-headtext">
                <h3 id="settings-appearance-heading" className="settings-section-title">
                  {t("Appearance")}
                </h3>
                <p className="settings-section-desc">
                  {t("Language, theme, text size, and calm mode.")}
                </p>
              </div>
            </div>

            <div className="settings-rows">
              <div className="settings-row-block">
                <div className="settings-row">
                  <div className="settings-row-text">
                    <span className="settings-row-label" id="settings-language-label">
                      <Languages size={13} className="settings-row-label-icon" aria-hidden="true" />{" "}
                      {t("Language")}
                    </span>
                    <span className="settings-row-help">
                      {t("Interface and explanation language.")}
                    </span>
                  </div>
                  <div
                    className="settings-seg"
                    role="radiogroup"
                    aria-labelledby="settings-language-label"
                  >
                    {LANGUAGE_OPTIONS.map((opt) => {
                      const active = lang === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          lang={opt.value === "zh" ? "zh-CN" : "en"}
                          className={`settings-seg-btn${active ? " is-active" : ""}`}
                          onClick={() => {
                            if (ui.language !== opt.value) {
                              void saveUi("language", { language: opt.value });
                            }
                          }}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
                {renderUiError("language", t("language"))}
              </div>

              <div className="settings-row-block">
                <div className="settings-row settings-row--stack">
                  <div className="settings-row-text">
                    <span className="settings-row-label" id="settings-theme-label">
                      {t("Theme")}
                    </span>
                    <span className="settings-row-help">
                      {t("Choose a look, or follow your system.")}
                    </span>
                  </div>
                  <div
                    className="settings-theme-options"
                    role="radiogroup"
                    aria-labelledby="settings-theme-label"
                  >
                    {THEME_OPTIONS.map((opt) => {
                      const active = theme === opt.value;
                      const Icon = opt.Icon;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className={`settings-theme-card${active ? " is-active" : ""}`}
                          onClick={() => {
                            if (!active) void saveUi("theme", { theme: opt.value });
                          }}
                        >
                          <span
                            className={`settings-theme-swatch is-${opt.value}`}
                            aria-hidden="true"
                          >
                            <span className="settings-theme-swatch-side" />
                            <span className="settings-theme-swatch-main">
                              <span className="settings-theme-swatch-line" />
                              <span className="settings-theme-swatch-line is-short" />
                              <span className="settings-theme-swatch-accent" />
                            </span>
                          </span>
                          <span className="settings-theme-card-text">
                            <span className="settings-theme-card-label">
                              <Icon size={13} /> {t(opt.label)}
                            </span>
                            <span className="settings-theme-card-hint">{t(opt.hint)}</span>
                          </span>
                          <span
                            className={`settings-theme-check${active ? " is-active" : ""}`}
                            aria-hidden="true"
                          >
                            {active ? <Check size={11} /> : null}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
                {renderUiError("theme", t("theme"))}
              </div>

              <div className="settings-row-block">
                <div className="settings-row">
                  <div className="settings-row-text">
                    <span className="settings-row-label" id="settings-text-size-label">
                      {t("Text size")}
                    </span>
                    <span className="settings-row-help">{t("Base text size across WeCode.")}</span>
                  </div>
                  <div
                    className="settings-seg"
                    role="radiogroup"
                    aria-labelledby="settings-text-size-label"
                  >
                    {TEXT_SIZES.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={textSize === opt.value}
                        className={`settings-seg-btn${textSize === opt.value ? " is-active" : ""}`}
                        onClick={() => {
                          if (textSize !== opt.value) {
                            void saveUi("textSize", { textSize: opt.value });
                          }
                        }}
                      >
                        {t(opt.label)}
                      </button>
                    ))}
                  </div>
                </div>
                {renderUiError("textSize", t("text size"))}
              </div>

              <div className="settings-row-block">
                <div className="settings-row">
                  <div className="settings-row-text">
                    <span className="settings-row-label" id="settings-calm-mode-label">
                      {t("Calm mode")}
                    </span>
                    <span className="settings-row-help">
                      {t("Quieter surfaces, less motion, clearer labels.")}
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={calmMode}
                    aria-labelledby="settings-calm-mode-label"
                    className={`settings-switch${calmMode ? " is-on" : ""}`}
                    onClick={() => void saveUi("calmMode", { calmMode: !calmMode })}
                  >
                    <span className="settings-switch-knob" aria-hidden="true" />
                  </button>
                </div>
                {renderUiError("calmMode", t("calm mode"))}
              </div>
            </div>

            {/* Secondary appearance options stay collapsed so the dialog opens short. */}
            <details className="settings-more">
              <summary className="settings-more-summary">
                <ChevronRight size={14} className="settings-more-chevron" aria-hidden="true" />
                <span className="settings-more-text">
                  <span className="settings-more-title">{t("More appearance options")}</span>
                  <span className="settings-more-hint">
                    {t("Motion, default view, and panel widths.")}
                  </span>
                </span>
              </summary>
              <div className="settings-rows settings-more-body">
                <div className="settings-row-block">
                  <div className="settings-row">
                    <div className="settings-row-text">
                      <span className="settings-row-label" id="settings-reduce-motion-label">
                        {t("Reduce motion")}
                      </span>
                      <span className="settings-row-help">
                        {t("Turn off animations and transitions")}
                      </span>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={reduceMotion}
                      aria-labelledby="settings-reduce-motion-label"
                      className={`settings-switch${reduceMotion ? " is-on" : ""}`}
                      onClick={() =>
                        void saveUi("reduceMotion", { reduceMotion: !reduceMotion })
                      }
                    >
                      <span className="settings-switch-knob" aria-hidden="true" />
                    </button>
                  </div>
                  {renderUiError("reduceMotion", t("reduce motion"))}
                </div>

                <div className="settings-row-block">
                  <label className="settings-row" htmlFor="settings-default-view">
                    <span className="settings-row-text">
                      <span className="settings-row-label">{t("Default view")}</span>
                      <span className="settings-row-help">
                        {t("View opened when you enter a project.")}
                      </span>
                    </span>
                    <select
                      id="settings-default-view"
                      className="settings-select"
                      value={defaultView}
                      onChange={(ev) => {
                        const value = ev.target.value as DefaultViewSetting;
                        if (value !== defaultView)
                          void saveUi("defaultView", { defaultView: value });
                      }}
                    >
                      {VIEW_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {t(opt.label)}
                        </option>
                      ))}
                    </select>
                  </label>
                  {renderUiError("defaultView", t("default view"))}
                </div>

                <div className="settings-row-block">
                  <div className="settings-row">
                    <div className="settings-row-text">
                      <span className="settings-row-label">{t("Panel widths")}</span>
                      <span className="settings-row-help">
                        {t("Restore the sidebar and inspector to their default widths.")}
                      </span>
                    </div>
                    <div className="settings-reset-group">
                      {widthsReset ? (
                        <span className="settings-saved" aria-live="polite">
                          <Check size={13} /> {t("Reset")}
                        </span>
                      ) : null}
                      <button type="button" className="settings-btn" onClick={resetPanelWidths}>
                        <RotateCcw size={13} /> {t("Reset panel widths")}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </details>
          </section>
        </div>
      </div>
    </div>
  );
}
