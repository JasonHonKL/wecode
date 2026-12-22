import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  Bot,
  Braces,
  Check,
  ChevronDown,
  LoaderCircle,
  Search,
  Settings,
  Sparkles,
  Terminal,
} from "lucide-react";
import { agentDisplayName, errMsg } from "../lib/format";
import { getAgentModels, loadAgentModels, useAgentModels } from "../lib/agentModels";
import { useI18n } from "../i18n";
import type { AgentId, AgentInfo } from "../types/wire";

export interface AgentModelPickerProps {
  agents: AgentInfo[];
  agentsLoading?: boolean;
  selectedAgent: AgentId | null;
  onChooseAgent: (id: AgentId) => void | Promise<unknown>;
  /** Persisted model for selectedAgent; "" means the CLI default. */
  model: string;
  /** Saves a model for an agent; resolves null on success or an error string. */
  onSaveModel: (agent: AgentId, model: string) => Promise<string | null>;
  variant?: "compact" | "chip";
  disabled?: boolean;
  onOpenSettings?: () => void;
  className?: string;
}

const AGENT_ICONS: Record<AgentId, typeof Sparkles> = {
  claude: Sparkles,
  codex: Terminal,
  opencode: Braces,
};

const POP_WIDTH = 332;
const VIEWPORT_MARGIN = 8;
const POP_GAP = 6;
const POP_MAX_HEIGHT = 460;
const POP_COMFORTABLE_HEIGHT = 320;

interface PopPlacement {
  left: number;
  width: number;
  maxHeight: number;
  top?: number;
  bottom?: number;
}

type RowAction =
  | { kind: "default" }
  | { kind: "model"; value: string }
  | { kind: "custom"; value: string };

function AgentGlyph({ id, size, className }: { id: AgentId; size: number; className: string }) {
  const Icon = AGENT_ICONS[id] ?? Bot;
  return <Icon size={size} className={className} aria-hidden="true" />;
}

