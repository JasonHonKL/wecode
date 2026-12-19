import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  History,
  LoaderCircle,
  MessageSquarePlus,
  MessageSquareText,
  Play,
  Send,
  Square,
} from "lucide-react";
import { useI18n } from "../../i18n";
import { getModelForAgent, getUiLanguage } from "../../lib/appSettings";
import { runStatusKey, startRun } from "../../lib/agentsStore";
import {
  cancelManagerPending,
  dismissManagerNotice,
  newManagerSession,
  retryManagerMessage,
  selectManagerSession,
  sendManagerMessage,
  updateManagerTurn,
  useManagerChat,
  type ManagerStoredTurn,
} from "../../lib/managerChat";
import { agentDisplayName, errMsg } from "../../lib/format";
import type { AgentId, AgentInfo, AgentRun, ManagerTask } from "../../types/wire";
import { AgentSelect } from "../AgentSelect";
import { Markdown } from "../Markdown";

interface ManagerPanelProps {
  projectRoot: string;
  agents: AgentInfo[];
  agentsLoading: boolean;
  agentsError: string | null;
  selectedAgent: AgentId | null;
  model: string | null;
  onChooseAgent: (id: AgentId) => void;
  runs: AgentRun[];
  onFocusRun: (runId: string) => void;
}

const EXAMPLE_PROMPTS = [
  "Add tests for the most important function",
  "What should we improve next?",
  "Fix a small bug in the newest flow",
];

