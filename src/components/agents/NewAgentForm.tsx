import { memo, useState } from "react";
import { AlertTriangle, LoaderCircle, Play, X } from "lucide-react";
import { useI18n } from "../../i18n";
import { getModelForAgent, useAppSettings } from "../../lib/appSettings";
import { agentDisplayName, errMsg } from "../../lib/format";
import type { AgentId, AgentInfo, AgentRun, Settings, StartAgentRunRequest } from "../../types/wire";
import { ModelCombobox } from "../settings/ModelCombobox";

interface NewAgentFormProps {
  agents: AgentInfo[];
  selectedAgent: AgentId | null;
  missionId?: string | null;
  onStart: (request: StartAgentRunRequest) => Promise<AgentRun>;
  onCancel: () => void;
  onUpdateSettings: (patch: Partial<Settings>) => Promise<string | null>;
}

/** Manual worker-agent launcher: title, prompt, optional slug and agent. */
export const NewAgentForm = memo(function NewAgentForm({
  agents,
  selectedAgent,
  missionId = null,
  onStart,
  onCancel,
  onUpdateSettings,
}: NewAgentFormProps) {
  const { t } = useI18n();
  const settings = useAppSettings();
  const installed = agents.filter((a) => a.installed);
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [slug, setSlug] = useState("");
  const [sector, setSector] = useState("");
  const [chosenAgent, setChosenAgent] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fallbackAgent =
    selectedAgent && installed.some((a) => a.id === selectedAgent)
      ? selectedAgent
      : installed[0]?.id ?? "";
  const agent = chosenAgent && installed.some((a) => a.id === chosenAgent) ? chosenAgent : fallbackAgent;
  const canStart =
    title.trim().length > 0 && prompt.trim().length > 0 && Boolean(agent) && !saving;
  const agentDisplayLabel = agent
    ? installed.find((a) => a.id === agent)?.name || agentDisplayName(agent)
    : t("Agent");
  const storedModel = agent ? settings.models?.[agent as AgentId] ?? "" : "";

  const submit = async () => {
    if (!canStart) return;
    setSaving(true);
    setError(null);
    try {
      await onStart({
        title: title.trim(),
        prompt: prompt.trim(),
        slug: slug.trim() || null,
        agent,
        model: getModelForAgent(agent as AgentId),
        missionId: missionId ?? undefined,
        role: missionId ? "engineer" : undefined,
        sectorPaths: missionId
          ? sector
              .split(/[\n,]+/)
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined,
      });
      setTitle("");
      setPrompt("");
      setSlug("");
      setSector("");
      setSaving(false);
      onCancel();
    } catch (e) {
      setSaving(false);
      setError(errMsg(e));
    }
  };

  return (
    <form
      className="agents-new-form"
      aria-label={t("New agent")}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="agents-new-form-head">
        <div className="section-label">{t("New agent")}</div>
        <button
          type="button"
          className="rules-icon-btn"
          onClick={onCancel}
          disabled={saving}
          aria-label={t("Cancel")}
          title={t("Cancel")}
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>

      <label className="agents-field" htmlFor="agents-new-title">
        <span className="agents-field-label">{t("Title")}</span>
        <input
          id="agents-new-title"
          className="agents-input"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder={t("Add tests for searchSymbols")}
          autoComplete="off"
          spellCheck={false}
          disabled={saving}
          autoFocus
        />
      </label>

      <label className="agents-field" htmlFor="agents-new-prompt">
        <span className="agents-field-label">{t("Prompt")}</span>
        <textarea
          id="agents-new-prompt"
          className="agents-textarea"
          rows={3}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder={t("Describe the change this agent should make…")}
          spellCheck={false}
          disabled={saving}
        />
      </label>

      <div className="agents-new-form-row">
        <label className="agents-field agents-field--slug" htmlFor="agents-new-slug">
          <span className="agents-field-label">
            {t("Slug")} <span className="agents-field-optional">{t("optional")}</span>
          </span>
          <input
            id="agents-new-slug"
            className="agents-input agents-input--mono"
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            placeholder="tests-search-symbols"
            autoComplete="off"
            spellCheck={false}
            disabled={saving}
          />
        </label>
        <label className="agents-field agents-field--agent" htmlFor="agents-new-agent">
          <span className="agents-field-label">{t("Agent")}</span>
          <select
            id="agents-new-agent"
            className="agents-select"
            value={agent}
            onChange={(e) => setChosenAgent(e.target.value)}
            disabled={saving || installed.length === 0}
          >
            {installed.length === 0 ? (
              <option value="">{t("No agent installed")}</option>
            ) : (
              installed.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))
            )}
          </select>
        </label>
        <div className="agents-field agents-field--model">
          <span className="agents-field-label">{t("Model")}</span>
          <div className="agents-form-model">
            {agent ? (
              <ModelCombobox
                key={agent}
                agent={agent as AgentId}
                agentName={agentDisplayLabel}
                storedValue={storedModel}
                onUpdateSettings={onUpdateSettings}
              />
            ) : (
              <input
                className="agents-input"
                value=""
                placeholder={t("CLI default")}
                disabled
                aria-label={t("Model")}
              />
            )}
          </div>
        </div>
      </div>

      {missionId ? (
        <label className="agents-field" htmlFor="agents-new-sector">
          <span className="agents-field-label">
            {t("Sector paths")} <span className="agents-field-optional">{t("optional, comma separated")}</span>
          </span>
          <input
            id="agents-new-sector"
            className="agents-input agents-input--mono"
            value={sector}
            onChange={(e) => setSector(e.target.value)}
            placeholder="src/lib, src-tauri/crates/core"
            autoComplete="off"
            spellCheck={false}
            disabled={saving}
          />
        </label>
      ) : null}

      {installed.length === 0 ? (
        <div className="agents-form-note" role="note">
          <AlertTriangle size={12} aria-hidden="true" />
          <span>{t("Install a coding agent first.")}</span>
        </div>
      ) : null}

      {error ? (
        <div className="agents-form-error" role="alert">
          <AlertTriangle size={12} aria-hidden="true" />
          <span>{error}</span>
        </div>
      ) : null}

      <div className="agents-new-form-actions">
        <button
          type="button"
          className="btn btn-quiet btn-sm"
          onClick={onCancel}
          disabled={saving}
        >
          {t("Cancel")}
        </button>
        <button type="submit" className="btn btn-primary btn-sm" disabled={!canStart}>
          {saving ? (
            <LoaderCircle size={12} className="spin" aria-hidden="true" />
          ) : (
            <Play size={12} aria-hidden="true" />
          )}
          {saving ? t("Starting…") : t("Start")}
        </button>
      </div>
    </form>
  );
});