export function AgentModelPicker({
  agents,
  agentsLoading = false,
  selectedAgent,
  onChooseAgent,
  model,
  onSaveModel,
  variant = "compact",
  disabled = false,
  onOpenSettings,
  className,
}: AgentModelPickerProps) {
  const { t } = useI18n();
  const baseId = useId();
  const popId = `${baseId}-pop`;
  const listId = `${baseId}-list`;

  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<PopPlacement | null>(null);
  const [query, setQuery] = useState("");
  const [highlightIndex, setHighlightIndex] = useState(-1);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const savingRef = useRef(false);
  const saveSeqRef = useRef(0);

  const modelsState = useAgentModels(selectedAgent);
  const installedAgents = useMemo(() => agents.filter((a) => a.installed), [agents]);
  const selectedInfo = selectedAgent
    ? (agents.find((a) => a.id === selectedAgent && a.installed) ?? null)
    : null;
  const detecting = agentsLoading && agents.length === 0;
  const triggerDisabled = disabled || installedAgents.length === 0;

  const agentName = selectedInfo
    ? selectedInfo.name || agentDisplayName(selectedInfo.id)
    : selectedAgent
      ? agents.find((a) => a.id === selectedAgent)?.name || agentDisplayName(selectedAgent)
      : "";
  const trimmedModel = model.trim();
  const isDefaultModel = trimmedModel === "" || trimmedModel.toLowerCase() === "default";
  const modelLabel = isDefaultModel ? t("Default model") : trimmedModel;
  const triggerTitle = selectedInfo
    ? t("Coding agent: {agent} · {model} — change agent or model", {
        agent: agentName,
        model: modelLabel,
      })
    : detecting
      ? t("Detecting agents…")
      : t("Change coding agent and model");

  const closePopover = useCallback((restoreFocus: boolean) => {
    saveSeqRef.current += 1;
    savingRef.current = false;
    setOpen(false);
    setSaving(false);
    setQuery("");
    setHighlightIndex(-1);
    setSaveError(null);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  // Close if the trigger becomes disabled while the popover is open.
  useEffect(() => {
    if (open && triggerDisabled) closePopover(false);
  }, [open, triggerDisabled, closePopover]);

  // A new agent starts with a clean filter and no stale save error.
  useEffect(() => {
    setQuery("");
    setHighlightIndex(-1);
    setSaveError(null);
  }, [selectedAgent]);

  // Dismiss on outside pointerdown, Escape, resize and outside scroll.
  useEffect(() => {
    if (!open) return;

    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target) || popRef.current?.contains(target)) return;
      closePopover(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || ev.isComposing) return;
      ev.preventDefault();
      ev.stopPropagation();
      closePopover(true);
    };
    const onResize = () => closePopover(false);
    const onScroll = (ev: Event) => {
      const target = ev.target;
      if (target instanceof Node && popRef.current?.contains(target)) return;
      closePopover(false);
    };

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, closePopover]);

  // Focus the filter as soon as the popover opens so typing filters right away.
  useEffect(() => {
    if (!open) return;
    searchRef.current?.focus({ preventScroll: true });
  }, [open]);

  // Explicitly load on demand when opened (the hook also auto-loads on first use).
  useEffect(() => {
    if (!open || !selectedAgent) return;
    if (getAgentModels(selectedAgent).status === "idle") {
      void loadAgentModels(selectedAgent);
    }
  }, [open, selectedAgent]);

  const computePlacement = useCallback((): PopPlacement | null => {
    const el = triggerRef.current;
    if (!el || typeof window === "undefined") return null;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.max(0, Math.min(POP_WIDTH, vw - VIEWPORT_MARGIN * 2));

    // Right-align for the chip, or when a left-aligned popover would spill off-screen.
    let left = variant === "chip" ? rect.right - width : rect.left;
    if (variant !== "chip" && rect.left + width > vw - VIEWPORT_MARGIN) {
      left = rect.right - width;
    }
    const maxLeft = Math.max(VIEWPORT_MARGIN, vw - width - VIEWPORT_MARGIN);
    left = Math.min(Math.max(left, VIEWPORT_MARGIN), maxLeft);

    const viewportMaxHeight = Math.max(120, Math.min(POP_MAX_HEIGHT, vh - 24));
    const spaceBelow = vh - rect.bottom - POP_GAP - VIEWPORT_MARGIN;
    const spaceAbove = rect.top - POP_GAP - VIEWPORT_MARGIN;
    const comfortable = Math.min(viewportMaxHeight, POP_COMFORTABLE_HEIGHT);
    const placeAbove = spaceBelow < comfortable && spaceAbove > spaceBelow;

    if (placeAbove) {
      return {
        left,
        width,
        maxHeight: Math.max(80, Math.min(viewportMaxHeight, spaceAbove)),
        bottom: Math.max(VIEWPORT_MARGIN, vh - rect.top + POP_GAP),
      };
    }
    return {
      left,
      width,
      maxHeight: Math.max(80, Math.min(viewportMaxHeight, spaceBelow)),
      top: Math.max(VIEWPORT_MARGIN, rect.bottom + POP_GAP),
    };
  }, [variant]);

  const toggleOpen = () => {
    if (triggerDisabled) return;
    if (open) {
      closePopover(false);
      return;
    }
    const next = computePlacement();
    if (!next) return;
    saveSeqRef.current += 1;
    savingRef.current = false;
    setPlacement(next);
    setQuery("");
    setHighlightIndex(-1);
    setSaveError(null);
    setSaving(false);
    setOpen(true);
  };

  const trimmedQuery = query.trim();
  const lowerQuery = trimmedQuery.toLowerCase();
  const suggestions = modelsState.models;
  const loading = modelsState.status === "loading";
  const loadError = modelsState.status === "error" ? modelsState.error : null;

  const filteredModels = useMemo(() => {
    if (!lowerQuery) return suggestions;
    return suggestions.filter((m) => m.toLowerCase().includes(lowerQuery));
  }, [suggestions, lowerQuery]);

  const exactSuggestion = useMemo(() => {
    if (!trimmedQuery) return null;
    return suggestions.find((m) => m.toLowerCase() === lowerQuery) ?? null;
  }, [suggestions, trimmedQuery, lowerQuery]);

  const showCustom = trimmedQuery.length > 0 && exactSuggestion === null;

  const rows = useMemo<RowAction[]>(() => {
    const out: RowAction[] = [{ kind: "default" }];
    for (const m of filteredModels) out.push({ kind: "model", value: m });
    if (showCustom) out.push({ kind: "custom", value: trimmedQuery });
    return out;
  }, [filteredModels, showCustom, trimmedQuery]);

  useEffect(() => {
    setHighlightIndex((i) => (i >= rows.length ? rows.length - 1 : i));
  }, [rows.length]);

  useEffect(() => {
    if (!open || highlightIndex < 0) return;
    const el = listRef.current?.querySelector<HTMLElement>(
      `[data-model-idx="${highlightIndex}"]`,
    );
    el?.scrollIntoView?.({ block: "nearest" });
  }, [highlightIndex, open, rows.length]);

  const saveModel = useCallback(
    async (nextValue: string) => {
      if (!selectedAgent || savingRef.current) return;
      savingRef.current = true;
      const seq = ++saveSeqRef.current;
      setSaving(true);
      setSaveError(null);
      let error: string | null;
      try {
        error = await onSaveModel(selectedAgent, nextValue);
      } catch (e) {
        error = errMsg(e);
      }
      if (seq !== saveSeqRef.current) return;
      savingRef.current = false;
      setSaving(false);
      if (error == null) {
        closePopover(true);
      } else {
        setSaveError(error);
        searchRef.current?.focus({ preventScroll: true });
      }
    },
    [selectedAgent, onSaveModel, closePopover],
  );

  const activateRow = useCallback(
    (row: RowAction) => {
      if (row.kind === "default") void saveModel("");
      else void saveModel(row.value);
    },
    [saveModel],
  );

  const handleChooseAgent = async (id: AgentId) => {
    if (savingRef.current) return;
    setQuery("");
    setHighlightIndex(-1);
    setSaveError(null);
    searchRef.current?.focus({ preventScroll: true });
    try {
      await onChooseAgent(id);
    } catch {
      // Selection errors belong to the parent; keep the picker open and usable.
    }
  };

  const onSearchKeyDown = (ev: ReactKeyboardEvent<HTMLInputElement>) => {
    if (ev.nativeEvent.isComposing) return;
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      if (rows.length === 0) return;
      setHighlightIndex((i) => (i < 0 ? 0 : (i + 1) % rows.length));
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      if (rows.length === 0) return;
      setHighlightIndex((i) => (i < 0 ? rows.length - 1 : (i - 1 + rows.length) % rows.length));
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      if (savingRef.current || !selectedAgent) return;
      const row = highlightIndex >= 0 ? rows[highlightIndex] : undefined;
      if (row) {
        activateRow(row);
      } else if (trimmedQuery) {
        if (exactSuggestion) void saveModel(exactSuggestion);
        else void saveModel(trimmedQuery);
      } else {
        void saveModel("");
      }
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      closePopover(true);
    }
  };

  const renderModelLabel = (value: string) => {
    const slash = value.indexOf("/");
    if (slash < 0) {
      return <span className="agent-model-option-model">{value}</span>;
    }
    return (
      <>
        <span className="agent-model-option-provider">{value.slice(0, slash + 1)}</span>
        <span className="agent-model-option-model">{value.slice(slash + 1)}</span>
      </>
    );
  };

  const triggerClass =
    variant === "chip"
      ? `settings-agent-chip agent-model-trigger agent-model-trigger--chip${
          className ? ` ${className}` : ""
        }`
      : `agent-model-trigger agent-model-trigger--compact${
          className ? ` ${className}` : ""
        }`;
  const rowsDisabled = saving || !selectedAgent;
  const customIdx = showCustom ? rows.length - 1 : -1;

  const popStyle: CSSProperties | null = placement
    ? {
        left: placement.left,
        width: placement.width,
        maxHeight: placement.maxHeight,
        ...(placement.bottom != null
          ? { bottom: placement.bottom }
          : { top: placement.top ?? VIEWPORT_MARGIN }),
      }
    : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={triggerClass}
        onClick={toggleOpen}
        disabled={triggerDisabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        aria-label={triggerTitle}
        title={triggerTitle}
      >
        {variant === "compact" ? (
          <>
            <Bot size={14} className="agent-model-trigger-icon" aria-hidden="true" />
            {detecting ? (
              <span className="agent-model-trigger-state">{t("Detecting…")}</span>
            ) : selectedInfo ? (
              <>
                <span className="agent-model-trigger-agent">{agentName}</span>
                <span className="agent-model-trigger-sep" aria-hidden="true">
                  ·
                </span>
                <span className="agent-model-trigger-model" title={modelLabel}>
                  {modelLabel}
                </span>
              </>
            ) : (
              <span className="agent-model-trigger-state">{t("No agent")}</span>
            )}
            <ChevronDown size={13} className="agent-model-trigger-chevron" aria-hidden="true" />
          </>
        ) : (
          <>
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
            <ChevronDown size={12} className="agent-model-trigger-chevron" aria-hidden="true" />
          </>
        )}
      </button>

      {open && placement && popStyle && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={popRef}
              id={popId}
              className="agent-model-pop"
              role="dialog"
              aria-label={t("Coding agent and model")}
              style={popStyle}
            >
              <div className="agent-model-pop-body">
                <section className="agent-model-section">
                  <div className="agent-model-section-head">
                    <span className="agent-model-section-label">{t("Agents")}</span>
                  </div>
                  {detecting ? (
                    <div className="agent-model-state" role="status">
                      <LoaderCircle size={13} className="spin" aria-hidden="true" />
                      <span>{t("Detecting agents…")}</span>
                    </div>
                  ) : installedAgents.length === 0 ? (
                    <div className="agent-model-state agent-model-state--empty">
                      {t("No coding agent installed")}
                    </div>
                  ) : (
                    <div
                      className="agent-model-agents"
                      role="radiogroup"
                      aria-label={t("Agents")}
                    >
                      {installedAgents.map((a) => {
                        const checked = selectedAgent === a.id;
                        const label = a.name || agentDisplayName(a.id);
                        return (
                          <button
                            key={a.id}
                            type="button"
                            role="radio"
                            aria-checked={checked}
                            className={`agent-model-agent${checked ? " is-selected" : ""}`}
                            disabled={saving}
                            title={label}
                            onMouseDown={(ev) => ev.preventDefault()}
                            onClick={() => void handleChooseAgent(a.id)}
                          >
                            <AgentGlyph id={a.id} size={14} className="agent-model-agent-icon" />
                            <span className="agent-model-agent-name">{label}</span>
                            {checked ? (
                              <Check size={13} className="agent-model-agent-check" aria-hidden="true" />
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </section>

                <section className="agent-model-section agent-model-section--models">
                  <div className="agent-model-section-head">
                    <span className="agent-model-section-label">{t("Model")}</span>
                    {selectedInfo ? (
                      <span className="agent-model-section-agent">{agentName}</span>
                    ) : null}
                  </div>

                  <div className="agent-model-search-wrap">
                    <Search size={14} className="agent-model-search-icon" aria-hidden="true" />
                    <input
                      ref={searchRef}
                      type="text"
                      className="agent-model-search"
                      role="combobox"
                      aria-expanded={true}
                      aria-controls={listId}
                      aria-autocomplete="list"
                      aria-activedescendant={
                        highlightIndex >= 0 && highlightIndex < rows.length
                          ? `${listId}-opt-${highlightIndex}`
                          : undefined
                      }
                      aria-label={t("Search models")}
                      placeholder={t("Filter models…")}
                      value={query}
                      autoFocus
                      spellCheck={false}
                      autoComplete="off"
                      onChange={(ev) => {
                        setQuery(ev.target.value);
                        setHighlightIndex(-1);
                        setSaveError(null);
                      }}
                      onKeyDown={onSearchKeyDown}
                    />
                    {saving ? (
                      <span
                        className="agent-model-search-spin"
                        role="status"
                        aria-label={t("Saving…")}
                      >
                        <LoaderCircle size={14} className="spin" aria-hidden="true" />
                      </span>
                    ) : null}
                  </div>

                  {saveError ? (
                    <div className="agent-model-error" role="alert">
                      <AlertCircle size={13} aria-hidden="true" />
                      <span>{t("Couldn't save model: {error}", { error: saveError })}</span>
                    </div>
                  ) : null}

                  <div
                    className="agent-model-list"
                    id={listId}
                    role="listbox"
                    aria-label={t("Model")}
                    ref={listRef}
                  >
                    <button
                      type="button"
                      role="option"
                      id={`${listId}-opt-0`}
                      aria-selected={isDefaultModel}
                      data-model-idx={0}
                      className={`agent-model-option agent-model-default${
                        highlightIndex === 0 ? " is-active" : ""
                      }`}
                      disabled={rowsDisabled}
                      title={t("Use the CLI's default model")}
                      onMouseDown={(ev) => ev.preventDefault()}
                      onMouseMove={() => {
                        if (!rowsDisabled && highlightIndex !== 0) setHighlightIndex(0);
                      }}
                      onClick={() => activateRow({ kind: "default" })}
                    >
                      <span className="agent-model-option-label">
                        {t("CLI default")}{" "}
                        <span className="agent-model-option-dim">{t("(no --model)")}</span>
                      </span>
                      {isDefaultModel ? (
                        <Check size={13} className="agent-model-check" aria-hidden="true" />
                      ) : null}
                    </button>

                    {loading ? (
                      <div className="agent-model-state" role="status">
                        <LoaderCircle size={13} className="spin" aria-hidden="true" />
                        <span>{t("Loading models…")}</span>
                      </div>
                    ) : null}

                    {filteredModels.map((m, i) => {
                      const idx = 1 + i;
                      const isCurrent = !isDefaultModel && trimmedModel === m;
                      return (
                        <button
                          key={m}
                          type="button"
                          role="option"
                          id={`${listId}-opt-${idx}`}
                          aria-selected={isCurrent}
                          data-model-idx={idx}
                          className={`agent-model-option agent-model-model${
                            highlightIndex === idx ? " is-active" : ""
                          }`}
                          disabled={rowsDisabled}
                          title={m}
                          onMouseDown={(ev) => ev.preventDefault()}
                          onMouseMove={() => {
                            if (!rowsDisabled && highlightIndex !== idx) setHighlightIndex(idx);
                          }}
                          onClick={() => activateRow({ kind: "model", value: m })}
                        >
                          <span className="agent-model-option-label">{renderModelLabel(m)}</span>
                          {isCurrent ? (
                            <Check size={13} className="agent-model-check" aria-hidden="true" />
                          ) : null}
                        </button>
                      );
                    })}

                    {loadError ? (
                      <div className="agent-model-load-error" role="status" title={loadError}>
                        <span>
                          {t("Couldn't load model suggestions. Type a model id and press Enter.")}
                        </span>
                        <button
                          type="button"
                          className="agent-model-retry"
                          disabled={!selectedAgent}
                          onClick={() => {
                            if (selectedAgent) void loadAgentModels(selectedAgent, { force: true });
                          }}
                        >
                          {t("Retry")}
                        </button>
                      </div>
                    ) : null}

                    {!selectedAgent ? (
                      <div className="agent-model-state agent-model-state--empty">
                        {t("Choose a coding agent to pick a model.")}
                      </div>
                    ) : !loading && !loadError && suggestions.length === 0 && !trimmedQuery ? (
                      <div className="agent-model-state agent-model-state--empty">
                        {t("No model suggestions — type a model id.")}
                      </div>
                    ) : null}

                    {showCustom ? (
                      <button
                        type="button"
                        role="option"
                        id={`${listId}-opt-${customIdx}`}
                        aria-selected={false}
                        data-model-idx={customIdx}
                        className={`agent-model-option agent-model-custom${
                          highlightIndex === customIdx ? " is-active" : ""
                        }`}
                        disabled={rowsDisabled}
                        title={trimmedQuery}
                        onMouseDown={(ev) => ev.preventDefault()}
                        onMouseMove={() => {
                          if (!rowsDisabled && highlightIndex !== customIdx) {
                            setHighlightIndex(customIdx);
                          }
                        }}
                        onClick={() => activateRow({ kind: "custom", value: trimmedQuery })}
                      >
                        <span className="agent-model-option-label agent-model-custom-label">
                          {t("Use custom model: {model}", { model: trimmedQuery })}
                        </span>
                      </button>
                    ) : null}
                  </div>
                </section>
              </div>

              {onOpenSettings ? (
                <div className="agent-model-foot">
                  <button
                    type="button"
                    className="agent-model-settings-link"
                    onClick={() => {
                      closePopover(false);
                      onOpenSettings();
                    }}
                  >
                    <Settings size={13} aria-hidden="true" />
                    <span>{t("All settings")}</span>
                  </button>
                </div>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