/** Manager chat: plan work with the local agent, then spawn suggested tasks as worker runs. */
export function ManagerPanel({
  projectRoot,
  agents,
  agentsLoading,
  agentsError,
  selectedAgent,
  model,
  onChooseAgent,
  runs,
  onFocusRun,
}: ManagerPanelProps) {
  const { t } = useI18n();
  const chat = useManagerChat(projectRoot);
  const turns = chat.turns;
  const pending = chat.pending;
  const notice = chat.notice;

  const [draft, setDraft] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [spawning, setSpawning] = useState<Set<string>>(new Set());
  const [spawningAll, setSpawningAll] = useState<Record<string, boolean>>({});
  const [spawnErrors, setSpawnErrors] = useState<Record<string, string>>({});

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const elapsed = pending ? Math.max(0, Math.floor((now - pending.startedAt) / 1000)) : 0;

  useEffect(() => {
    if (!pending) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(id);
  }, [pending?.requestId]);

  // Keep the newest message / pending row in view on mount and on every update.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns, pending, notice]);

  // Auto-grow composer (1–4 lines).
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 108)}px`;
  }, [draft]);

  const agentLabel = (id: string | null | undefined): string => {
    if (!id) return t("Agent");
    return agents.find((a) => a.id === id)?.name || agentDisplayName(id);
  };

  const submitMessage = (raw: string) => {
    const message = raw.trim();
    if (!message || pending || !selectedAgent) return;
    const started = sendManagerMessage({
      projectRoot,
      message,
      agent: selectedAgent,
      model: getModelForAgent(selectedAgent),
      language: getUiLanguage(),
    });
    if (!started) return;
    setDraft("");
    setSpawnErrors({});
  };

  const retryNotice = () => {
    if (!notice || pending || !selectedAgent) return;
    retryManagerMessage({
      projectRoot,
      agent: selectedAgent,
      model: getModelForAgent(selectedAgent),
      language: getUiLanguage(),
    });
  };

  const spawnOne = async (turn: ManagerStoredTurn, idx: number) => {
    const task: ManagerTask | undefined = turn.tasks?.[idx];
    if (!task || turn.spawned?.[idx]) return;
    const key = `${turn.id}:${idx}`;
    const taskAgent = (task.agent as AgentId | null | undefined) || selectedAgent;
    if (!taskAgent) {
      setSpawnErrors((prev) => ({ ...prev, [key]: t("Install a coding agent first.") }));
      return;
    }
    setSpawning((prev) => new Set(prev).add(key));
    setSpawnErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    try {
      const run = await startRun({
        title: task.title,
        prompt: task.prompt,
        slug: task.slug ?? undefined,
        agent: taskAgent,
        model: getModelForAgent(taskAgent),
      });
      updateManagerTurn(projectRoot, turn.id, (item) => ({
        ...item,
        spawned: (item.tasks ?? []).map((_, i) =>
          i === idx ? run.id : item.spawned?.[i] ?? null,
        ),
      }));
    } catch (e) {
      setSpawnErrors((prev) => ({ ...prev, [key]: errMsg(e) }));
    } finally {
      setSpawning((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const spawnAll = async (turn: ManagerStoredTurn) => {
    const tasks = turn.tasks ?? [];
    const todo = tasks.map((_, i) => i).filter((i) => !turn.spawned?.[i]);
    if (todo.length === 0) return;
    setSpawningAll((prev) => ({ ...prev, [turn.id]: true }));
    for (const idx of todo) {
      await spawnOne(turn, idx);
    }
    setSpawningAll((prev) => ({ ...prev, [turn.id]: false }));
  };

  const runStatusFor = (spawnedId: string | null | undefined): AgentRun | null => {
    if (!spawnedId) return null;
    return runs.find((r) => r.id === spawnedId) ?? null;
  };

  const canSend = Boolean(selectedAgent) && !pending && draft.trim().length > 0;

  return (
    <section className="agents-panel agents-manager" aria-label={t("Manager")}>
      <header className="agents-panel-head">
        <div className="agents-panel-title">
          <Bot size={15} className="agents-panel-icon" aria-hidden="true" />
          <span className="section-label">{t("Manager")}</span>
        </div>
        <div className="agents-manager-agent">
          <AgentSelect
            agents={agents}
            agentsLoading={agentsLoading}
            selectedAgent={selectedAgent}
            onChooseAgent={onChooseAgent}
            disabled={Boolean(pending)}
          />
          {selectedAgent ? (
            <span
              className="agents-manager-model"
              title={
                model
                  ? t("Model for {agent}: {model}", { agent: agentLabel(selectedAgent), model })
                  : t("Using the agent’s default model")
              }
            >
              {model ?? t("Default model")}
            </span>
          ) : null}
        </div>
      </header>

      <div className="agents-session-bar">
        <label className="agents-session-picker">
          <History size={13} aria-hidden="true" />
          <select
            className="agents-session-select"
            aria-label={t("Session")}
            value={chat.activeSessionId}
            disabled={chat.busy}
            onChange={(e) => {
              if (selectManagerSession(projectRoot, e.target.value)) {
                setSpawnErrors({});
                setSpawning(new Set());
                setSpawningAll({});
                setDraft("");
              }
            }}
            title={t("Switch session")}
          >
            {chat.sessions.map((session) => (
              <option key={session.id} value={session.id}>
                {session.title || t("New session")}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="btn btn-ghost btn-sm agents-new-session"
          disabled={chat.busy}
          onClick={() => {
            if (newManagerSession(projectRoot) !== null) {
              setSpawnErrors({});
              setSpawning(new Set());
              setSpawningAll({});
              setDraft("");
            }
          }}
          title={
            chat.busy
              ? t("Manager is still answering — wait or cancel first.")
              : t("Start a fresh conversation. Earlier sessions stay saved and are never sent to the Manager.")
          }
        >
          <MessageSquarePlus size={13} aria-hidden="true" /> {t("New session")}
        </button>
      </div>

      <div className="agents-chat-scroll" ref={scrollRef}>
        {turns.length === 0 && !pending ? (
          <div className="agents-chat-empty">
            <span className="agents-chat-empty-icon" aria-hidden="true">
              <MessageSquareText size={18} />
            </span>
            <p className="agents-chat-empty-title">{t("Plan your next change with the Manager")}</p>
            <p className="agents-chat-empty-text">
              {t(
                "Tell the Manager what you want to build or fix. It will propose tasks you can spawn as worker agents.",
              )}
            </p>
            <p className="agents-chat-empty-note">
              {t("Each session is isolated — the Manager only sees messages in this session.")}
            </p>
            <div className="agents-example-chips" role="group" aria-label={t("Example prompts")}>
              {EXAMPLE_PROMPTS.map((example) => (
                <button
                  key={example}
                  type="button"
                  className="agents-example-chip"
                  onClick={() => {
                    setDraft(example);
                    textareaRef.current?.focus();
                  }}
                >
                  {t(example)}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="agents-messages">
            {turns.map((turn) => {
              if (turn.role === "user") {
                const optimistic = pending?.userTurnId === turn.id;
                const turnNotice = notice?.userTurnId === turn.id ? notice : null;
                return (
                  <div
                    key={turn.id}
                    className={`agents-msg agents-msg--user${optimistic ? " is-pending" : ""}`}
                  >
                    <div className="agents-msg-role">{t("You")}</div>
                    <div className="agents-msg-text">{turn.content}</div>
                    {optimistic ? (
                      <span className="agents-turn-note agents-turn-note--sending" role="status">
                        <LoaderCircle size={11} className="spin" aria-hidden="true" />
                        {t("Sending…")}
                      </span>
                    ) : null}
                    {turnNotice ? (
                      <div
                        className={`agents-turn-note agents-turn-note--${turnNotice.kind}`}
                        role={turnNotice.kind === "error" ? "alert" : "status"}
                      >
                        {turnNotice.kind === "error" ? (
                          <AlertTriangle size={12} aria-hidden="true" />
                        ) : null}
                        <span className="agents-turn-note-text">
                          {turnNotice.kind === "error"
                            ? t("Manager couldn’t answer: {error}", {
                                error: turnNotice.detail ?? t("unknown error"),
                              })
                            : t("Cancelled — your message is still here.")}
                        </span>
                        <button
                          type="button"
                          className="link-btn"
                          onClick={retryNotice}
                          disabled={Boolean(pending) || !selectedAgent}
                          title={t("Send this message again")}
                        >
                          {t("Retry")}
                        </button>
                        <button
                          type="button"
                          className="link-btn agents-turn-note-dismiss"
                          onClick={() => dismissManagerNotice(projectRoot)}
                        >
                          {t("Dismiss")}
                        </button>
                      </div>
                    ) : null}
                  </div>
                );
              }
              const tasks = turn.tasks ?? [];
              const unspawnedCount = tasks.filter((_, i) => !turn.spawned?.[i]).length;
              const busyAll = Boolean(spawningAll[turn.id]);
              return (
                <div key={turn.id} className="agents-msg agents-msg--manager">
                  <div className="agents-msg-role">{t("Manager")}</div>
                  {turn.content ? <Markdown text={turn.content} className="agents-msg-md" /> : null}

                  {tasks.length > 0 ? (
                    <div className="agents-tasks" role="group" aria-label={t("Suggested tasks")}>
                      <div className="agents-tasks-head">
                        <span className="agents-tasks-label">
                          {t("Suggested tasks")}{" "}
                          <span className="agents-tasks-count">{tasks.length}</span>
                        </span>
                        {unspawnedCount >= 2 ? (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm agents-spawn-all"
                            onClick={() => void spawnAll(turn)}
                            disabled={busyAll}
                          >
                            {busyAll ? (
                              <LoaderCircle size={13} className="spin" aria-hidden="true" />
                            ) : (
                              <Play size={13} aria-hidden="true" />
                            )}
                            {t("Spawn all ({n})", { n: unspawnedCount })}
                          </button>
                        ) : null}
                      </div>

                      <ul className="agents-task-list">
                        {tasks.map((task, idx) => {
                          const key = `${turn.id}:${idx}`;
                          const spawnedId = turn.spawned?.[idx] ?? null;
                          const run = runStatusFor(spawnedId);
                          const isSpawning = spawning.has(key) || busyAll;
                          const taskAgent = (task.agent as AgentId | null | undefined) || selectedAgent;
                          const taskError = spawnErrors[key];
                          return (
                            <li key={idx} className={`agents-task${spawnedId ? " is-spawned" : ""}`}>
                              <div className="agents-task-main">
                                <div className="agents-task-title-line">
                                  <span className="agents-task-title">{task.title}</span>
                                  {taskAgent ? (
                                    <span className="agents-task-agent">{agentLabel(taskAgent)}</span>
                                  ) : null}
                                </div>
                                <details className="agents-task-details">
                                  <summary>{t("View instructions")}</summary>
                                  <pre className="agents-task-prompt">{task.prompt}</pre>
                                </details>
                                {taskError ? (
                                  <div className="agents-task-error" role="alert">
                                    <AlertTriangle size={12} aria-hidden="true" />
                                    <span>{taskError}</span>
                                  </div>
                                ) : null}
                              </div>
                              <div className="agents-task-action">
                                {spawnedId ? (
                                  <button
                                    type="button"
                                    className="agents-spawned-chip"
                                    onClick={() => onFocusRun(spawnedId)}
                                    title={t("Show this run")}
                                  >
                                    <Check size={12} aria-hidden="true" />
                                    {run
                                      ? t("Spawned · {status}", {
                                          status: t(runStatusKey(run.status)),
                                        })
                                      : t("Spawned")}
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="btn btn-ghost btn-sm"
                                    onClick={() => void spawnOne(turn, idx)}
                                    disabled={isSpawning || !taskAgent}
                                    title={
                                      taskAgent
                                        ? t("Start this task as a worker agent in its own worktree")
                                        : t("Install a coding agent first")
                                    }
                                  >
                                    {isSpawning ? (
                                      <LoaderCircle size={12} className="spin" aria-hidden="true" />
                                    ) : (
                                      <Play size={12} aria-hidden="true" />
                                    )}
                                    {isSpawning ? t("Spawning…") : t("Spawn agent")}
                                  </button>
                                )}
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}

        {pending ? (
          <div className="agents-pending" role="status" aria-live="polite">
            <LoaderCircle size={13} className="spin" aria-hidden="true" />
            <span>{t("Manager is planning…")}</span>
            <span className="agents-pending-elapsed">· {elapsed}s</span>
            <button
              type="button"
              className="btn btn-quiet btn-sm agents-pending-cancel"
              onClick={() => cancelManagerPending(projectRoot)}
            >
              <Square size={10} aria-hidden="true" /> {t("Cancel")}
            </button>
          </div>
        ) : null}
      </div>

      <div className="agents-composer">
        {agentsError ? (
          <div className="agents-agent-missing" role="note">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>{t("Agent detection failed: {error}", { error: agentsError })}</span>
          </div>
        ) : null}
        {!selectedAgent && !agentsLoading ? (
          <div className="agents-agent-missing" role="note">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>
              {t(
                "No coding agent installed — install Claude Code, Codex, or opencode to chat with the Manager.",
              )}
            </span>
          </div>
        ) : null}

        <div className="agents-composer-box">
          <textarea
            ref={textareaRef}
            className="agents-composer-input"
            rows={1}
            value={draft}
            placeholder={
              pending
                ? t("Manager is planning…")
                : t("Tell the Manager what to build or fix…")
            }
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                if (e.nativeEvent.isComposing) return;
                e.preventDefault();
                if (canSend) submitMessage(draft);
              }
            }}
            disabled={Boolean(pending) || !selectedAgent}
            aria-label={t("Message the Manager")}
            spellCheck={false}
          />
          <button
            type="button"
            className="btn btn-primary btn-sm agents-send"
            onClick={() => submitMessage(draft)}
            disabled={!canSend}
            title={!selectedAgent ? t("Install a coding agent first") : t("Send message")}
          >
            {pending ? (
              <LoaderCircle size={13} className="spin" aria-hidden="true" />
            ) : (
              <Send size={13} aria-hidden="true" />
            )}
            {t("Send")}
          </button>
        </div>
        <div className="agents-composer-hint">
          {t("Enter to send · Shift+Enter for a new line")}
        </div>
      </div>
    </section>
  );
}
