import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  LoaderCircle,
  Plus,
  RefreshCw,
  Send,
  Square,
  Trash2,
} from "lucide-react";
import { askQuestion, cancelExplain, deleteThread, getThread, listThreads } from "../lib/ipc";
import {
  agentDisplayName,
  errMsg,
  formatRelativeTime,
  genRequestId,
  truncate,
} from "../lib/format";
import { getModelForAgent, useAppSettings } from "../lib/appSettings";
import { useAgentEvents } from "../hooks/useAgentEvents";
import type {
  AgentId,
  AgentInfo,
  Citation,
  TargetKind,
  ThreadInfo,
  ThreadMessage,
} from "../types/wire";
import { agentNameMap } from "./AgentSelect";
import { CitationList } from "./Citations";
import { Markdown } from "./Markdown";

interface AskPanelProps {
  targetKind: TargetKind;
  targetId: string;
  targetName: string;
  agents: AgentInfo[];
  selectedAgent: AgentId | null;
  onNavigateCitation: (citation: Citation) => void;
  /** True when the Ask tab is visible (used to scroll the thread to the latest message). */
  active?: boolean;
}

interface ActiveRun {
  requestId: string;
  cancelled: boolean;
  unsub: (() => void) | null;
}

interface StreamView {
  requestId: string;
  content: string;
  status: string;
  startedAt: number;
  running: boolean;
  error: string | null;
  cancelled: boolean;
  question: string;
  threadIdAtSend: string | null;
  agentId: AgentId;
}

