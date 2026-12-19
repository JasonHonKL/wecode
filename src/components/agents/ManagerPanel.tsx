import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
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
  type ManagerLiveView,
  type ManagerNotice,
  type ManagerPending,
  type ManagerStoredTurn,
  type ManagerTaskRecord,
} from "../../lib/managerChat";
import { agentDisplayName, errMsg } from "../../lib/format";
import { prefersReducedMotion } from "../../lib/prReview";
import type { AgentId, AgentInfo, AgentRun, ManagerTask, Settings } from "../../types/wire";
import { AgentSelect } from "../AgentSelect";
import { Markdown } from "../Markdown";
import { ModelCombobox } from "../settings/ModelCombobox";

interface ManagerPanelProps {
  projectRoot: string;
  agents: AgentInfo[];
  agentsLoading: boolean;
  agentsError: string | null;
  selectedAgent: AgentId | null;
  /** Persisted settings.models[selectedAgent] ?? "" (CLI default when empty). */
  storedModel: string;
  onChooseAgent: (id: AgentId) => void;
  onUpdateSettings: (patch: Partial<Settings>) => Promise<string | null>;
  runs: AgentRun[];
  onFocusRun: (runId: string) => void;
}

const EXAMPLE_PROMPTS = [
  "Add tests for the most important function",
  "What should we improve next?",
  "Fix a small bug in the newest flow",
];

function reducedMotion(): boolean {
  if (typeof document !== "undefined" && document.documentElement.dataset.reduceMotion === "true") {
    return true;
  }
  return prefersReducedMotion();
}

/* ------------------------------ Thinking bubble ----------------------------- */

interface ThinkingBubbleProps {
  pending: ManagerPending;
  live: ManagerLiveView | null;
  onCancel: () => void;
}

const ThinkingBubble = memo(function ThinkingBubble({
  pending,
  live,
  onCancel,
}: ThinkingBubbleProps) {
  const { t } = useI18n();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [pending.requestId]);
  const elapsed = Math.max(0, Math.floor((now - pending.startedAt) / 1000));
  const derivedStatus =
    elapsed < 2
      ? t("Reading the project…")
      : elapsed < 6
        ? t("Planning tasks…")
        : elapsed < 12
          ? t("Working out the steps…")
          : t("Still working — this can take a little while…");
  const status = live?.statusText ? t(live.statusText) : derivedStatus;
  return (
    <div className="agents-thinking agents-pending" role="status" aria-live="polite">
      <div className="agents-thinking-main">
        <span className="agents-thinking-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        <span className="agents-thinking-status">{status}</span>
        <span className="agents-pending-elapsed" title={t("Elapsed time")}>
          · {elapsed}s
        </span>
        <button
          type="button"
          className="btn btn-quiet btn-sm agents-pending-cancel"
          onClick={onCancel}
        >
          <Square size={10} aria-hidden="true" /> {t("Cancel")}
        </button>
      </div>
      {live?.tail ? (
        <div className="agents-thinking-activity" title={live.tail}>
          {live.tail}
        </div>
      ) : live && live.chars > 0 ? (
        <div className="agents-thinking-activity agents-thinking-activity--count">
          {t("{n} chars received…", { n: live.chars })}
        </div>
      ) : null}
    </div>
  );
});

/* --------------------------------- Task card -------------------------------- */

interface TaskCardProps {
  turn: ManagerStoredTurn;
  idx: number;
  task: ManagerTaskRecord;
  taskAgent: string | null;
  taskAgentLabel: string;
  taskModel: string | null;
  spawnedId: string | null;
  spawnedStatus: string | null;
  isSpawning: boolean;
  busyAll: boolean;
  error: string | undefined;
  onSpawn: (turn: ManagerStoredTurn, idx: number) => void;
  onFocusRun: (runId: string) => void;
}

