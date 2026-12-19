import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { AlertTriangle, LoaderCircle, Sparkles, X } from "lucide-react";
import {
  cancelLearnModule,
  detectAgents,
  generateLearnModule,
  onLearnEvent,
} from "../../lib/ipc";
import { getModelForAgent, getSettingsSnapshot, getUiLanguage } from "../../lib/appSettings";
import { errMsg, genRequestId } from "../../lib/format";
import type {
  AgentInfo,
  LearnEvent,
  LearnLabSpec,
  LearnLabTest,
  LearnModule,
} from "../../types/wire";
import { useI18n } from "../../i18n";
import type { CustomLearnModule } from "../../lib/learnProgress";

export interface ExtendComposerProps {
  open: boolean;
  existingTitles: string[];
  /** App-level hint: whether any coding-agent CLI is installed. */
  anyAgent: boolean;
  onClose: () => void;
  onCreated: (module: CustomLearnModule) => void;
}

const SUGGESTIONS = [
  "Teach me the graph data model",
  "How does the review flow compute changed symbols?",
  "Make a lab about parsing a unified diff line",
  "Make a lab about matching paths against rules",
];

function pickAgent(agents: AgentInfo[]): AgentInfo | null {
  const installed = agents.filter((agent) => agent.installed);
  if (installed.length === 0) return null;
  const preferred = getSettingsSnapshot()?.defaultAgent;
  return installed.find((agent) => agent.id === preferred) ?? installed[0];
}

function normalizeModule(
  raw: LearnModule | null | undefined,
  topic: string,
  fallbackTitle: string,
): Omit<CustomLearnModule, "id" | "createdAt"> | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as unknown as Record<string, unknown>;
  const title = typeof r.title === "string" && r.title.trim() ? r.title.trim().slice(0, 160) : topic;
  const goal = typeof r.goal === "string" && r.goal.trim() ? r.goal.trim().slice(0, 400) : "";
  const rawMinutes = typeof r.minutes === "number" && Number.isFinite(r.minutes) ? r.minutes : 5;
  const minutes = Math.min(240, Math.max(1, Math.round(rawMinutes)));
  const steps = Array.isArray(r.steps)
    ? r.steps
        .slice(0, 12)
        .map((step) => {
          const s = (step && typeof step === "object" ? step : {}) as Record<string, unknown>;
          return {
            heading: typeof s.heading === "string" ? s.heading.trim().slice(0, 200) : "",
            body: typeof s.body === "string" ? s.body.trim().slice(0, 1500) : "",
          };
        })
        .filter((step) => step.heading || step.body)
    : [];

  let lab: LearnLabSpec | null = null;
  if (r.lab && typeof r.lab === "object") {
    const l = r.lab as Record<string, unknown>;
    const fnName = typeof l.fnName === "string" ? l.fnName.trim() : "";
    const fnOk = /^[A-Za-z_$][\w$]*$/.test(fnName);
    const starter = typeof l.starter === "string" ? l.starter : "";
    const solution = typeof l.solution === "string" ? l.solution : "";
    const tests: LearnLabTest[] = Array.isArray(l.tests)
      ? l.tests
          .filter((test): test is Record<string, unknown> => Boolean(test && typeof test === "object"))
          .map((test) => ({
            name: typeof test.name === "string" ? test.name.trim().slice(0, 200) : "",
            args: Array.isArray(test.args) ? test.args : [],
            expected: test.expected,
          }))
          .filter((test) => test.name.length > 0)
          .slice(0, 24)
      : [];
    if (fnOk && starter.trim() && tests.length > 0) {
      lab = {
        title:
          typeof l.title === "string" && l.title.trim()
            ? l.title.trim().slice(0, 160)
            : fallbackTitle,
        fnName,
        intro: typeof l.intro === "string" ? l.intro.trim().slice(0, 1200) : "",
        starter,
        tests,
        hints: Array.isArray(l.hints)
          ? l.hints
              .filter((hint): hint is string => typeof hint === "string")
              .slice(0, 8)
              .map((hint) => hint.slice(0, 800))
          : [],
        solution: solution.trim() ? solution : starter,
      };
    }
  }

  if (!title && steps.length === 0 && !lab) return null;
  return { title, goal, minutes, steps, lab };
}

