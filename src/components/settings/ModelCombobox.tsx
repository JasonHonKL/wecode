import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { AlertCircle, Check, ChevronDown, LoaderCircle } from "lucide-react";
import { listAgentModels } from "../../lib/ipc";
import { errMsg } from "../../lib/format";
import { useI18n } from "../../i18n";
import type { AgentId, Settings } from "../../types/wire";

/** Successful model suggestion lists, cached per agent for the session. */
const modelCache = new Map<AgentId, string[]>();

type ComboOption =
  | { kind: "default" }
  | { kind: "model"; value: string }
  | { kind: "custom"; value: string };

interface ModelComboboxProps {
  agent: AgentId;
  agentName: string;
  /** Current persisted value from settings.models[agent] ?? "" */
  storedValue: string;
  onUpdateSettings: (patch: Partial<Settings>) => Promise<string | null>;
}

export function ModelCombobox({ agent, agentName, storedValue, onUpdateSettings }: ModelComboboxProps) {
  const { t } = useI18n();
  const [text, setText] = useState(storedValue);
  const [open, setOpen] = useState(false);
  const [suggestions, setSuggestions] = useState<string[]>(() => modelCache.get(agent) ?? []);
  const [loading, setLoading] = useState(() => !modelCache.has(agent));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [justSaved, setJustSaved] = useState(false);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const savedTimerRef = useRef<number | null>(null);
  const saveSeqRef = useRef(0);
  const textRef = useRef(text);
  textRef.current = text;
  const listId = useId();

  // Load suggestions for the selected agent (cache successes for the session).
  useEffect(() => {
    const cached = modelCache.get(agent);
    if (cached) {
      setSuggestions(cached);
      setLoading(false);
      setLoadError(null);
      return;
    }
    let alive = true;
    setLoading(true);
    setLoadError(null);
    listAgentModels(agent)
      .then((list) => {
        if (!alive) return;
        const clean = Array.isArray(list)
          ? Array.from(
              new Set(list.filter((m): m is string => typeof m === "string" && m.trim().length > 0)),
            )
          : [];
        modelCache.set(agent, clean);
        setSuggestions(clean);
        setLoading(false);
      })
      .catch((e) => {
        if (!alive) return;
        setSuggestions([]);
        setLoading(false);
        setLoadError(errMsg(e));
      });
    return () => {
      alive = false;
    };
  }, [agent, reloadTick]);

  // Keep the input in sync with the persisted value (including optimistic saves / reverts).
  useEffect(() => {
    setText(storedValue);
  }, [storedValue]);

  useEffect(
    () => () => {
      if (savedTimerRef.current != null) window.clearTimeout(savedTimerRef.current);
    },
    [],
  );

  const trimmed = text.trim();

  const filtered = useMemo(() => {
    if (suggestions.length === 0) return [];
    if (!trimmed) return suggestions;
    const q = trimmed.toLowerCase();
    return suggestions.filter((m) => m.toLowerCase().includes(q));
  }, [suggestions, trimmed]);

  const exactSuggestion = useMemo(() => {
    if (!trimmed) return null;
    const lower = trimmed.toLowerCase();
    return suggestions.find((m) => m.toLowerCase() === lower) ?? null;
  }, [suggestions, trimmed]);

  const showCustom = trimmed.length > 0 && exactSuggestion === null;

  const options = useMemo<ComboOption[]>(() => {
    const out: ComboOption[] = [{ kind: "default" }];
    if (!loading) {
      for (const m of filtered) out.push({ kind: "model", value: m });
    }
    if (showCustom) out.push({ kind: "custom", value: trimmed });
    return out;
  }, [filtered, loading, showCustom, trimmed]);

  const preferredIndex = useCallback(
    (raw: string, list: string[], isLoading: boolean): number => {
      const q = raw.trim();
      if (!q) return 0;
      if (isLoading) return 1; // custom row (default is index 0)
      const lower = q.toLowerCase();
      const matching = list.filter((m) => m.toLowerCase().includes(lower));
      const exact = matching.findIndex((m) => m === q);
      if (exact >= 0) return 1 + exact;
      const exactCI = matching.findIndex((m) => m.toLowerCase() === lower);
      if (exactCI >= 0) return 1 + exactCI;
      const isSuggestion = list.some((m) => m.toLowerCase() === lower);
      if (!isSuggestion) return 1 + matching.length; // custom row
      return 1;
    },
    [],
  );

  // When suggestions finish loading (or fail) while the list is open, refresh the active row.
  useEffect(() => {
    if (!open) return;
    setActiveIndex(preferredIndex(textRef.current, suggestions, loading));
  }, [suggestions, loading, open, preferredIndex]);

  useEffect(() => {
    setActiveIndex((i) => Math.min(i, Math.max(0, options.length - 1)));
  }, [options.length]);

  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${activeIndex}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open, options.length]);

  const commit = useCallback(
    async (raw: string) => {
      const value = raw.trim();
      setOpen(false);
      const seq = ++saveSeqRef.current;
      if (value === storedValue.trim()) {
        setText(storedValue);
        return;
      }
      setText(value);
      setSaving(true);
      setSaveError(null);
      setJustSaved(false);
      const err = await onUpdateSettings({ models: { [agent]: value } });
      if (seq !== saveSeqRef.current) return;
      setSaving(false);
      if (err) {
        setSaveError(err);
        setText(storedValue);
        setJustSaved(false);
      } else {
        if (savedTimerRef.current != null) window.clearTimeout(savedTimerRef.current);
        setJustSaved(true);
        savedTimerRef.current = window.setTimeout(() => {
          savedTimerRef.current = null;
          setJustSaved(false);
        }, 2200);
      }
    },
    [agent, onUpdateSettings, storedValue],
  );

  const selectOption = useCallback(
    (opt: ComboOption) => {
      if (opt.kind === "default") void commit("");
      else void commit(opt.value);
    },
    [commit],
  );

  const openList = () => {
    setOpen(true);
    setSaveError(null);
    setActiveIndex(preferredIndex(text, suggestions, loading));
  };

  const onKeyDown = (ev: ReactKeyboardEvent<HTMLInputElement>) => {
    const count = options.length;
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      if (!open) {
        openList();
        return;
      }
      if (count > 0) setActiveIndex((i) => (i + 1) % count);
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      if (!open) {
        openList();
        return;
      }
      if (count > 0) setActiveIndex((i) => (i - 1 + count) % count);
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      if (open) {
        const opt = options[Math.min(activeIndex, Math.max(0, count - 1))];
        if (opt) selectOption(opt);
        else void commit(text);
      } else {
        void commit(text);
      }
    } else if (ev.key === "Escape") {
      if (open) {
        // Close only the dropdown, not the settings modal.
        ev.preventDefault();
        ev.stopPropagation();
        setOpen(false);
        setText(storedValue);
        setSaveError(null);
      }
    } else if (ev.key === "Tab") {
      setOpen(false);
    }
  };

  const onBlur = (ev: ReactFocusEvent<HTMLDivElement>) => {
    const next = ev.relatedTarget as Node | null;
    if (next && rootRef.current?.contains(next)) return;
    void commit(text);
  };

  const renderModelLabel = (value: string) => {
    const slash = value.indexOf("/");
    if (slash < 0) return <span className="settings-combo-model">{value}</span>;
    return (
      <>
        <span className="settings-combo-provider">{value.slice(0, slash + 1)}</span>
        <span className="settings-combo-model">{value.slice(slash + 1)}</span>
      </>
    );
  };

  const renderOptionLabel = (opt: ComboOption) => {
    if (opt.kind === "default") {
      return (
        <span className="settings-combo-default-label">
          {t("CLI default")} <span className="settings-combo-option-dim">{t("(no --model)")}</span>
        </span>
      );
    }
    if (opt.kind === "custom") {
      return (
        <>
          <span className="settings-combo-custom-prefix">{t("Use custom model:")}</span>{" "}
          <span className="settings-combo-model">{opt.value}</span>
        </>
      );
    }
    return renderModelLabel(opt.value);
  };

  return (
    <div className="settings-model">
      <div className="settings-combo" ref={rootRef} onBlur={onBlur}>
        <div className="settings-combo-field">
          <input
            type="text"
            className="settings-combo-input"
            role="combobox"
            aria-expanded={open}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={open ? `${listId}-opt-${activeIndex}` : undefined}
            aria-label={t("Model for {agent}", { agent: agentName })}
            value={text}
            placeholder={t("CLI default")}
            spellCheck={false}
            autoComplete="off"
            onChange={(ev) => {
              const nextText = ev.target.value;
              setText(nextText);
              setOpen(true);
              setSaveError(null);
              setActiveIndex(preferredIndex(nextText, suggestions, loading));
            }}
            onFocus={openList}
            onClick={() => {
              if (!open) openList();
            }}
            onKeyDown={onKeyDown}
          />
          {loading ? (
            <LoaderCircle size={14} className="spin settings-combo-adorn" aria-hidden="true" />
          ) : (
            <ChevronDown size={14} className="settings-combo-adorn" aria-hidden="true" />
          )}
        </div>

        {open ? (
          <div
            className="settings-combo-list"
            role="listbox"
            id={listId}
            ref={listRef}
            aria-label={t("Suggested models for {agent}", { agent: agentName })}
          >
            {options.map((opt, idx) => {
              const key =
                opt.kind === "default"
                  ? "default"
                  : opt.kind === "model"
                    ? `model:${opt.value}`
                    : `custom:${opt.value}`;
              const isCurrent =
                opt.kind === "default"
                  ? storedValue.trim() === ""
                  : storedValue.trim() === opt.value;
              const isActive = idx === activeIndex;
              return (
                <button
                  key={key}
                  id={`${listId}-opt-${idx}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={isActive}
                  data-idx={idx}
                  className={`settings-combo-option${isActive ? " is-active" : ""}${
                    opt.kind === "custom" ? " is-custom" : ""
                  }${opt.kind === "default" ? " is-default" : ""}`}
                  onMouseDown={(ev) => ev.preventDefault()}
                  onMouseMove={() => {
                    if (idx !== activeIndex) setActiveIndex(idx);
                  }}
                  onClick={() => selectOption(opt)}
                  title={opt.kind === "default" ? t("Use the CLI's default model") : opt.value}
                >
                  <span className="settings-combo-option-label">{renderOptionLabel(opt)}</span>
                  {isCurrent ? (
                    <Check size={13} className="settings-combo-check" aria-hidden="true" />
                  ) : null}
                </button>
              );
            })}
            {loading ? (
              <div className="settings-combo-state" role="status">
                <LoaderCircle size={12} className="spin" /> {t("Loading models…")}
              </div>
            ) : null}
            {!loading && loadError ? (
              <div className="settings-combo-state settings-combo-state--error">
                {t("Suggestions unavailable — type any model id.")}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="settings-model-foot">
        <p className="settings-help">
          {t("Passed as --model to the CLI. Leave empty to use the agent’s own default.")}
        </p>
        <span className="settings-model-feedback" aria-live="polite">
          {saving ? (
            <span className="settings-model-status">
              <LoaderCircle size={12} className="spin" /> {t("Saving…")}
            </span>
          ) : justSaved ? (
            <span className="settings-saved">
              <Check size={13} /> {t("Saved")}
            </span>
          ) : null}
        </span>
      </div>

      {loadError ? (
        <p className="settings-inline-note settings-inline-note--warn">
          {t("Couldn’t load model suggestions ({error}). You can still type a model id and press Enter.", {
            error: loadError,
          })}{" "}
          <button
            type="button"
            className="settings-link"
            onClick={() => setReloadTick((tick) => tick + 1)}
          >
            {t("Retry")}
          </button>
        </p>
      ) : null}

      {saveError ? (
        <div className="settings-inline-error" role="alert">
          <AlertCircle size={13} />
          <span>
            {t("Couldn’t save model: {error}. Previous value restored — try again.", {
              error: saveError,
            })}
          </span>
        </div>
      ) : null}
    </div>
  );
}
