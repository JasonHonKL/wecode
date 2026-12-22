import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  LoaderCircle,
  MessageSquareQuote,
  Pin,
  Plus,
  RefreshCw,
  Send,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { askQuestion, cancelExplain, deleteThread, getThread, listThreads } from "../lib/ipc";
import {
  agentDisplayName,
  errMsg,
  formatRelativeTime,
  genRequestId,
  truncate,
} from "../lib/format";
import { getModelForAgent, getUiLanguage, useAppSettings } from "../lib/appSettings";
import { explainRetryHint, explainWaitHint, friendlyExplainStatus } from "../lib/explainStatus";
import { useI18n } from "../i18n";
import {
  UNKNOWN_ANCHOR_FALLBACK,
  compactTargetLabel,
  folderAnchorLabel,
  getKnownTargetName,
  normalizeTargetId,
  rememberTargetName,
  resolveTargetName,
  targetKey,
} from "../lib/askSession";
import {
  askQuotesKey,
  buildAskMessage,
  clearAskQuotes,
  parseAskQuotes,
  removeAskQuote,
  useAskQuotes,
} from "../lib/askQuotes";
import { useAgentEvents } from "../hooks/useAgentEvents";
import type {
  AgentId,
  AgentInfo,
  Citation,
  Settings,
  TargetKind,
  ThreadInfo,
  ThreadMessage,
} from "../types/wire";
import { agentNameMap } from "./AgentSelect";
import { AgentModelPicker } from "./AgentModelPicker";
import { CitationList } from "./Citations";
import { Markdown } from "./Markdown";

