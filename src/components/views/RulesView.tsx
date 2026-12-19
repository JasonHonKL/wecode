import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Info,
  LoaderCircle,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import { errMsg } from "../../lib/format";
import { useI18n } from "../../i18n";
import { getReviewRules, setReviewRules } from "../../lib/ipc";
import {
  builtinRuleHint,
  newRuleId,
  normalizeRulesPayload,
  PATTERN_KIND_OPTIONS,
  resultKindLabel,
  ruleDetail,
  splitPathList,
  titleFromPrompt,
} from "../../lib/rules";
import type { ReviewRule, ReviewRules, RuleKind } from "../../types/wire";

type SaveState = "idle" | "saving" | "saved" | "error";

const INSTRUCTION_EXAMPLES = [
  "Every new exported function has a test",
  "Avoid `any`; keep types strict and explain risky changes",
  "Keep API responses backwards compatible",
  "Don’t change generated fixtures",
];

interface RuleFormState {
  mode: "add" | "edit";
  id: string | null;
  kind: RuleKind;
  title: string;
  pattern: string;
  paths: string;
  prompt: string;
  enabled: boolean;
}

interface SwitchProps {
  checked: boolean;
  onToggle: () => void;
  label: string;
  disabled?: boolean;
}

function ToggleSwitch({ checked, onToggle, label, disabled = false }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={label}
      className={`rules-switch${checked ? " is-on" : ""}`}
      onClick={onToggle}
      disabled={disabled}
    >
      <span className="rules-switch-knob" aria-hidden="true" />
    </button>
  );
}