export function ExtendComposer({
  open,
  existingTitles,
  anyAgent,
  onClose,
  onCreated,
}: ExtendComposerProps) {
  const { t } = useI18n();
  const [agents, setAgents] = useState<AgentInfo[] | null>(null);
  const [topic, setTopic] = useState("");
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusText, setStatusText] = useState("");
  const [chunkChars, setChunkChars] = useState(0);
  const [elapsed, setElapsed] = useState(0);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const activeReqRef = useRef<string | null>(null);
  const unlistenRef = useRef<(() => void) | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const resolvedAgent = useMemo(() => (agents ? pickAgent(agents) : null), [agents]);
  const model = resolvedAgent ? getModelForAgent(resolvedAgent.id) : null;
  const existingKey = existingTitles.join("\u0001");

  const cleanupListener = () => {
    if (unlistenRef.current) {
      try {
        unlistenRef.current();
      } catch {
        // ignore
      }
      unlistenRef.current = null;
    }
  };

  const cancelInFlight = () => {
    const rid = activeReqRef.current;
    activeReqRef.current = null;
    cleanupListener();
    if (rid) {
      void cancelLearnModule(rid).catch(() => {});
    }
    setGenerating(false);
  };

  // Detect available agents whenever the modal opens; focus the topic field.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setError(null);
    setStatusText("");
    setChunkChars(0);
    setElapsed(0);
    setAgents(null);
    detectAgents()
      .then((list) => {
        if (!cancelled) setAgents(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (!cancelled) setAgents([]);
      });
    const focusTimer = window.setTimeout(() => textareaRef.current?.focus(), 50);
    return () => {
      cancelled = true;
      window.clearTimeout(focusTimer);
    };
  }, [open]);

  // Cancel any in-flight generation when the modal closes or unmounts.
  useEffect(() => {
    if (!open) {
      cancelInFlight();
      setGenerating(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    return () => {
      const rid = activeReqRef.current;
      activeReqRef.current = null;
      if (unlistenRef.current) {
        try {
          unlistenRef.current();
        } catch {
          // ignore
        }
        unlistenRef.current = null;
      }
      if (rid) void cancelLearnModule(rid).catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (!generating) return;
    const timer = window.setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => window.clearInterval(timer);
  }, [generating]);

  const handleClose = () => {
    cancelInFlight();
    cleanupListener();
    onCloseRef.current();
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        handleClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;

  const generate = async () => {
    const cleanTopic = topic.trim();
    if (!cleanTopic || generating || !resolvedAgent) return;
    if (activeReqRef.current) {
      void cancelLearnModule(activeReqRef.current).catch(() => {});
    }
    cleanupListener();
    const requestId = genRequestId();
    activeReqRef.current = requestId;
    const agent = resolvedAgent;
    setError(null);
    setStatusText("");
    setChunkChars(0);
    setElapsed(0);
    setGenerating(true);

    onLearnEvent((event: LearnEvent) => {
      if (activeReqRef.current !== requestId || !event || event.requestId !== requestId) return;
      if (event.type === "status") {
        const msg = (event.message ?? "").replace(/\s+/g, " ").trim();
        if (msg && !msg.startsWith("{") && !msg.startsWith("[")) {
          setStatusText(msg.slice(0, 110));
        }
      } else if (event.type === "chunk") {
        const delta = event.delta ?? event.message ?? "";
        if (delta) setChunkChars((count) => count + delta.length);
      }
    })
      .then((unlisten) => {
        if (activeReqRef.current === requestId) {
          unlistenRef.current = unlisten;
        } else {
          try {
            unlisten();
          } catch {
            // ignore
          }
        }
      })
      .catch(() => {
        // Events unavailable — the final module still resolves via the promise.
      });

    try {
      const rawModule = await generateLearnModule({
        requestId,
        topic: cleanTopic,
        existingTitles: existingKey ? existingKey.split("\u0001") : [],
        agent: agent.id,
        model: getModelForAgent(agent.id) ?? null,
        language: getUiLanguage(),
      });
      if (activeReqRef.current !== requestId) return;
      activeReqRef.current = null;
      cleanupListener();
      setGenerating(false);
      const normalized = normalizeModule(rawModule, cleanTopic, cleanTopic);
      if (!normalized) {
        setError(t("The agent returned an empty lesson. Try again with a different topic."));
        return;
      }
      const id = `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      setTopic("");
      onCreated({ ...normalized, id, createdAt: Date.now() });
    } catch (e) {
      if (activeReqRef.current !== requestId) return;
      activeReqRef.current = null;
      cleanupListener();
      setGenerating(false);
      const message = errMsg(e).replace(/\s+/g, " ").trim();
      if (/cancel/i.test(message)) return;
      setError(t("Couldn’t generate a lesson: {error}", { error: message }));
    }
  };

  const onDialogKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    const root = dialogRef.current;
    if (!root) return;
    const focusables = Array.from(
      root.querySelectorAll<HTMLElement>(
        'button:not(:disabled), textarea:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const activity =
    statusText ||
    (chunkChars > 0
      ? t("Writing… {n} chars", { n: chunkChars })
      : t("Thinking…"));
  const noAgent = agents !== null && !resolvedAgent;
  const detecting = agents === null;

  return (
    <div
      className="learn-modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) handleClose();
      }}
    >
      <div
        className="learn-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="learn-extend-title"
        ref={dialogRef}
        onKeyDown={onDialogKeyDown}
      >
        <div className="learn-modal-head">
          <div className="learn-modal-head-text">
            <div className="eyebrow">
              <Sparkles size={11} aria-hidden="true" /> {t("Extend with agent")}
            </div>
            <h2 className="learn-modal-title" id="learn-extend-title">
              {t("Extend your learning with an agent")}
            </h2>
            <p className="learn-modal-sub">
              {t(
                "Describe what you want to learn — the agent writes a short lesson and, when it fits, a small TODO lab you can run right here.",
              )}
            </p>
          </div>
          <button
            type="button"
            className="icon-btn learn-modal-close"
            onClick={handleClose}
            aria-label={t("Close")}
            title={t("Close")}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="learn-modal-agent">
          {detecting ? (
            <span className="learn-modal-agent-chip">
              <LoaderCircle size={11} className="spin" aria-hidden="true" /> {t("Checking agents…")}
            </span>
          ) : resolvedAgent ? (
            <span className="learn-modal-agent-chip" title={resolvedAgent.path ?? undefined}>
              <span className="learn-modal-dot" aria-hidden="true" />
              {resolvedAgent.name}
              {model ? ` · ${model}` : ` · ${t("default model")}`}
            </span>
          ) : (
            <span className="learn-modal-agent-chip is-off">{t("No agent available")}</span>
          )}
        </div>

        {noAgent || (!anyAgent && agents !== null && !resolvedAgent) ? (
          <p className="learn-note learn-modal-note">
            {t("No coding-agent CLI found — install Claude Code, Codex, or opencode.")}
          </p>
        ) : null}

        <label className="learn-modal-label" htmlFor="learn-extend-topic">
          {t("What do you want to learn?")}
        </label>
        <textarea
          id="learn-extend-topic"
          ref={textareaRef}
          className="learn-modal-textarea"
          value={topic}
          onChange={(event) => setTopic(event.target.value)}
          placeholder={t("e.g. How does the review flow decide what changed?")}
          rows={3}
          disabled={generating}
          maxLength={400}
        />

        <div className="learn-modal-chips" role="group" aria-label={t("Suggestions")}>
          {SUGGESTIONS.map((suggestion) => (
            <button
              key={suggestion}
              type="button"
              className="learn-hub-chip learn-modal-chip"
              onClick={() => {
                setTopic(t(suggestion));
                textareaRef.current?.focus();
              }}
              disabled={generating}
            >
              {t(suggestion)}
            </button>
          ))}
        </div>

        {generating ? (
          <div className="learn-modal-progress" role="status" aria-live="polite">
            <div className="learn-thinking">
              <span className="learn-thinking-dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              <span className="learn-thinking-text">{activity}</span>
              <span className="learn-thinking-time">{t("{n}s", { n: elapsed })}</span>
            </div>
            <div className="learn-thinking-bar" aria-hidden="true">
              <span />
            </div>
          </div>
        ) : null}

        {error ? (
          <div className="banner banner--error learn-modal-error" role="alert">
            <AlertTriangle size={14} aria-hidden="true" />
            <span className="banner-grow">{error}</span>
            <button type="button" className="link-btn" onClick={() => void generate()}>
              {t("Retry")}
            </button>
          </div>
        ) : null}

        <div className="learn-modal-actions">
          {generating ? (
            <button type="button" className="btn btn-ghost" onClick={cancelInFlight}>
              {t("Cancel")}
            </button>
          ) : (
            <button type="button" className="btn btn-quiet" onClick={handleClose}>
              {t("Cancel")}
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void generate()}
            disabled={generating || !topic.trim() || !resolvedAgent}
          >
            {generating ? (
              <LoaderCircle size={13} className="spin" aria-hidden="true" />
            ) : (
              <Sparkles size={13} aria-hidden="true" />
            )}
            {generating ? t("Generating…") : t("Generate lesson")}
          </button>
        </div>
      </div>
    </div>
  );
}