interface AskPanelProps {
  targetKind: TargetKind;
  targetId: string;
  targetName: string;
  agents: AgentInfo[];
  agentsLoading?: boolean;
  selectedAgent: AgentId | null;
  onChooseAgent: (id: AgentId) => void | Promise<unknown>;
  onUpdateSettings: (patch: Partial<Settings>) => Promise<string | null>;
  onNavigateCitation: (citation: Citation) => void;
  /** True when the Ask tab is visible (used to scroll the thread to the latest message). */
  active?: boolean;
  /** Notifies the inspector whether an active conversation exists (for scroll reset logic). */
  onConversationActiveChange?: (active: boolean) => void;
  /** Incremented by the inspector to focus the composer (quote added / Ask a follow-up). */
  focusComposerNonce?: number;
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

/** The target a conversation is anchored to (may differ from the currently inspected target). */
interface ChatTarget {
  kind: TargetKind;
  id: string;
  name: string | null;
}

function sortThreads(list: ThreadInfo[]): ThreadInfo[] {
  return [...list].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

function threadTargetKey(t: ThreadInfo): string {
  return targetKey(t.targetKind, normalizeTargetId(t.targetKind, t.targetId));
}

function UserMessageBody({ content }: { content: string }) {
  const parsed = parseAskQuotes(content);
  if (parsed.quotes.length === 0) return <p className="msg-plain">{content}</p>;
  return (
    <div className="msg-user-quoted">
      {parsed.quotes.map((quote, i) => (
        <blockquote key={i} className="msg-quote">
          {quote}
        </blockquote>
      ))}
      {parsed.body ? <p className="msg-plain">{parsed.body}</p> : null}
    </div>
  );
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
        {isUser ? <UserMessageBody content={message.content} /> : <Markdown text={message.content} />}
      </div>
      {!isUser && citations.length > 0 ? (
        <CitationList citations={citations} onNavigate={onNavigateCitation} compact />
      ) : null}
    </div>
  );
}

/**
 * Continuous follow-up chat anchored to a symbol or folder.
 * Conversation state survives target switches: the thread keeps its anchor and
 * the currently inspected node is sent as extra context for the next message.
 */
export function AskPanel({
  targetKind,
  targetId,
  targetName,
  agents,
  agentsLoading = false,
  selectedAgent,
  onChooseAgent,
  onUpdateSettings,
  onNavigateCitation,
  active = true,
  onConversationActiveChange,
  focusComposerNonce,
}: AskPanelProps) {
  const { t } = useI18n();
  const { subscribeAsk } = useAgentEvents();
  useAppSettings();
  const resolvedTargetId = normalizeTargetId(targetKind, targetId);
  const currentKey = targetKey(targetKind, resolvedTargetId);
  const currentDisplayName = compactTargetLabel(targetKind, resolvedTargetId, targetName);
  const quotesKey = askQuotesKey(targetKind, resolvedTargetId);
  const { quotes } = useAskQuotes(quotesKey);

  // Threads belonging to the currently inspected target (for the selector / fresh state).
  const [targetThreads, setTargetThreads] = useState<ThreadInfo[]>([]);
  const [threadsLoading, setThreadsLoading] = useState(true);
  const [threadsError, setThreadsError] = useState<string | null>(null);
  const [threadsNonce, setThreadsNonce] = useState(0);

  // Active conversation — persists across target prop changes.
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [activeThread, setActiveThread] = useState<ThreadInfo | null>(null);
  const [chatTarget, setChatTarget] = useState<ChatTarget | null>(null);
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
  const targetSeqRef = useRef(0);
  const lastListedKeyRef = useRef<string | null>(null);
  const suppressAutoSelectRef = useRef(false);
  const conversationRef = useRef(false);
  const lastQuestionRef = useRef("");
  const messagesBoxRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const composerAreaRef = useRef<HTMLDivElement | null>(null);
  const handledFocusNonceRef = useRef(focusComposerNonce ?? 0);

  const currentTargetRef = useRef({
    kind: targetKind,
    id: resolvedTargetId,
    name: targetName,
  });
  currentTargetRef.current = { kind: targetKind, id: resolvedTargetId, name: targetName };

  const activeThreadIdRef = useRef<string | null>(null);
  const activeThreadRef = useRef<ThreadInfo | null>(null);
  const chatTargetRef = useRef<ChatTarget | null>(null);

  const conversationActive =
    activeThreadId !== null || streaming !== null || messages.length > 0;
  conversationRef.current = conversationActive;

  const setActiveThreadIdSafe = useCallback((id: string | null) => {
    activeThreadIdRef.current = id;
    setActiveThreadId(id);
  }, []);

  const setActiveThreadMeta = useCallback((t: ThreadInfo | null) => {
    activeThreadRef.current = t;
    setActiveThread(t);
  }, []);

  const setChatTargetSafe = useCallback((next: ChatTarget | null) => {
    chatTargetRef.current = next;
    setChatTarget(next);
  }, []);

  const nameMap = useMemo(() => agentNameMap(agents), [agents]);
  const nameFor = useCallback(
    (id: string | null | undefined) =>
      id ? (nameMap[id] ?? agentDisplayName(id)) : t("Agent"),
    [nameMap, t],
  );

  const buildChatTarget = useCallback(
    (kind: TargetKind, id: string, prev?: ChatTarget | null): ChatTarget => {
      const nid = normalizeTargetId(kind, id);
      const cur = currentTargetRef.current;
      const curMatches = cur.kind === kind && cur.id === nid;
      const prevMatches = Boolean(
        prev &&
          prev.kind === kind &&
          normalizeTargetId(prev.kind, prev.id) === nid &&
          prev.name,
      );
      let name: string | null = prevMatches && prev ? prev.name : null;
      if (curMatches) {
        const trimmed = cur.name.trim();
        if (trimmed) {
          name = compactTargetLabel(kind, nid, trimmed);
          rememberTargetName(kind, nid, name);
        } else if (!name) {
          name = getKnownTargetName(kind, nid);
        }
      }
      if (!name) name = getKnownTargetName(kind, nid);
      if (!name && kind === "folder") name = folderAnchorLabel(nid);
      return { kind, id: nid, name };
    },
    [],
  );

  const upsertTargetThread = useCallback((t: ThreadInfo) => {
    const cur = currentTargetRef.current;
    if (threadTargetKey(t) !== targetKey(cur.kind, cur.id)) return;
    setTargetThreads((prev) => sortThreads([t, ...prev.filter((x) => x.id !== t.id)]));
  }, []);

  const loadThreadData = useCallback(
    async (threadId: string | null, silent: boolean) => {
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
        const t = detail.thread;
        if (t) {
          upsertTargetThread(t);
          if (activeThreadIdRef.current === t.id) {
            setActiveThreadMeta(t);
            setChatTargetSafe(buildChatTarget(t.targetKind, t.targetId, chatTargetRef.current));
          }
        }
      } catch (e) {
        if (loadSeqRef.current !== seq) return;
        setMessagesLoading(false);
        if (!silent) setMessagesError(errMsg(e));
      }
    },
    [upsertTargetThread, setActiveThreadMeta, setChatTargetSafe, buildChatTarget],
  );