function RulesSkeleton() {
  const { t } = useI18n();
  return (
    <div className="rules-skeleton" role="status" aria-label={t("Loading rules")}>
      {[0, 1].map((section) => (
        <div key={section} className="rules-section">
          <span className="skel skel-line" style={{ width: 140, height: 12 }} />
          <div className="rules-list rules-list--skel">
            {[0, 1, 2].map((row) => (
              <div key={row} className="rules-skel-row">
                <span className="skel skel-block rules-skel-switch" />
                <div className="rules-skel-lines">
                  <span
                    className="skel skel-line"
                    style={{ width: `${34 + ((row * 13 + section * 7) % 26)}%`, margin: 0 }}
                  />
                  <span className="skel skel-line" style={{ width: "52%", margin: 0 }} />
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/** Rules view: configure deterministic and agent checks that validate a worktree before a PR. */
export function RulesView() {
  const { t } = useI18n();
  const [rules, setRules] = useState<ReviewRule[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadNonce, setLoadNonce] = useState(0);

  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);

  const [form, setForm] = useState<RuleFormState | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [formSaving, setFormSaving] = useState(false);

  const saveSeqRef = useRef(0);
  const saveChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoadError(null);
    getReviewRules()
      .then((res) => {
        if (!alive) return;
        setRules(normalizeRulesPayload(res));
        setLoading(false);
      })
      .catch((e) => {
        if (!alive) return;
        setLoadError(errMsg(e));
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [loadNonce]);

  /** Serializes writes so an older response can never overwrite a newer edit. */
  const enqueueSave = useCallback((list: ReviewRule[]): Promise<ReviewRules> => {
    const run = saveChainRef.current.then(() => setReviewRules({ rules: list }));
    saveChainRef.current = run.catch(() => undefined);
    return run;
  }, []);

  const autoSave = (next: ReviewRule[]) => {
    const seq = ++saveSeqRef.current;
    setRules(next);
    setSaveState("saving");
    setSaveError(null);
    enqueueSave(next)
      .then((saved) => {
        if (!mountedRef.current || seq !== saveSeqRef.current) return;
        setRules(normalizeRulesPayload(saved));
        setSaveState("saved");
      })
      .catch((e) => {
        if (!mountedRef.current || seq !== saveSeqRef.current) return;
        setSaveError(errMsg(e));
        setSaveState("error");
      });
  };

  const retrySave = () => {
    if (!rules) return;
    const seq = ++saveSeqRef.current;
    setSaveState("saving");
    setSaveError(null);
    enqueueSave(rules)
      .then((saved) => {
        if (!mountedRef.current || seq !== saveSeqRef.current) return;
        setRules(normalizeRulesPayload(saved));
        setSaveState("saved");
      })
      .catch((e) => {
        if (!mountedRef.current || seq !== saveSeqRef.current) return;
        setSaveError(errMsg(e));
        setSaveState("error");
      });
  };

  const toggleRule = (rule: ReviewRule) => {
    if (!rules) return;
    autoSave(rules.map((r) => (r.id === rule.id ? { ...r, enabled: !r.enabled } : r)));
  };

  const deleteRule = (rule: ReviewRule) => {
    if (!rules) return;
    if (form && form.mode === "edit" && form.id === rule.id) {
      setForm(null);
      setFormError(null);
    }
    autoSave(rules.filter((r) => r.id !== rule.id));
  };

  const openAddRule = () => {
    setFormError(null);
    setForm({
      mode: "add",
      id: null,
      kind: "no_pattern",
      title: "",
      pattern: "",
      paths: "",
      prompt: "",
      enabled: true,
    });
  };

  const openAddAgentRule = () => {
    setFormError(null);
    setForm({
      mode: "add",
      id: null,
      kind: "agent",
      title: "",
      pattern: "",
      paths: "",
      prompt: "",
      enabled: true,
    });
  };

  const openEditRule = (rule: ReviewRule) => {
    setFormError(null);
    setForm({
      mode: "edit",
      id: rule.id,
      kind: rule.kind,
      title: rule.title ?? "",
      pattern: rule.pattern ?? "",
      paths: (rule.paths ?? []).join(", "),
      prompt: rule.prompt ?? rule.title ?? "",
      enabled: rule.enabled,
    });
  };

  const cancelForm = () => {
    if (formSaving) return;
    setForm(null);
    setFormError(null);
  };

  const patchForm = (patch: Partial<RuleFormState>) => {
    setForm((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  const saveForm = async () => {
    if (!form || !rules || formSaving) return;
    const existing = form.mode === "edit" && form.id ? rules.find((r) => r.id === form.id) : null;
    const id = form.mode === "edit" && form.id ? form.id : newRuleId();
    let nextRule: ReviewRule;
    if (form.kind === "agent") {
      const prompt = form.prompt.trim();
      nextRule = {
        id,
        title: titleFromPrompt(prompt),
        kind: "agent",
        enabled: form.enabled,
        pattern: null,
        paths: null,
        prompt,
        builtin: Boolean(existing?.builtin),
      };
    } else if (form.kind === "no_pattern") {
      nextRule = {
        id,
        title: form.title.trim(),
        kind: "no_pattern",
        enabled: form.enabled,
        pattern: form.pattern.trim(),
        paths: null,
        prompt: null,
        builtin: Boolean(existing?.builtin),
      };
    } else {
      nextRule = {
        id,
        title: form.title.trim(),
        kind: form.kind,
        enabled: form.enabled,
        pattern: null,
        paths: splitPathList(form.paths),
        prompt: null,
        builtin: Boolean(existing?.builtin),
      };
    }
    const next =
      form.mode === "edit" ? rules.map((r) => (r.id === id ? nextRule : r)) : [...rules, nextRule];

    setFormSaving(true);
    setFormError(null);
    const seq = ++saveSeqRef.current;
    setSaveState("saving");
    setSaveError(null);
    try {
      const saved = await enqueueSave(next);
      if (!mountedRef.current) return;
      if (seq === saveSeqRef.current) {
        setRules(normalizeRulesPayload(saved));
        setSaveState("saved");
      }
      setFormSaving(false);
      setForm(null);
      setFormError(null);
    } catch (e) {
      if (!mountedRef.current) return;
      setFormSaving(false);
      setFormError(errMsg(e));
      if (seq === saveSeqRef.current) setSaveState("idle");
    }
  };

  const builtinRules = (rules ?? []).filter((r) => r.builtin && r.kind !== "agent");
  const customRules = (rules ?? []).filter((r) => !r.builtin && r.kind !== "agent");
  const agentRules = (rules ?? []).filter((r) => r.kind === "agent");
  const enabledAutomaticCount = [...builtinRules, ...customRules].filter((r) => r.enabled).length;

  const patternFormActive = Boolean(form && form.kind !== "agent");
  const agentFormActive = Boolean(form && form.kind === "agent");
  const savingFormDisabled = formSaving;

  const renderPatternForm = () => {
    if (!form || form.kind === "agent") return null;
    const isPattern = form.kind === "no_pattern";
    return (
      <div
        className="rules-form"
        role="group"
        aria-label={form.mode === "edit" ? t("Edit rule") : t("Add rule")}
      >
        <div className="rules-form-head">
          <div className="section-label">
            {form.mode === "edit" ? t("Edit rule") : t("New rule")}
          </div>
          <div className="seg rules-form-seg" role="group" aria-label={t("Rule type")}>
            {PATTERN_KIND_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`seg-btn${form.kind === opt.value ? " is-active" : ""}`}
                aria-pressed={form.kind === opt.value}
                onClick={() => patchForm({ kind: opt.value })}
                disabled={savingFormDisabled}
              >
                {t(opt.label)}
              </button>
            ))}
          </div>
        </div>

        <label className="rules-field" htmlFor="rules-form-title">
          <span className="rules-field-label">{t("Title")}</span>
          <input
            id="rules-form-title"
            className="rules-input"
            value={form.title}
            onChange={(e) => patchForm({ title: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void saveForm();
              }
            }}
            placeholder={
              isPattern
                ? t("No console.log in added lines")
                : form.kind === "forbid_path"
                  ? t("Don’t change generated fixtures")
                  : t("Include a test file")
            }
            autoComplete="off"
            spellCheck={false}
            disabled={savingFormDisabled}
            autoFocus
          />
        </label>

        {isPattern ? (
          <label className="rules-field" htmlFor="rules-form-pattern">
            <span className="rules-field-label">{t("Pattern (regex)")}</span>
            <input
              id="rules-form-pattern"
              className="rules-input rules-input--mono"
              value={form.pattern}
              onChange={(e) => patchForm({ pattern: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void saveForm();
                }
              }}
              placeholder={"console\\.log\\("}
              autoComplete="off"
              spellCheck={false}
              disabled={savingFormDisabled}
            />
            <span className="rules-field-help">{t("Matched against added lines of the diff.")}</span>
          </label>
        ) : (
          <label className="rules-field" htmlFor="rules-form-paths">
            <span className="rules-field-label">{t("Paths (comma-separated globs)")}</span>
            <input
              id="rules-form-paths"
              className="rules-input rules-input--mono"
              value={form.paths}
              onChange={(e) => patchForm({ paths: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void saveForm();
                }
              }}
              placeholder="src/**, tests/**"
              autoComplete="off"
              spellCheck={false}
              disabled={savingFormDisabled}
            />
            <span className="rules-field-help">
              {form.kind === "forbid_path"
                ? t("Fail when changed files match any of these globs.")
                : t("Fail when none of the changed files match these globs.")}
            </span>
          </label>
        )}

        <div className="rules-form-row">
          <div className="rules-form-enabled">
            <ToggleSwitch
              checked={form.enabled}
              onToggle={() => patchForm({ enabled: !form.enabled })}
              label={t("Rule enabled")}
              disabled={savingFormDisabled}
            />
            <span className="rules-field-label">{t("Enabled")}</span>
          </div>
          <div className="rules-form-actions">
            <button
              type="button"
              className="btn btn-quiet btn-sm"
              onClick={cancelForm}
              disabled={savingFormDisabled}
            >
              {t("Cancel")}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void saveForm()}
              disabled={savingFormDisabled}
            >
              {formSaving ? (
                <LoaderCircle size={13} className="spin" aria-hidden="true" />
              ) : (
                <Check size={13} aria-hidden="true" />
              )}
              {formSaving ? t("Saving…") : t("Save")}
            </button>
          </div>
        </div>

        {formError ? (
          <div className="rules-form-error" role="alert">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>{formError}</span>
          </div>
        ) : null}
      </div>
    );
  };

  const renderAgentForm = () => {
    if (!form || form.kind !== "agent") return null;
    const appendExample = (example: string) => {
      setForm((prev) => {
        if (!prev) return prev;
        const current = prev.prompt.trimEnd();
        const nextPrompt = current ? `${current}\n${example}` : example;
        return { ...prev, prompt: nextPrompt };
      });
    };
    return (
      <div
        className="rules-form rules-form--instruction"
        role="group"
        aria-label={form.mode === "edit" ? t("Edit instruction") : t("Add instruction")}
      >
        <div className="rules-form-head">
          <div className="section-label">
            {form.mode === "edit" ? t("Edit instruction") : t("New instruction")}
          </div>
        </div>

        <label className="rules-field" htmlFor="rules-form-prompt">
          <span className="rules-field-label">{t("Instruction")}</span>
          <textarea
            id="rules-form-prompt"
            className="rules-textarea"
            rows={4}
            value={form.prompt}
            onChange={(e) => patchForm({ prompt: e.target.value })}
            placeholder={t("e.g. Every new exported function has a test, and no breaking API changes without a note")}
            spellCheck={false}
            disabled={savingFormDisabled}
            autoFocus
          />
          <span className="rules-field-help">
            {t("Write it in plain language. The first ~80 characters become the title; your agent reads the full text during validation.")}
          </span>
        </label>

        <div className="rules-examples" role="group" aria-label={t("Example instructions")}>
          <span className="rules-examples-label">{t("Try an example")}</span>
          <div className="rules-example-chips">
            {INSTRUCTION_EXAMPLES.map((example) => (
              <button
                key={example}
                type="button"
                className="rules-example-chip"
                onClick={() => appendExample(example)}
                disabled={savingFormDisabled}
              >
                {t(example)}
              </button>
            ))}
          </div>
        </div>

        <div className="rules-form-row">
          <div className="rules-form-actions">
            <button
              type="button"
              className="btn btn-quiet btn-sm"
              onClick={cancelForm}
              disabled={savingFormDisabled}
            >
              {t("Cancel")}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void saveForm()}
              disabled={savingFormDisabled}
            >
              {formSaving ? (
                <LoaderCircle size={13} className="spin" aria-hidden="true" />
              ) : (
                <Check size={13} aria-hidden="true" />
              )}
              {formSaving ? t("Saving…") : t("Save")}
            </button>
          </div>
        </div>

        {formError ? (
          <div className="rules-form-error" role="alert">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>{formError}</span>
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <div className="rules-view">
      <div className="rules-inner">
        <header className="rules-header">
          <div className="rules-head-copy">
            <div className="eyebrow">{t("Rules")}</div>
            <h1 className="rules-title">{t("Instructions your agents follow")}</h1>
            <p className="rules-sub">
              {t("Tell your agents what good changes look like in plain language. Your agent checks each enabled instruction during Validate in Create PR. Fast local scans are optional.")}
            </p>
          </div>
          <div className="rules-save" role="status" aria-live="polite">
            {saveState === "saving" ? (
              <>
                <LoaderCircle size={12} className="spin" aria-hidden="true" /> {t("Saving…")}
              </>
            ) : saveState === "saved" ? (
              <>
                <Check size={12} aria-hidden="true" /> {t("Saved")}
              </>
            ) : saveState === "error" ? (
              <span className="rules-save-error">{t("Not saved")}</span>
            ) : null}
          </div>
        </header>

        {saveError ? (
          <div className="banner banner--error rules-banner" role="alert">
            <AlertTriangle size={15} aria-hidden="true" />
            <span className="banner-grow">
              {t("Couldn’t save rules: {error}. Your edits are still here — fix them and try again.", {
                error: saveError,
              })}
            </span>
            <button type="button" className="link-btn" onClick={retrySave}>
              {t("Retry")}
            </button>
          </div>
        ) : null}

        {loadError && !rules ? (
          <div className="banner banner--error rules-banner rules-load-banner" role="alert">
            <AlertTriangle size={15} aria-hidden="true" />
            <span className="banner-grow">
              {t("Couldn’t load rules: {error}", { error: loadError })}
            </span>
            <button
              type="button"
              className="link-btn"
              onClick={() => setLoadNonce((n) => n + 1)}
            >
              {t("Retry")}
            </button>
          </div>
        ) : loading && !rules ? (
          <RulesSkeleton />
        ) : rules ? (
          <div className="rules-sections">
            {/* Primary: natural-language agent instructions */}
            <section
              className="rules-section rules-instructions"
              aria-labelledby="rules-instructions-heading"
            >
              <div className="rules-section-head">
                <div className="rules-section-copy">
                  <div className="section-label" id="rules-instructions-heading">
                    {t("Agent instructions")}
                  </div>
                  <p className="rules-section-sub">
                    {t("Plain-language guidance your local coding agent checks during validation. Toggle one off to skip it.")}
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-primary btn-sm rules-add-btn"
                  onClick={openAddAgentRule}
                  disabled={formSaving}
                >
                  <Plus size={13} aria-hidden="true" /> {t("Add instruction")}
                </button>
              </div>

              {agentFormActive ? renderAgentForm() : null}

              {agentRules.length === 0 ? (
                <div className="rules-empty rules-empty--instructions">
                  {t("No instructions yet. Add one in plain language and your agent will check it during validation.")}
                </div>
              ) : (
                <div className="rules-list rules-instructions-list">
                  {agentRules.map((rule) => {
                    const text = rule.prompt || rule.title || t("Untitled instruction");
                    const label = titleFromPrompt(text, 60) || t("instruction");
                    return (
                      <div
                        key={rule.id}
                        className={`rules-row rules-instruction-row${rule.enabled ? "" : " is-off"}`}
                      >
                        <ToggleSwitch
                          checked={rule.enabled}
                          onToggle={() => toggleRule(rule)}
                          label={t(rule.enabled ? "Disable {name}" : "Enable {name}", {
                            name: label,
                          })}
                        />
                        <div className="rules-row-main">
                          <div className="rules-row-title-line">
                            <span className="rules-row-title rules-row-title--prompt rules-instruction-text">
                              {text}
                            </span>
                          </div>
                          <div className="rules-row-detail">
                            <span className="rules-kind-tag">{t("Checked by your agent")}</span>
                          </div>
                        </div>
                        {rule.builtin ? null : (
                          <div className="rules-row-actions">
                            <button
                              type="button"
                              className="rules-icon-btn"
                              onClick={() => openEditRule(rule)}
                              title={t("Edit {name}", { name: label })}
                              aria-label={t("Edit {name}", { name: label })}
                              disabled={formSaving}
                            >
                              <Pencil size={13} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="rules-icon-btn is-danger"
                              onClick={() => deleteRule(rule)}
                              title={t("Delete {name}", { name: label })}
                              aria-label={t("Delete {name}", { name: label })}
                              disabled={formSaving}
                            >
                              <Trash2 size={13} aria-hidden="true" />
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Secondary: optional deterministic checks (collapsed by default) */}
            <details className="rules-details">
              <summary className="rules-details-summary">
                <span className="rules-details-title">
                  {t("Automatic checks (optional) · {enabled} enabled", {
                    enabled: enabledAutomaticCount,
                  })}
                </span>
                <ChevronDown size={15} className="rules-details-chevron" aria-hidden="true" />
              </summary>
              <p className="rules-details-sub">
                {t("Fast local scans of added lines and changed paths — they don’t call an agent.")}
              </p>

              <div className="rules-details-body">
                <section
                  className="rules-section rules-subsection"
                  aria-labelledby="rules-builtin-heading"
                >
                  <div className="rules-section-head">
                    <div className="rules-section-copy">
                      <div className="section-label" id="rules-builtin-heading">
                        {t("Built-in checks")}
                      </div>
                      <p className="rules-section-sub">
                        {t("Fast deterministic checks included with WeCode. Disable any you don’t want to run before a PR.")}
                      </p>
                    </div>
                  </div>
                  {builtinRules.length === 0 ? (
                    <div className="rules-empty">{t("No built-in checks available.")}</div>
                  ) : (
                    <div className="rules-list">
                      {builtinRules.map((rule) => {
                        const hint = builtinRuleHint(rule.id);
                        const detail = ruleDetail(rule);
                        return (
                          <div
                            key={rule.id}
                            className={`rules-row${rule.enabled ? "" : " is-off"}`}
                          >
                            <ToggleSwitch
                              checked={rule.enabled}
                              onToggle={() => toggleRule(rule)}
                              label={t(rule.enabled ? "Disable {name}" : "Enable {name}", {
                                name: rule.title,
                              })}
                            />
                            <div className="rules-row-main">
                              <div className="rules-row-title-line">
                                <span className="rules-row-title">{rule.title}</span>
                              </div>
                              {hint ? <p className="rules-row-desc">{hint}</p> : null}
                              <div className="rules-row-detail">
                                <span className="rules-kind-tag">
                                  {resultKindLabel(rule.kind)}
                                </span>
                                {detail ? (
                                  <>
                                    <span className="dot-sep" aria-hidden="true">
                                      ·
                                    </span>
                                    <code className="rules-pattern" title={detail}>
                                      {detail}
                                    </code>
                                  </>
                                ) : null}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                <section
                  className="rules-section rules-subsection"
                  aria-labelledby="rules-custom-heading"
                >
                  <div className="rules-section-head">
                    <div className="rules-section-copy">
                      <div className="section-label" id="rules-custom-heading">
                        {t("Pattern & path rules")}
                      </div>
                      <p className="rules-section-sub">
                        {t("Your own deterministic checks on added lines or changed files.")}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm rules-add-btn"
                      onClick={openAddRule}
                      disabled={formSaving}
                    >
                      <Plus size={13} aria-hidden="true" /> {t("Add rule")}
                    </button>
                  </div>

                  {patternFormActive ? renderPatternForm() : null}

                  {customRules.length === 0 ? (
                    <div className="rules-empty">
                      {t("No pattern or path rules yet. Add one to check added lines or changed files before a PR.")}
                    </div>
                  ) : (
                    <div className="rules-list">
                      {customRules.map((rule) => {
                        const detail = ruleDetail(rule);
                        return (
                          <div
                            key={rule.id}
                            className={`rules-row${rule.enabled ? "" : " is-off"}`}
                          >
                            <ToggleSwitch
                              checked={rule.enabled}
                              onToggle={() => toggleRule(rule)}
                              label={t(rule.enabled ? "Disable {name}" : "Enable {name}", {
                                name: rule.title || t("rule"),
                              })}
                            />
                            <div className="rules-row-main">
                              <div className="rules-row-title-line">
                                <span className="rules-row-title">
                                  {rule.title || t("Untitled rule")}
                                </span>
                              </div>
                              <div className="rules-row-detail">
                                <span className="rules-kind-tag">
                                  {resultKindLabel(rule.kind)}
                                </span>
                                <span className="dot-sep" aria-hidden="true">
                                  ·
                                </span>
                                <span className="rules-detail-label">
                                  {rule.kind === "no_pattern" ? t("Pattern:") : t("Paths:")}
                                </span>
                                <code className="rules-pattern" title={detail}>
                                  {detail || "—"}
                                </code>
                              </div>
                            </div>
                            <div className="rules-row-actions">
                              <button
                                type="button"
                                className="rules-icon-btn"
                                onClick={() => openEditRule(rule)}
                                title={t("Edit {name}", { name: rule.title || t("rule") })}
                                aria-label={t("Edit {name}", { name: rule.title || t("rule") })}
                                disabled={formSaving}
                              >
                                <Pencil size={13} aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                className="rules-icon-btn is-danger"
                                onClick={() => deleteRule(rule)}
                                title={t("Delete {name}", { name: rule.title || t("rule") })}
                                aria-label={t("Delete {name}", { name: rule.title || t("rule") })}
                                disabled={formSaving}
                              >
                                <Trash2 size={13} aria-hidden="true" />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              </div>
            </details>

            <div className="rules-footnote">
              <Info size={13} aria-hidden="true" />
              <span>
                {t("The Validate step in Create PR asks your agent to check each instruction and reports pass / needs attention.")}
              </span>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
