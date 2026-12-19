import type { AgentId, AgentInfo } from "../types/wire";
import { useI18n } from "../i18n";

interface AgentSelectProps {
  agents: AgentInfo[];
  agentsLoading?: boolean;
  selectedAgent: AgentId | null;
  onChooseAgent: (id: AgentId) => void;
  disabled?: boolean;
  id?: string;
}

export function agentNameMap(agents: AgentInfo[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of agents) out[a.id] = a.name;
  return out;
}

/** Compact native select listing installed coding agents. */
export function AgentSelect({
  agents,
  agentsLoading = false,
  selectedAgent,
  onChooseAgent,
  disabled = false,
  id,
}: AgentSelectProps) {
  const { t } = useI18n();
  const installed = agents.filter((a) => a.installed);
  const placeholder =
    agentsLoading && installed.length === 0 ? t("Detecting agents…") : t("No agent installed");
  const value = selectedAgent ?? installed[0]?.id ?? "";
  return (
    <select
      id={id}
      className="agent-select"
      aria-label={t("Coding agent")}
      title={t("Coding agent used for Explain and Ask")}
      value={value}
      disabled={disabled || installed.length === 0}
      onChange={(e) => {
        const next = e.target.value as AgentId;
        if (next) onChooseAgent(next);
      }}
    >
      {installed.length === 0 ? (
        <option value="">{placeholder}</option>
      ) : (
        installed.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))
      )}
    </select>
  );
}