  const openThread = useCallback(
    (t: ThreadInfo) => {
      conversationRef.current = true;
      setActiveThreadIdSafe(t.id);
      setActiveThreadMeta(t);
      setChatTargetSafe(buildChatTarget(t.targetKind, t.targetId, chatTargetRef.current));
      setConfirmDelete(false);
      setDeleteError(null);
      setStreaming(null);
      setMessages([]);
      setMessagesError(null);
      void loadThreadData(t.id, false);
    },
    [
      setActiveThreadIdSafe,
      setActiveThreadMeta,
      setChatTargetSafe,
      buildChatTarget,
      loadThreadData,
    ],
  );

  const cancelActiveSilently = useCallback(() => {
    const a = activeRunRef.current;
    if (!a) return;
    a.cancelled = true;
    a.unsub?.();
    activeRunRef.current = null;
    void cancelExplain(a.requestId).catch(() => {});
  }, []);

  // List threads for the currently inspected target. Never touches an active conversation;
  // only auto-opens the latest thread when there is no conversation yet.
  useEffect(() => {
    const key = targetKey(targetKind, resolvedTargetId);
    const keyChanged = lastListedKeyRef.current !== key;
    if (keyChanged) {
      lastListedKeyRef.current = key;
      suppressAutoSelectRef.current = false;
      setTargetThreads([]);
    }
    let alive = true;
    const seq = ++targetSeqRef.current;
    setThreadsLoading(true);
    setThreadsError(null);

    listThreads(targetKind, resolvedTargetId)
      .then((list) => {
        if (!alive || targetSeqRef.current !== seq) return;
        const sorted = sortThreads(Array.isArray(list) ? list : []);
        setTargetThreads(sorted);
        setThreadsLoading(false);
        if (!conversationRef.current && !suppressAutoSelectRef.current) {
          const first = sorted[0] ?? null;
          if (first) openThread(first);
        }
      })
      .catch((e) => {
        if (!alive || targetSeqRef.current !== seq) return;
        setThreadsError(errMsg(e));
        setThreadsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [targetKind, resolvedTargetId, threadsNonce, openThread]);

  // Cancel an in-flight ask only when the panel really unmounts (not on target switches).
  useEffect(() => () => cancelActiveSilently(), [cancelActiveSilently]);

  useEffect(() => {
    onConversationActiveChange?.(conversationActive);
  }, [conversationActive, onConversationActiveChange]);

  // Focus and reveal the composer when the inspector asks for it (quote added / Ask a follow-up).
  useEffect(() => {
    const nonce = focusComposerNonce ?? 0;
    if (!active || nonce <= handledFocusNonceRef.current) return;
    handledFocusNonceRef.current = nonce;
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      const area = composerAreaRef.current;
      if (!area) return;
      const reduce = document.documentElement.dataset.reduceMotion === "true";
      area.scrollIntoView({ block: "nearest", behavior: reduce ? "auto" : "smooth" });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [focusComposerNonce, active]);

  // Remember the current target's display name so switching away keeps a readable anchor label.
  useEffect(() => {
    if (!targetName.trim()) return;
    rememberTargetName(
      targetKind,
      resolvedTargetId,
      compactTargetLabel(targetKind, resolvedTargetId, targetName),
    );
  }, [targetKind, resolvedTargetId, targetName]);

  // Resolve the active chat anchor name (current target name wins; elsewhere use cache/fetch).
  const chatKind = chatTarget?.kind ?? null;
  const chatId = chatTarget?.id ?? null;
  useEffect(() => {
    if (!chatKind || !chatId) return;
    const key = targetKey(chatKind, chatId);
    const cur = currentTargetRef.current;
    const apply = (name: string) => {
      const prev = chatTargetRef.current;
      if (!prev) return;
      if (targetKey(prev.kind, prev.id) !== key) return;
      if (prev.name === name) return;
      const next = { ...prev, name };
      chatTargetRef.current = next;
      setChatTarget(next);
    };

    if (key === targetKey(cur.kind, cur.id)) {
      const trimmed = cur.name.trim();
      if (trimmed) {
        const compact = compactTargetLabel(chatKind, chatId, trimmed);
        rememberTargetName(chatKind, chatId, compact);
        apply(compact);
        return;
      }
      if (chatKind === "folder") {
        apply(folderAnchorLabel(chatId));
        return;
      }
      // Node name is still loading in the inspector; its targetName prop will update this.
      return;
    }

    const known = getKnownTargetName(chatKind, chatId);
    if (known) {
      apply(known);
      return;
    }
    let alive = true;
    void resolveTargetName(chatKind, chatId).then((name) => {
      if (!alive || name === UNKNOWN_ANCHOR_FALLBACK) return;
      apply(name);
    });
    return () => {
      alive = false;
    };
  }, [chatKind, chatId, targetKind, resolvedTargetId, targetName]);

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
    openThread(t);
  };

  const startNewChat = (opts?: { clearInput?: boolean }) => {
    if (streaming?.running) return;
    const cur = currentTargetRef.current;
    loadSeqRef.current += 1;
    suppressAutoSelectRef.current = true;
    conversationRef.current = false;
    setActiveThreadIdSafe(null);
    setActiveThreadMeta(null);
    setChatTargetSafe(buildChatTarget(cur.kind, cur.id, null));
    setStreaming(null);
    setMessages([]);
    setMessagesError(null);
    setMessagesLoading(false);
    setConfirmDelete(false);
    setDeleteError(null);
    if (opts?.clearInput) setInput("");
    window.requestAnimationFrame(() => inputRef.current?.focus());
  };

  const deleteActiveThread = async () => {
    const target = activeThread ?? targetThreads.find((t) => t.id === activeThreadId) ?? null;
    if (!target || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteThread(target.id);
      setTargetThreads((prev) => prev.filter((t) => t.id !== target.id));
      if (activeThreadIdRef.current === target.id) {
        loadSeqRef.current += 1;
        suppressAutoSelectRef.current = true;
        conversationRef.current = false;
        setActiveThreadIdSafe(null);
        setActiveThreadMeta(null);
        setChatTargetSafe(null);
        setStreaming(null);
        setMessages([]);
        setMessagesError(null);
        setMessagesLoading(false);
        setConfirmDelete(false);
      }
    } catch (e) {
      setDeleteError(errMsg(e));
    } finally {
      setDeleting(false);
    }
  };

  const send = (questionArg?: string, opts?: { retry?: boolean }) => {
    const typed = (questionArg ?? input).trim();
    const pendingQuotes = opts?.retry ? [] : quotes;
    const baseQuestion =
      typed || (pendingQuotes.length > 0 ? t("Can you explain this?") : "");
    if (!baseQuestion || !selectedAgent || activeRunRef.current) return;
    const rawQuestion = opts?.retry ? typed : buildAskMessage(pendingQuotes, baseQuestion);
    const cur = currentTargetRef.current;
    const threadIdAtSend = activeThreadIdRef.current;
    const prevChat = chatTargetRef.current;

    let anchor: ChatTarget;
    if (threadIdAtSend) {
      const meta = activeThreadRef.current;
      if (prevChat) anchor = prevChat;
      else if (meta) anchor = buildChatTarget(meta.targetKind, meta.targetId, null);
      else anchor = buildChatTarget(cur.kind, cur.id, null);
    } else if (opts?.retry && prevChat) {
      anchor = prevChat;
    } else {
      anchor = buildChatTarget(cur.kind, cur.id, null);
    }

    const anchorMatchesCurrent =
      anchor.kind === cur.kind && normalizeTargetId(anchor.kind, anchor.id) === cur.id;
    const contextNodeId =
      threadIdAtSend !== null && cur.kind === "node" && !anchorMatchesCurrent ? cur.id : null;

    const requestId = genRequestId();
    const startedAt = Date.now();
    lastQuestionRef.current = rawQuestion;
    // Invalidate any in-flight thread refresh so it cannot overwrite this new optimistic turn.
    loadSeqRef.current += 1;
    conversationRef.current = true;

    if (!opts?.retry) {
      setInput("");
      if (pendingQuotes.length > 0) clearAskQuotes(quotesKey);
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
    setChatTargetSafe(buildChatTarget(anchor.kind, anchor.id, prevChat));
    setNow(startedAt);
    setStreaming({
      requestId,
      content: "",
      status: t("Thinking…"),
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
      const threadInfo = newThread ?? null;
      const tid = threadInfo?.id ?? threadIdAtSend;
      if (threadInfo) {
        setActiveThreadIdSafe(threadInfo.id);
        setActiveThreadMeta(threadInfo);
        upsertTargetThread(threadInfo);
        setChatTargetSafe(
          buildChatTarget(threadInfo.targetKind, threadInfo.targetId, chatTargetRef.current),
        );
      } else if (threadIdAtSend) {
        setActiveThreadIdSafe(threadIdAtSend);
      }
      if (tid) {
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
      patch({
        running: false,
        status: t("Failed"),
        error: message || t("The agent returned an error."),
      });
    };

    local.unsub = subscribeAsk(requestId, (ev) => {
      if (activeRunRef.current !== local || local.cancelled) return;
      if (ev.type === "status") {
        patch({ status: ev.message?.trim() || t("Thinking…"), running: true });
      } else if (ev.type === "chunk") {
        acc += ev.delta ?? "";
        patch({ content: acc });
      } else if (ev.type === "done") {
        if (ev.reply && (ev.thread || threadIdAtSend)) finalize(ev.thread ?? null, ev.reply);
      } else if (ev.type === "error") {
        fail(ev.message?.trim() || t("The agent run failed."));
      }
    });

    askQuestion({
      requestId,
      threadId: threadIdAtSend,
      targetKind: anchor.kind,
      targetId: anchor.id,
      question: rawQuestion,
      agent: selectedAgent,
      model: getModelForAgent(selectedAgent),
      language: getUiLanguage(),
      ...(contextNodeId ? { contextNodeId } : {}),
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
        ? { ...prev, running: false, cancelled: true, status: t("Cancelled"), error: null }
        : prev,
    );
  };

  const anchorDisplayName = useMemo(() => {
    if (!chatTarget) return "";
    if (chatTarget.kind === targetKind && chatTarget.id === resolvedTargetId) {
      const hasCurrentName = targetKind === "folder" || targetName.trim().length > 0;
      return hasCurrentName ? currentDisplayName : (chatTarget.name ?? currentDisplayName);
    }
    if (chatTarget.name) return chatTarget.name;
    if (chatTarget.kind === "folder") return folderAnchorLabel(chatTarget.id);
    return getKnownTargetName(chatTarget.kind, chatTarget.id) ?? UNKNOWN_ANCHOR_FALLBACK;
  }, [chatTarget, targetKind, resolvedTargetId, targetName, currentDisplayName]);

  const chatTargetKey = chatTarget ? targetKey(chatTarget.kind, chatTarget.id) : null;
  const showContextBar =
    conversationActive && chatTarget !== null && chatTargetKey !== currentKey;

  const visibleThreads = useMemo(() => {
    const list = targetThreads.map((t) =>
      activeThread && t.id === activeThread.id ? activeThread : t,
    );
    if (activeThread && !list.some((t) => t.id === activeThread.id)) {
      list.unshift(activeThread);
    }
    return list;
  }, [targetThreads, activeThread]);

  const threadAgentLabel = nameFor(activeThread?.agent ?? selectedAgent);
  const busy = Boolean(streaming?.running);
  const showThreadBar = visibleThreads.length > 0 || activeThreadId !== null;
  const headName = conversationActive ? anchorDisplayName || currentDisplayName : currentDisplayName;

  const placeholder = !selectedAgent
    ? t("Install a coding-agent CLI to ask questions")
    : quotes.length > 0
      ? t("Ask about the quoted text…")
      : showContextBar
        ? targetKind === "node"
          ? t("Ask a follow-up — includes {name} as context…", { name: currentDisplayName })
          : t("Ask a follow-up about this chat…")
        : targetKind === "folder"
          ? t("Ask a follow-up about this folder…")
          : t("Ask a follow-up about this symbol…");

  const shownHeadName = headName === UNKNOWN_ANCHOR_FALLBACK ? t("previous symbol") : headName;
  const shownAnchorName =
    anchorDisplayName === UNKNOWN_ANCHOR_FALLBACK ? t("previous symbol") : anchorDisplayName;

  return (
    <section className="ask-panel" aria-label={t("Ask follow-up questions")}>
      <div className="ask-head">
        <span className="ask-head-note">
          {conversationActive ? t("Chat about") : t("Follow-ups on")}{" "}
          <strong title={shownHeadName}>{shownHeadName}</strong>
        </span>
        <AgentModelPicker
          agents={agents}
          agentsLoading={agentsLoading}
          selectedAgent={selectedAgent}
          onChooseAgent={onChooseAgent}
          model={selectedAgent ? (getModelForAgent(selectedAgent) ?? "") : ""}
          onSaveModel={(agent, value) => onUpdateSettings({ models: { [agent]: value } })}
          variant="compact"
          disabled={busy}
        />
      </div>

      {threadsError ? (
        <div className="inline-error ask-inline-error">
          <AlertTriangle size={13} /> {t("Couldn’t load threads: {error}", { error: threadsError })}
          <button type="button" className="link-btn" onClick={() => setThreadsNonce((n) => n + 1)}>
            {t("Retry")}
          </button>
        </div>
      ) : null}

      {showThreadBar ? (
        <div className="thread-bar">
          <div className="thread-chips" role="tablist" aria-label={t("Conversation threads")}>
            {visibleThreads.map((th) => {
              const pinned = threadTargetKey(th) !== currentKey;
              return (
                <button
                  key={th.id}
                  type="button"
                  role="tab"
                  aria-selected={th.id === activeThreadId}
                  aria-label={
                    pinned
                      ? t("Pinned chat about {anchor}: {title}", {
                          anchor: shownAnchorName,
                          title: th.title || t("Untitled thread"),
                        })
                      : undefined
                  }
                  className={`thread-chip${th.id === activeThreadId ? " is-active" : ""}${
                    pinned ? " thread-chip--pinned" : ""
                  }`}
                  onClick={() => selectThread(th)}
                  disabled={busy}
                  title={
                    pinned
                      ? t("About {anchor} · {title} · updated {time}", {
                          anchor: shownAnchorName,
                          title: th.title || t("Untitled thread"),
                          time: formatRelativeTime(th.updatedAt),
                        })
                      : t("{title} · updated {time}", {
                          title: th.title || t("Untitled thread"),
                          time: formatRelativeTime(th.updatedAt),
                        })
                  }
                >
                  {pinned ? <Pin size={10} aria-hidden="true" /> : null}
                  {truncate(th.title || t("Untitled thread"), pinned ? 20 : 24)}
                </button>
              );
            })}
            <button
              type="button"
              className={`thread-chip thread-chip--new${activeThreadId === null ? " is-active" : ""}`}
              onClick={() => startNewChat({ clearInput: true })}
              disabled={busy}
              title={t("Start a new question thread")}
            >
              <Plus size={11} /> {t("New")}
            </button>
          </div>
          {activeThreadId ? (
            <div className="thread-actions">
              {confirmDelete ? (
                <span className="thread-confirm">
                  {t("Delete thread?")}
                  <button
                    type="button"
                    className="link-btn link-btn--danger"
                    onClick={() => void deleteActiveThread()}
                    disabled={deleting}
                  >
                    {deleting ? t("Deleting…") : t("Yes, delete")}
                  </button>
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => setConfirmDelete(false)}
                    disabled={deleting}
                  >
                    {t("Cancel")}
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className="icon-btn icon-btn--sm"
                  title={t("Delete this thread")}
                  aria-label={t("Delete this thread")}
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
          <AlertTriangle size={13} /> {t("Couldn’t delete thread: {error}", { error: deleteError })}
        </div>
      ) : null}

      {showContextBar ? (
        <div className="ask-context-bar" aria-label={t("Chat context")}>
          <div className="ask-context-row">
            <div className="ask-context-text">
              <span className="ask-context-item">
                {t("Continuing chat about")}{" "}
                <strong className="ask-context-name" title={shownAnchorName}>
                  {shownAnchorName}
                </strong>
              </span>
              <span className="ask-context-sep" aria-hidden="true">
                ·
              </span>
              <span className="ask-context-item">
                {t("Now viewing")}{" "}
                <strong className="ask-context-name" title={currentDisplayName}>
                  {currentDisplayName}
                </strong>
              </span>
            </div>
            <button
              type="button"
              className="ask-new-chat"
              onClick={() => startNewChat()}
              disabled={busy}
              title={
                busy
                  ? t("Stop the current answer to start a new chat")
                  : t("Start a new chat anchored to {name}", { name: currentDisplayName })
              }
            >
              <Plus size={11} aria-hidden="true" />
              <span className="ask-new-chat-label">
                {t("New chat about")}{" "}
                <strong className="ask-context-name" title={currentDisplayName}>
                  {currentDisplayName}
                </strong>
              </span>
            </button>
          </div>
          <div className="ask-context-hint">
            {targetKind === "node" ? (
              <>
                {t("Your next message will include")}{" "}
                <strong className="ask-context-inline" title={currentDisplayName}>
                  {currentDisplayName}
                </strong>{" "}
                {t("as context.")}
              </>
            ) : (
              <>
                {t("The chat stays about")}{" "}
                <strong className="ask-context-inline" title={shownAnchorName}>
                  {shownAnchorName}
                </strong>{" "}
                {t("— folders aren’t added as context.")}
              </>
            )}
          </div>
        </div>
      ) : null}

      <div className="ask-messages" ref={messagesBoxRef}>
        {threadsLoading && !conversationActive ? (
          <div className="ask-state">
            <LoaderCircle size={13} className="spin" /> {t("Loading conversations…")}
          </div>
        ) : null}

        {messagesError ? (
          <div className="inline-error ask-inline-error">
            <AlertTriangle size={13} /> {t("Couldn’t load thread: {error}", { error: messagesError })}
            <button
              type="button"
              className="link-btn"
              onClick={() => void loadThreadData(activeThreadId, false)}
            >
              {t("Retry")}
            </button>
          </div>
        ) : null}

        {messagesLoading && messages.length === 0 ? (
          <div className="ask-state">
            <LoaderCircle size={13} className="spin" /> {t("Loading thread…")}
          </div>
        ) : null}

        {!conversationActive && !threadsLoading && !threadsError && !messagesError ? (
          <div className="ask-empty">
            <div className="ask-empty-title">
              {visibleThreads.length > 0 ? t("Start a new question") : t("No questions yet")}
            </div>
            <p>
              {t("Ask about")} <strong title={currentDisplayName}>{currentDisplayName}</strong>{" "}
              {t("— how it works, why it exists, or what might break if you change it.")}
            </p>
            <p className="ask-empty-tip">
              {t("Tip: you can click other symbols while chatting — they’re added as context.")}
            </p>
          </div>
        ) : null}

        {messages.map((m) => (
          <MessageBubble
            key={m.id}
            message={m}
            agentLabel={m.role === "assistant" ? threadAgentLabel : t("You")}
            onNavigateCitation={onNavigateCitation}
          />
        ))}

        {streaming ? (
          <div className="msg msg--assistant msg--streaming" aria-live="polite">
            <div className="msg-head">
              <span className="msg-author">{nameFor(streaming.agentId)}</span>
              {streaming.running ? (
                <span className="stream-meta">
                  <LoaderCircle size={11} className="spin" />{" "}
                  {friendlyExplainStatus(streaming.status, t("Thinking…"), "ask")} · {elapsed}s
                </span>
              ) : null}
              {streaming.cancelled ? (
                <span className="stream-state">{t("Cancelled")}</span>
              ) : null}
              {streaming.error ? (
                <span className="stream-state stream-state--error">{t("Failed")}</span>
              ) : null}
            </div>
            {streaming.content ? (
              <div className="msg-body">
                <Markdown text={streaming.content} streaming={streaming.running} />
              </div>
            ) : streaming.running ? (
              <div className="ask-thinking-wrap">
                <div className="thinking" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </div>
                <p className="run-wait-hint">{explainWaitHint(elapsed)}</p>
              </div>
            ) : null}
            {streaming.error ? (
              <div className="stream-error" role="alert">
                <div className="stream-error-main">
                  <AlertTriangle size={13} />
                  <span className="stream-error-text">{streaming.error}</span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => send(streaming.question, { retry: true })}
                    disabled={!selectedAgent}
                  >
                    <RefreshCw size={12} /> {t("Retry")}
                  </button>
                </div>
                <p className="run-wait-hint">{explainRetryHint()}</p>
              </div>
            ) : null}
            {streaming.cancelled ? (
              <div className="stream-note">{t("Stopped — partial answer kept above.")}</div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="ask-composer-area" ref={composerAreaRef}>
        {quotes.length > 0 ? (
          <div className="ask-quotes" role="group" aria-label={t("Quoted text")}>
            <div className="ask-quotes-head">
              <span className="ask-quotes-label">
                <MessageSquareQuote size={12} aria-hidden="true" /> {t("Quoting")}
              </span>
              {quotes.length > 1 ? (
                <span className="ask-quotes-count">
                  {t("{n} quotes", { n: quotes.length })}
                </span>
              ) : null}
            </div>
            <div className="ask-quotes-list">
              {quotes.map((quote, i) => (
                <div key={`${i}-${quote}`} className="ask-quote-card">
                  <span className="ask-quote-text" title={quote}>
                    {quote}
                  </span>
                  <button
                    type="button"
                    className="icon-btn icon-btn--sm ask-quote-remove"
                    onClick={() => removeAskQuote(quotesKey, i)}
                    title={t("Remove quote")}
                    aria-label={t("Remove quote {n}", { n: i + 1 })}
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        <div className="ask-composer">
          <textarea
            ref={inputRef}
            className="ask-input"
            rows={2}
            placeholder={placeholder}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(ev) => {
              if (ev.key === "Enter" && !ev.shiftKey && !ev.nativeEvent.isComposing) {
                ev.preventDefault();
                if (!busy) send();
              }
            }}
            disabled={!selectedAgent}
            aria-label={t("Ask a follow-up question")}
          />
          <div className="ask-composer-row">
            <span className="ask-composer-hint">
              {busy
                ? t("Answering — Stop to cancel")
                : selectedAgent
                  ? t("Enter to send · Shift+Enter for a new line")
                  : t("No coding-agent CLI available")}
            </span>
            {busy ? (
              <button
                type="button"
                className="btn btn-ghost btn-sm ask-stop"
                onClick={cancelAsk}
                title={t("Cancel this answer")}
              >
                <Square size={10} /> {t("Stop")}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => send()}
                disabled={!selectedAgent || (!input.trim() && quotes.length === 0)}
                title={
                  !input.trim() && quotes.length > 0
                    ? t("Send with the default question")
                    : undefined
                }
              >
                <Send size={12} /> {t("Ask")}
              </button>
            )}
          </div>
        </div>
      </div>
      {!selectedAgent && !busy ? (
        <div className="ask-agent-note">
          {t("No coding-agent CLI found — install Claude Code, Codex, or opencode to enable Ask.")}
        </div>
      ) : null}
    </section>
  );
}