const TaskCard = memo(function TaskCard({
  turn,
  idx,
  task,
  taskAgent,
  taskAgentLabel,
  taskModel,
  spawnedId,
  spawnedStatus,
  isSpawning,
  busyAll,
  error,
  onSpawn,
  onFocusRun,
}: TaskCardProps) {
  const { t } = useI18n();
  const disabled = isSpawning || busyAll || !taskAgent;
  return (
    <li className={`agents-task${spawnedId ? " is-spawned" : ""}`}>
      <div className="agents-task-main">
        <div className="agents-task-title-line">
          <span className="agents-task-title">{task.title}</span>
          {taskAgent ? (
            <span className="agents-task-agent">
              {taskAgentLabel}
              {taskModel ? <span className="agents-task-model"> · {taskModel}</span> : null}
            </span>
          ) : null}
        </div>
        <details className="agents-task-details">
          <summary>{t("View instructions")}</summary>
          <pre className="agents-task-prompt">{task.prompt}</pre>
        </details>
        {error ? (
          <div className="agents-task-error" role="alert">
            <AlertTriangle size={12} aria-hidden="true" />
            <span>{error}</span>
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
            {spawnedStatus
              ? t("Spawned · {status}", { status: t(runStatusKey(spawnedStatus)) })
              : t("Spawned")}
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-ghost btn-sm agents-spawn-btn"
            onClick={() => onSpawn(turn, idx)}
            disabled={disabled}
            title={
              taskAgent
                ? taskModel
                  ? t("Start this task as a worker agent in its own worktree with {model}", {
                      model: taskModel,
                    })
                  : t("Start this task as a worker agent in its own worktree")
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
});

/* ------------------------------ Manager thread ----------------------------- */

interface ManagerThreadProps {
  turns: ManagerStoredTurn[];
  pending: ManagerPending | null;
  live: ManagerLiveView | null;
  notice: ManagerNotice | null;
  runs: AgentRun[];
  spawning: Set<string>;
  spawningAll: Record<string, boolean>;
  spawnErrors: Record<string, string>;
  selectedAgent: AgentId | null;
  agentNameFor: (id: string | null | undefined) => string;
  onSpawn: (turn: ManagerStoredTurn, idx: number) => void;
  onSpawnAll: (turn: ManagerStoredTurn) => void;
  onFocusRun: (runId: string) => void;
  onRetryNotice: () => void;
  onDismissNotice: () => void;
  onCancelPending: () => void;
  onPickExample: (example: string) => void;
}

const ManagerThread = memo(function ManagerThread({
  turns,
  pending,
  live,
  notice,
  runs,
  spawning,
  spawningAll,
  spawnErrors,
  selectedAgent,
  agentNameFor,
  onSpawn,
  onSpawnAll,
  onFocusRun,
  onRetryNotice,
  onDismissNotice,
  onCancelPending,
  onPickExample,
}: ManagerThreadProps) {
  const { t, lang } = useI18n();
  const runById = useMemo(() => {
    const map = new Map<string, AgentRun>();
    for (const run of runs) map.set(run.id, run);
    return map;
  }, [runs]);

  if (turns.length === 0 && !pending) {
    return (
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
              onClick={() => onPickExample(example)}
            >
              {t(example)}
            </button>
          ))}
        </div>
      </div>
    );
  }

  return (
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
                    onClick={onRetryNotice}
                    disabled={Boolean(pending) || !selectedAgent}
                    title={t("Send this message again")}
                  >
                    {t("Retry")}
                  </button>
                  <button
                    type="button"
                    className="link-btn agents-turn-note-dismiss"
                    onClick={onDismissNotice}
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
            <div className="agents-msg-role">
              {lang === "zh" ? t("Manager label") : "Manager"}
            </div>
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
                      onClick={() => onSpawnAll(turn)}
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
                    const spawnedRun = spawnedId ? runById.get(spawnedId) ?? null : null;
                    const taskAgent = (task.agent as AgentId | null | undefined) || selectedAgent;
                    return (
                      <TaskCard
                        key={key}
                        turn={turn}
                        idx={idx}
                        task={task}
                        taskAgent={taskAgent}
                        taskAgentLabel={agentNameFor(taskAgent)}
                        taskModel={taskAgent ? getModelForAgent(taskAgent) : null}
                        spawnedId={spawnedId}
                        spawnedStatus={spawnedRun?.status ?? null}
                        isSpawning={spawning.has(key)}
                        busyAll={busyAll}
                        error={spawnErrors[key]}
                        onSpawn={onSpawn}
                        onFocusRun={onFocusRun}
                      />
                    );
                  })}
                </ul>
              </div>
            ) : null}
          </div>
        );
      })}
      {pending ? (
        <ThinkingBubble pending={pending} live={live} onCancel={onCancelPending} />
      ) : null}
    </div>
  );
});

/* ---------------------------------- Panel ---------------------------------- */