function sortThreads(list: ThreadInfo[]): ThreadInfo[] {
  return [...list].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

function MessageBubble({
  message,
  agentLabel,
  onNavigateCitation,
}: {
  message: ThreadMessage;
  agentLabel: string;
  onNavigateCitation: (citation: Citation) => void;
}) {
  const isUser = message.role === "user";
  const citations = Array.isArray(message.citations) ? message.citations : [];
  return (
    <div className={`msg msg--${isUser ? "user" : "assistant"}`}>
      <div className="msg-head">
        <span className="msg-author">{agentLabel}</span>
      </div>
      <div className="msg-body">
        {isUser ? <p className="msg-plain">{message.content}</p> : <Markdown text={message.content} />}
      </div>
      {!isUser && citations.length > 0 ? (
        <CitationList citations={citations} onNavigate={onNavigateCitation} compact />
      ) : null}
    </div>
  );
}

/** Threaded follow-up Q&A anchored to the selected symbol or folder. */
export function AskPanel({
  targetKind,
  targetId,
  targetName,
  agents,
  selectedAgent,
  onNavigateCitation,
  active = true,
}: AskPanelProps) {
  const { subscribeAsk } = useAgentEvents();
  useAppSettings();
  const [threads, setThreads] = useState<ThreadInfo[]>([]);
  const [threadsLoading, setThreadsLoading] = useState(true);
  const [threadsError, setThreadsError] = useState<string | null>(null);
  const [threadsNonce, setThreadsNonce] = useState(0);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState<StreamView | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const activeRunRef = useRef<ActiveRun | null>(null);
  const loadSeqRef = useRef(0);
  const lastQuestionRef = useRef("");
  const messagesBoxRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const nameMap = useMemo(() => agentNameMap(agents), [agents]);
  const nameFor = useCallback(
    (id: string | null | undefined) => (id ? (nameMap[id] ?? agentDisplayName(id)) : "Agent"),
    [nameMap],
  );
  const thread = useMemo(
    () => threads.find((t) => t.id === activeThreadId) ?? null,
    [threads, activeThreadId],
  );

  const upsertThread = useCallback((t: ThreadInfo) => {
    setThreads((prev) => sortThreads([t, ...prev.filter((x) => x.id !== t.id)]));
  }, []);

  const loadThreadData = useCallback(async (threadId: string | null, silent: boolean) => {
    const seq = ++loadSeqRef.current;
    setMessagesError(null);
    if (!threadId) {
      setMessages([]);
      setMessagesLoading(false);
      return;
    }
    if (!silent) setMessagesLoading(true);
    try {
      const detail = await getThread(threadId);
      if (loadSeqRef.current !== seq) return;
      setMessages(Array.isArray(detail.messages) ? detail.messages : []);
      setMessagesLoading(false);
      if (detail.thread) upsertThread(detail.thread);
    } catch (e) {
      if (loadSeqRef.current !== seq) return;
      setMessagesLoading(false);
      if (!silent) setMessagesError(errMsg(e));
    }
  }, [upsertThread]);

  const cancelActiveSilently = useCallback(() => {
    const a = activeRunRef.current;
    if (!a) return;
    a.cancelled = true;
    a.unsub?.();
    activeRunRef.current = null;
    void cancelExplain(a.requestId).catch(() => {});
  }, []);

  // Initial load / reset per target (+ retry nonce for the thread list).
  useEffect(() => {
    let alive = true;
    cancelActiveSilently();
    loadSeqRef.current += 1;
    setThreads([]);
    setThreadsLoading(true);
    setThreadsError(null);
    setActiveThreadId(null);
    setMessages([]);
    setMessagesLoading(false);
    setMessagesError(null);
    setInput("");
    setStreaming(null);
    setConfirmDelete(false);
    setDeleteError(null);
    setDeleting(false);

    listThreads(targetKind, targetId)
      .then((list) => {
        if (!alive) return;
        const sorted = sortThreads(Array.isArray(list) ? list : []);
        setThreads(sorted);
        setThreadsLoading(false);
        const first = sorted[0] ?? null;
        if (first) {
          setActiveThreadId(first.id);
          void loadThreadData(first.id, false);
        }
      })
      .catch((e) => {
        if (!alive) return;
        setThreadsError(errMsg(e));
        setThreadsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [targetKind, targetId, threadsNonce, cancelActiveSilently, loadThreadData]);

  // Cancel an in-flight ask if the panel unmounts.
  useEffect(() => () => cancelActiveSilently(), [cancelActiveSilently]);

  const elapsed = streaming ? Math.max(0, Math.floor((now - streaming.startedAt) / 1000)) : 0;
  useEffect(() => {
    if (!streaming || !streaming.running) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(id);
  }, [streaming?.requestId, streaming?.running]);

  useEffect(() => {
    const el = messagesBoxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [
    messages,
    streaming?.content,
    streaming?.status,
    streaming?.running,
    streaming?.error,
    streaming?.cancelled,
    messagesLoading,
    activeThreadId,
    active,
  ]);

  const selectThread = (t: ThreadInfo) => {
    if (streaming?.running || t.id === activeThreadId) return;
    setActiveThreadId(t.id);
    setConfirmDelete(false);
    setDeleteError(null);
    setStreaming(null);
    setMessages([]);
    void loadThreadData(t.id, false);
  };

  const newQuestion = () => {
    if (streaming?.running) return;
    loadSeqRef.current += 1;
    setActiveThreadId(null);
    setStreaming(null);
    setMessages([]);
    setMessagesError(null);
    setMessagesLoading(false);
    setConfirmDelete(false);
    setDeleteError(null);
    setInput("");
    window.requestAnimationFrame(() => inputRef.current?.focus());
  };

  const deleteActiveThread = async () => {
    const target = threads.find((t) => t.id === activeThreadId);
    if (!target || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteThread(target.id);
      const rest = threads.filter((t) => t.id !== target.id);
      setThreads(rest);
      setConfirmDelete(false);
      if (activeThreadId === target.id) {
        setStreaming(null);
        const next = rest[0] ?? null;
        setActiveThreadId(next?.id ?? null);
        setMessages([]);
        if (next) void loadThreadData(next.id, false);
        else {
          loadSeqRef.current += 1;
          setMessagesLoading(false);
        }
      }
    } catch (e) {
      setDeleteError(errMsg(e));
    } finally {
      setDeleting(false);
    }
  };

  const send = (questionArg?: string, opts?: { retry?: boolean }) => {
    const rawQuestion = (questionArg ?? input).trim();
    if (!rawQuestion || !selectedAgent || activeRunRef.current) return;
    const requestId = genRequestId();
    const threadIdAtSend = activeThreadId;
    const startedAt = Date.now();
    lastQuestionRef.current = rawQuestion;
    // Invalidate any in-flight thread refresh so it cannot overwrite this new optimistic turn.
    loadSeqRef.current += 1;

    if (!opts?.retry) {
      setInput("");
      const optimistic: ThreadMessage = {
        id: `optimistic-user-${requestId}`,
        threadId: threadIdAtSend ?? "",
        role: "user",
        content: rawQuestion,
        citations: [],
        createdAt: Math.floor(Date.now() / 1000),
      };
      setMessages((prev) => [...prev, optimistic]);
    }
    setMessagesError(null);
    setDeleteError(null);
    setConfirmDelete(false);
    setNow(startedAt);
    setStreaming({
      requestId,
      content: "",
      status: "Thinking…",
      startedAt,
      running: true,
      error: null,
      cancelled: false,
      question: rawQuestion,
      threadIdAtSend,
      agentId: selectedAgent,
    });

    const local: ActiveRun = { requestId, cancelled: false, unsub: null };
    activeRunRef.current = local;
    let settled = false;
    let acc = "";

    const patch = (p: Partial<StreamView>) => {
      setStreaming((prev) => (prev && prev.requestId === requestId ? { ...prev, ...p } : prev));
    };

    const finalize = (newThread: ThreadInfo | null | undefined, reply: ThreadMessage) => {
      if (activeRunRef.current !== local || local.cancelled || settled) return;
      settled = true;
      local.unsub?.();
      activeRunRef.current = null;
      setStreaming(null);
      if (newThread) {
        upsertThread(newThread);
        setActiveThreadId(newThread.id);
      }
      const tid = newThread?.id ?? threadIdAtSend;
      if (tid) {
        if (!newThread) setActiveThreadId(tid);
        if (reply) setMessages((prev) => [...prev, reply]);
        // Authoritative refresh in the background (replaces optimistic ids with stored rows).
        void loadThreadData(tid, true);
      } else if (reply) {
        setMessages((prev) => [...prev, reply]);
      }
    };

    const fail = (message: string) => {
      if (activeRunRef.current !== local || local.cancelled || settled) return;
      settled = true;
      local.unsub?.();
      activeRunRef.current = null;
      patch({ running: false, status: "Failed", error: message || "The agent returned an error." });
    };

    local.unsub = subscribeAsk(requestId, (ev) => {
      if (activeRunRef.current !== local || local.cancelled) return;
      if (ev.type === "status") {
        patch({ status: ev.message?.trim() || "Thinking…", running: true });
      } else if (ev.type === "chunk") {
        acc += ev.delta ?? "";
        patch({ content: acc });
      } else if (ev.type === "done") {
        if (ev.reply && (ev.thread || threadIdAtSend)) finalize(ev.thread ?? null, ev.reply);
      } else if (ev.type === "error") {
        fail(ev.message?.trim() || "The agent run failed.");
      }
    });

    askQuestion({
      requestId,
      threadId: threadIdAtSend,
      targetKind,
      targetId,
      question: rawQuestion,
      agent: selectedAgent,
      model: getModelForAgent(selectedAgent),
    })
      .then((res) => {
        if (activeRunRef.current === local && !local.cancelled) finalize(res.thread, res.reply);
      })
      .catch((e) => {
        fail(errMsg(e));
      });
  };

  const cancelAsk = () => {
    const a = activeRunRef.current;
    if (!a) return;
    a.cancelled = true;
    a.unsub?.();
    activeRunRef.current = null;
    void cancelExplain(a.requestId).catch(() => {});
    setStreaming((prev) =>
      prev && prev.requestId === a.requestId
        ? { ...prev, running: false, cancelled: true, status: "Cancelled", error: null }
        : prev,
    );
  };

  const threadAgentLabel = nameFor(thread?.agent ?? selectedAgent);
  const busy = Boolean(streaming?.running);
  const askModel = selectedAgent ? getModelForAgent(selectedAgent) : null;
  const showThreadBar = threads.length > 1 || activeThreadId !== null;

  return (
    <section className="ask-panel" aria-label="Ask follow-up questions">
      <div className="ask-head">
        <span className="ask-head-note">
          Follow-ups on <strong>{targetName}</strong>
        </span>
        {selectedAgent ? (
          <span
            className="ask-head-model"
            title={askModel ? `Model: ${askModel}` : "Using the agent's default model"}
          >
            {askModel ?? "Default model"}
          </span>
        ) : null}
      </div>

      {threadsError ? (
        <div className="inline-error ask-inline-error">
          <AlertTriangle size={13} /> Couldn’t load threads: {threadsError}
          <button type="button" className="link-btn" onClick={() => setThreadsNonce((n) => n + 1)}>
            Retry
          </button>
        </div>
      ) : null}

      {showThreadBar ? (
        <div className="thread-bar">
          <div className="thread-chips" role="tablist" aria-label="Conversation threads">
            {threads.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={t.id === activeThreadId}
                className={`thread-chip${t.id === activeThreadId ? " is-active" : ""}`}
                onClick={() => selectThread(t)}
                disabled={busy}
                title={`${t.title || "Untitled thread"} · updated ${formatRelativeTime(t.updatedAt)}`}
              >
                {truncate(t.title || "Untitled thread", 24)}
              </button>
            ))}
            <button
              type="button"
              className={`thread-chip thread-chip--new${activeThreadId === null ? " is-active" : ""}`}
              onClick={newQuestion}
              disabled={busy}
              title="Start a new question thread"
            >
              <Plus size={11} /> New
            </button>
          </div>
          {activeThreadId ? (
            <div className="thread-actions">
              {confirmDelete ? (
                <span className="thread-confirm">
                  Delete thread?
                  <button
                    type="button"
                    className="link-btn link-btn--danger"
                    onClick={() => void deleteActiveThread()}
                    disabled={deleting}
                  >
                    {deleting ? "Deleting…" : "Yes, delete"}
                  </button>
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => setConfirmDelete(false)}
                    disabled={deleting}
                  >
                    Cancel
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className="icon-btn icon-btn--sm"
                  title="Delete this thread"
                  aria-label="Delete this thread"
                  onClick={() => setConfirmDelete(true)}
                  disabled={busy}
                >
                  <Trash2 size={12} />
                </button>
              )}
            </div>
          ) : null}
        </div>
      ) : null}
      {deleteError ? (
        <div className="inline-error ask-inline-error">
          <AlertTriangle size={13} /> Couldn’t delete thread: {deleteError}
        </div>
      ) : null}

      <div className="ask-messages" ref={messagesBoxRef}>
        {threadsLoading ? (
          <div className="ask-state">
            <LoaderCircle size={13} className="spin" /> Loading conversations…
          </div>
        ) : null}

        {messagesError ? (
          <div className="inline-error ask-inline-error">
            <AlertTriangle size={13} /> Couldn’t load thread: {messagesError}
            <button
              type="button"
              className="link-btn"
              onClick={() => void loadThreadData(activeThreadId, false)}
            >
              Retry
            </button>
          </div>
        ) : null}

        {messagesLoading && messages.length === 0 ? (
          <div className="ask-state">
            <LoaderCircle size={13} className="spin" /> Loading thread…
          </div>
        ) : null}

        {!threadsLoading &&
        !messagesLoading &&
        !threadsError &&
        messages.length === 0 &&
        !streaming &&
        !messagesError ? (
          <div className="ask-empty">
            <div className="ask-empty-title">No questions yet</div>
            <p>
              Ask about <strong>{targetName}</strong> — how it works, why it exists, or what might
              break if you change it.
            </p>
          </div>
        ) : null}

        {messages.map((m) => (
          <MessageBubble
            key={m.id}
            message={m}
            agentLabel={m.role === "assistant" ? threadAgentLabel : "You"}
            onNavigateCitation={onNavigateCitation}
          />
        ))}

        {streaming ? (
          <div className="msg msg--assistant msg--streaming" aria-live="polite">
            <div className="msg-head">
              <span className="msg-author">{nameFor(streaming.agentId)}</span>
              {streaming.running ? (
                <span className="stream-meta">
                  <LoaderCircle size={11} className="spin" /> {streaming.status} · {elapsed}s
                </span>
              ) : null}
              {streaming.cancelled ? <span className="stream-state">Cancelled</span> : null}
              {streaming.error ? (
                <span className="stream-state stream-state--error">Failed</span>
              ) : null}
            </div>
            {streaming.content ? (
              <div className="msg-body">
                <Markdown text={streaming.content} streaming={streaming.running} />
              </div>
            ) : streaming.running ? (
              <div className="thinking" aria-hidden="true">
                <span />
                <span />
                <span />
              </div>
            ) : null}
            {streaming.error ? (
              <div className="stream-error" role="alert">
                <AlertTriangle size={13} />
                <span className="stream-error-text">{streaming.error}</span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => send(streaming.question, { retry: true })}
                  disabled={!selectedAgent}
                >
                  <RefreshCw size={12} /> Retry
                </button>
              </div>
            ) : null}
            {streaming.cancelled ? (
              <div className="stream-note">Stopped — partial answer kept above.</div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="ask-composer">
        <textarea
          ref={inputRef}
          className="ask-input"
          rows={2}
          placeholder={
            selectedAgent
              ? targetKind === "folder"
                ? "Ask a follow-up about this folder…"
                : "Ask a follow-up about this symbol…"
              : "Install a coding-agent CLI to ask questions"
          }
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(ev) => {
            if (ev.key === "Enter" && !ev.shiftKey && !ev.nativeEvent.isComposing) {
              ev.preventDefault();
              if (!busy) send();
            }
          }}
          disabled={!selectedAgent}
          aria-label="Ask a follow-up question"
        />
        <div className="ask-composer-row">
          <span className="ask-composer-hint">
            {busy
              ? "Answering — Stop to cancel"
              : selectedAgent
                ? "Enter to send · Shift+Enter for a new line"
                : "No coding-agent CLI available"}
          </span>
          {busy ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm ask-stop"
              onClick={cancelAsk}
              title="Cancel this answer"
            >
              <Square size={10} /> Stop
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => send()}
              disabled={!selectedAgent || !input.trim()}
            >
              <Send size={12} /> Ask
            </button>
          )}
        </div>
      </div>
      {!selectedAgent && !busy ? (
        <div className="ask-agent-note">
          No coding-agent CLI found — install Claude Code, Codex, or opencode to enable Ask.
        </div>
      ) : null}
    </section>
  );
}
