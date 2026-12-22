import { useMemo } from "react";
import {
  AlertTriangle,
  Bot,
  GitBranch,
  GitPullRequest,
  LoaderCircle,
  RefreshCw,
  Users,
} from "lucide-react";
import {
  buildAgentTeamState,
  type AgentTeamSnapshot,
} from "../../lib/learnCourse";
import { shortenPath } from "../../lib/format";
import { useI18n } from "../../i18n";
import type { AgentId } from "../../types/wire";
import type { ViewId } from "../../types/ui";

export interface AgentsTeamProps {
  snapshot: AgentTeamSnapshot;
  preferredAgentId?: AgentId | null;
  onRefresh: () => void;
  onOpenView: (view: ViewId) => void;
}

/** Live "Your agent team" lesson: detected CLIs, real runs and worktrees, calm onboarding. */
export function AgentsTeam({
  snapshot,
  preferredAgentId,
  onRefresh,
  onOpenView,
}: AgentsTeamProps) {
  const { t } = useI18n();
  const team = useMemo(
    () =>
      buildAgentTeamState(
        snapshot.agents,
        snapshot.runs,
        snapshot.worktrees,
        preferredAgentId ?? null,
      ),
    [snapshot.agents, snapshot.runs, snapshot.worktrees, preferredAgentId],
  );

  const hasAnyData =
    snapshot.agents.length > 0 || snapshot.runs.length > 0 || snapshot.worktrees.length > 0;
  const initialLoading = snapshot.loading && !snapshot.ready && !hasAnyData;
  const activeAgent = team.preferred?.name ?? team.installed[0]?.name ?? null;
  const showOnboarding = team.runs.length === 0 && team.worktrees.length === 0;

  if (initialLoading) {
    return (
      <div className="learn-demo learn-demo--agents-team learn-demo--empty" role="status">
        <LoaderCircle size={15} className="spin" aria-hidden="true" />
        <div className="learn-demo-empty-copy">
          <strong>{t("Loading your agent team…")}</strong>
          <span>{t("Checking installed coding CLIs, recent runs and worktrees.")}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="learn-demo learn-demo--agents-team">
      <div className="learn-demo-bar">
        <span className="learn-demo-legend">
          <Users size={12} aria-hidden="true" /> {t("Your agent team")}
        </span>
        <span className="learn-demo-controls">
          {snapshot.loading ? (
            <LoaderCircle size={12} className="spin" aria-hidden="true" />
          ) : null}
          <button
            type="button"
            className="learn-chip-btn"
            onClick={onRefresh}
            disabled={snapshot.loading}
            aria-label={t("Refresh agent status")}
          >
            <RefreshCw size={11} aria-hidden="true" /> {t("Refresh")}
          </button>
        </span>
      </div>

      {snapshot.error ? (
        <div className="learn-team-error" role="alert">
          <AlertTriangle size={13} aria-hidden="true" />
          <span className="learn-team-error-text">
            {t("Couldn’t load agent status: {error}", { error: snapshot.error })}
          </span>
          <button type="button" className="link-btn" onClick={onRefresh}>
            {t("Retry")}
          </button>
        </div>
      ) : null}

      <section className="learn-team-section" aria-label={t("Coding agents")}>
        <div className="learn-team-heading">{t("Coding agents")}</div>
        {team.agents.length > 0 ? (
          <div className="learn-team-agents">
            {team.agents.map((agent) => (
              <div
                key={agent.id}
                className={`learn-team-agent${agent.installed ? " is-installed" : " is-missing"}${
                  agent.preferred ? " is-preferred" : ""
                }`}
              >
                <span
                  className={`learn-team-dot${agent.installed ? " is-on" : " is-off"}`}
                  aria-hidden="true"
                />
                <span className="learn-team-agent-main">
                  <span className="learn-team-agent-name">
                    {agent.name}
                    {agent.preferred ? (
                      <span className="learn-team-badge">{t("Preferred")}</span>
                    ) : null}
                  </span>
                  <span className="learn-team-agent-meta">
                    {agent.installed
                      ? agent.version
                        ? t("Version {version}", { version: agent.version })
                        : t("Installed")
                      : t("Not installed")}
                  </span>
                </span>
              </div>
            ))}
          </div>
        ) : snapshot.ready ? (
          <p className="learn-demo-hint">
            {t(
              "No coding-agent CLI detected yet — install Claude Code, Codex or opencode to unlock explanations and agents.",
            )}
          </p>
        ) : (
          <span className="learn-skeleton learn-skeleton--line" aria-hidden="true" />
        )}
      </section>

      {team.runs.length > 0 ? (
        <section className="learn-team-section" aria-label={t("Recent agent runs")}>
          <div className="learn-team-heading">{t("Recent agent runs")}</div>
          <div className="learn-team-runs">
            {team.runs.map((run) => (
              <div key={run.id} className="learn-team-run">
                <div className="learn-team-run-main">
                  <span className="learn-team-run-title" title={run.title}>
                    {run.title}
                  </span>
                  <span className="learn-team-run-meta">
                    <span>{run.agentName}</span>
                    {run.branch ? <code>{run.branch}</code> : null}
                    {run.worktreePath ? (
                      <code title={run.worktreePath}>{shortenPath(run.worktreePath, 30)}</code>
                    ) : null}
                  </span>
                </div>
                <span className={`learn-team-status is-${run.tone}`}>
                  {t(run.statusKey)}
                </span>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {team.worktrees.length > 0 ? (
        <section className="learn-team-section" aria-label={t("Active worktrees")}>
          <div className="learn-team-heading">{t("Active worktrees")}</div>
          <div className="learn-team-runs">
            {team.worktrees.slice(0, 4).map((worktree) => (
              <div key={worktree.path} className="learn-team-run">
                <div className="learn-team-run-main">
                  <span className="learn-team-run-title">
                    <GitBranch size={12} aria-hidden="true" /> <code>{worktree.branch}</code>
                  </span>
                  <span className="learn-team-run-meta" title={worktree.path}>
                    {shortenPath(worktree.path, 42)}
                  </span>
                </div>
                <span
                  className={`learn-team-status${
                    worktree.dirtyFiles > 0 ? " is-active" : " is-muted"
                  }`}
                >
                  {worktree.dirtyFiles > 0
                    ? t("{n} uncommitted changes", { n: worktree.dirtyFiles })
                    : t("Clean")}
                </span>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {showOnboarding ? (
        <section className="learn-team-onboarding" aria-label={t("How work flows")}>
          <div className="learn-team-heading">{t("How work flows")}</div>
          <ol className="learn-team-steps">
            <li>
              <strong>{t("Ask the Manager")}</strong>{" "}
              <span>
                {activeAgent
                  ? t("Describe the task in Agents — {agent} is ready.", { agent: activeAgent })
                  : t("Install a coding-agent CLI, then describe the task in Agents.")}
              </span>
            </li>
            <li>
              <strong>{t("Workers run in worktrees")}</strong>{" "}
              <span>
                {t("Each worker edits its own git worktree, separate from your main checkout.")}
              </span>
            </li>
            <li>
              <strong>{t("Review and create a PR")}</strong>{" "}
              <span>{t("Review the diff, run checks, and Create PR when ready.")}</span>
            </li>
          </ol>
        </section>
      ) : null}

      <div className="learn-team-actions">
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => onOpenView("agents")}
        >
          <Bot size={13} aria-hidden="true" /> {t("Open Agents")}
        </button>
        <button
          type="button"
          className="btn btn-quiet btn-sm"
          onClick={() => onOpenView("review")}
        >
          <GitPullRequest size={13} aria-hidden="true" /> {t("Open Review")}
        </button>
      </div>
    </div>
  );
}