/** Manager chat: plan work with the local agent, then spawn suggested tasks as worker runs. */
export const ManagerPanel = memo(function ManagerPanel({
  projectRoot,
  agents,
  agentsLoading,
  agentsError,
  selectedAgent,
  storedModel,
  onChooseAgent,
  onUpdateSettings,
  runs,
  onFocusRun,
}: ManagerPanelProps) {
  const { t, lang } = useI18n();
  const managerLabel = lang === "zh" ? t("Manager label") : "Manager";
  const chat = useManagerChat(projectRoot);
  const turns = chat.turns;
  const pending = chat.pending;
  const live = chat.live;
  const notice = chat.notice;

  const [draft, setDraft] = useState("");
  const [spawning, setSpawning] = useState<Set<string>>(new Set());
  const [spawningAll, setSpawningAll] = useState<Record<string, boolean>>({});
  const [spawnErrors, setSpawnErrors] = useState<Record<string, string>>({});
  const [showJump, setShowJump] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const nearBottomRef = useRef(true);
  const forceScrollRef = useRef(false);
  const prevTurnsLenRef = useRef(turns.length);
  const prevPendingRef = useRef(Boolean(pending));
  const prevNoticeRef = useRef(notice);

  const scheduleScrollToBottom = useCallback((smooth: boolean) => {
    const el = scrollRef.current;
    if (!el) return;
    const behavior: ScrollBehavior = smooth && !reducedMotion() ? "smooth" : "auto";
    el.scrollTo({ top: el.scrollHeight, behavior });
    nearBottomRef.current = true;
    setShowJump(false);
  }, []);

  // Show the newest turn immediately on mount / tab return.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    nearBottomRef.current = true;
    prevTurnsLenRef.current = turns.length;
    prevPendingRef.current = Boolean(pending);
    prevNoticeRef.current = notice;
    setShowJump(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Smoothly follow new messages only when the user is near the bottom; otherwise show a chip.
  useEffect(() => {
    const grew = turns.length > prevTurnsLenRef.current;
    const pendingStarted = Boolean(pending) && !prevPendingRef.current;
    const noticeChanged = notice !== prevNoticeRef.current;
    prevTurnsLenRef.current = turns.length;
    prevPendingRef.current = Boolean(pending);
    prevNoticeRef.current = notice;
    const el = scrollRef.current;
    if (!el) return;
    if (forceScrollRef.current || pendingStarted || (grew && nearBottomRef.current) || (noticeChanged && nearBottomRef.current)) {
      forceScrollRef.current = false;
      scheduleScrollToBottom(turns.length > 0);
    } else if (grew && !nearBottomRef.current) {
      setShowJump(true);
    }
  }, [turns, pending, notice, scheduleScrollToBottom]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
    nearBottomRef.current = near;
    if (near) setShowJump(false);
  }, []);

  // Auto-grow composer (1–4 lines).
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 108)}px`;
  }, [draft]);

  const agentNameFor = useCallback(
    (id: string | null | undefined): string => {
      if (!id) return t("Agent");
      return agents.find((a) => a.id === id)?.name || agentDisplayName(id);
    },
    [agents, t],
  );

  const agentLabel = (id: string | null | undefined): string => agentNameFor(id);

  const submitMessage = useCallback(
    (raw: string) => {
      const message = raw.trim();
      if (!message || pending || !selectedAgent) return;
      forceScrollRef.current = true;
      const started = sendManagerMessage({
        projectRoot,
        message,
        agent: selectedAgent,
        model: getModelForAgent(selectedAgent),
        language: getUiLanguage(),
      });
      if (!started) {
        forceScrollRef.current = false;
        return;
      }
      setDraft("");
      setSpawnErrors({});
      window.requestAnimationFrame(() => {
        scheduleScrollToBottom(false);
        textareaRef.current?.focus();
      });
    },
    [pending, projectRoot, scheduleScrollToBottom, selectedAgent],
  );

  const retryNotice = useCallback(() => {
    if (!notice || pending || !selectedAgent) return;
    forceScrollRef.current = true;
    const ok = retryManagerMessage({
      projectRoot,
      agent: selectedAgent,
      model: getModelForAgent(selectedAgent),
      language: getUiLanguage(),
    });
    if (!ok) forceScrollRef.current = false;
  }, [notice, pending, projectRoot, selectedAgent]);

  const dismissNotice = useCallback(() => {
    dismissManagerNotice(projectRoot);
  }, [projectRoot]);

  const cancelPending = useCallback(() => {
    cancelManagerPending(projectRoot);
    nearBottomRef.current = true;
    setShowJump(false);
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  }, [projectRoot]);

  const spawnOne = useCallback(
    async (turn: ManagerStoredTurn, idx: number) => {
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
    },
    [projectRoot, selectedAgent, t],
  );

  const spawnAll = useCallback(
    async (turn: ManagerStoredTurn) => {
      const tasks = turn.tasks ?? [];
      const todo = tasks.map((_, i) => i).filter((i) => !turn.spawned?.[i]);
      if (todo.length === 0) return;
      setSpawningAll((prev) => ({ ...prev, [turn.id]: true }));
      for (const idx of todo) {
        await spawnOne(turn, idx);
      }
      setSpawningAll((prev) => ({ ...prev, [turn.id]: false }));
    },
    [spawnOne],
  );

  const pickExample = useCallback((example: string) => {
    setDraft(example);
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  }, []);

  const focusComposer = useCallback(() => {
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  }, []);

  const onSelectSession = (sessionId: string) => {
    if (selectManagerSession(projectRoot, sessionId)) {
      setSpawnErrors({});
      setSpawning(new Set());
      setSpawningAll({});
      setDraft("");
      nearBottomRef.current = true;
      setShowJump(false);
      focusComposer();
    }
  };

  const onNewSession = () => {
    if (newManagerSession(projectRoot) !== null) {
      setSpawnErrors({});
      setSpawning(new Set());
      setSpawningAll({});
      setDraft("");
      nearBottomRef.current = true;
      setShowJump(false);
      focusComposer();
    }
  };

  const canSend = Boolean(selectedAgent) && !pending && draft.trim().length > 0;
  const busy = Boolean(pending);

  return (
    <section className="agents-panel agents-manager" aria-label={managerLabel}>
      <header className="agents-panel-head agents-manager-head">
        <div className="agents-panel-title">
          <Bot size={15} className="agents-panel-icon" aria-hidden="true" />
          <span className="section-label">{managerLabel}</span>
        </div>
        <div className="agents-manager-agent">
          <AgentSelect
            agents={agents}
            agentsLoading={agentsLoading}
            selectedAgent={selectedAgent}
            onChooseAgent={onChooseAgent}
            disabled={busy}
          />
          {selectedAgent ? (
            <div className="agents-manager-model-picker">
              <ModelCombobox
                key={selectedAgent}
                agent={selectedAgent}
                agentName={agentLabel(selectedAgent)}
                storedValue={storedModel}
                onUpdateSettings={onUpdateSettings}
              />
            </div>
          ) : null}
        </div>
      </header>

      <div className="agents-session-bar">
        <label className="agents-session-picker">
          <History size={13} className="agents-session-picker-icon" aria-hidden="true" />
          <select
            className="agents-session-select"
            aria-label={t("Session")}
            value={chat.activeSessionId}
            disabled={chat.busy}
            onChange={(e) => onSelectSession(e.target.value)}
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
          onClick={onNewSession}
          title={
            chat.busy
              ? t("Manager is still answering — wait or cancel first.")
              : t("Start a fresh conversation. Earlier sessions stay saved and are never sent to the Manager.")
          }
        >
          <MessageSquarePlus size={13} aria-hidden="true" />{" "}
          <span className="agents-new-session-label">{t("New session")}</span>
        </button>
      </div>

      <div className="agents-chat-wrap">
        <div className="agents-chat-scroll" ref={scrollRef} onScroll={handleScroll}>
          <ManagerThread
            turns={turns}
            pending={pending}
            live={live}
            notice={notice}
            runs={runs}
            spawning={spawning}
            spawningAll={spawningAll}
            spawnErrors={spawnErrors}
            selectedAgent={selectedAgent}
            agentNameFor={agentNameFor}
            onSpawn={spawnOne}
            onSpawnAll={spawnAll}
            onFocusRun={onFocusRun}
            onRetryNotice={retryNotice}
            onDismissNotice={dismissNotice}
            onCancelPending={cancelPending}
            onPickExample={pickExample}
          />
        </div>
        {showJump ? (
          <button
            type="button"
            className="agents-chat-jump"
            onClick={() => scheduleScrollToBottom(true)}
          >
            {t("New reply")} <ArrowDown size={12} aria-hidden="true" />
          </button>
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

        <div className={`agents-composer-box${busy ? " is-busy" : ""}`}>
          <textarea
            ref={textareaRef}
            className={`agents-composer-input${busy ? " is-busy" : ""}`}
            rows={1}
            value={draft}
            placeholder={
              pending
                ? t("Manager is planning…")
                : t("Tell the Manager what to build or fix…")
            }
            onChange={(e) => {
              if (busy) return;
              setDraft(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                if (e.nativeEvent.isComposing) return;
                e.preventDefault();
                if (canSend) submitMessage(draft);
              }
            }}
            readOnly={busy}
            disabled={!selectedAgent}
            aria-disabled={busy || !selectedAgent}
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
          {pending
            ? t("Manager is planning… You can wait or cancel.")
            : !selectedAgent
              ? t("Select an installed coding agent to chat with the Manager.")
              : t("Enter or ⌘/Ctrl+Enter to send · Shift+Enter for a new line")}
        </div>
      </div>
    </section>
  );
});
