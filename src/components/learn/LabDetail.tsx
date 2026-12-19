import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Eye,
  EyeOff,
  Lightbulb,
  LoaderCircle,
  Play,
  RotateCcw,
  XCircle,
} from "lucide-react";
import type { LearnLab } from "../../lib/learnLabs";
import {
  clearLabDraft,
  loadLabDraft,
  saveLabDraft,
  type LabStatus,
} from "../../lib/learnProgress";
import {
  runLabChecks,
  type LabCheckResult,
  type LabRunOutcome,
} from "../../lib/learnRunner";
import { truncate } from "../../lib/format";
import { useI18n, type TranslateVars } from "../../i18n";
import { InlineText } from "./InlineText";

export interface LabDetailProps {
  lab: LearnLab;
  nextLab: LearnLab | null;
  status: LabStatus | undefined;
  onBack: () => void;
  onOpenLab: (id: string) => void;
  /** Called whenever the learner edits code (marks the lab as in progress). */
  onEdit: (labId: string) => void;
  /** Called when every test passes (marks the lab as completed). */
  onPassed: (labId: string) => void;
}

function formatValue(value: unknown): string {
  if (typeof value === "undefined") return "undefined";
  try {
    const text = JSON.stringify(value);
    return typeof text === "undefined" ? String(value) : text;
  } catch {
    return String(value);
  }
}

function FailureDetail({
  result,
  fnName,
  t,
}: {
  result: LabCheckResult;
  fnName: string;
  t: (key: string, vars?: TranslateVars) => string;
}) {
  switch (result.errorKind) {
    case "missing":
      return (
        <>
          {t("Function {name} is not defined — keep the original function name.", {
            name: fnName,
          })}
        </>
      );
    case "syntax":
      return (
        <>
          {t("Syntax error")}:{" "}
          <code className="learn-mono">{truncate(result.error ?? "", 180)}</code>
        </>
      );
    case "throw":
      return (
        <>
          {t("Runtime error")}:{" "}
          <code className="learn-mono">{truncate(result.error ?? "", 180)}</code>
        </>
      );
    case "mismatch":
      return (
        <>
          {t("Expected")}{" "}
          <code className="learn-mono">{truncate(result.expected ?? "undefined", 110)}</code>
          {" · "}
          {t("got")}{" "}
          <code className="learn-mono">{truncate(result.actual ?? "undefined", 110)}</code>
        </>
      );
    default:
      return <>{truncate(result.error ?? "", 200)}</>;
  }
}

export function LabDetail({
  lab,
  nextLab,
  status,
  onBack,
  onOpenLab,
  onEdit,
  onPassed,
}: LabDetailProps) {
  const { t } = useI18n();
  const [code, setCode] = useState<string>(() => loadLabDraft(lab.id) ?? lab.starter);
  const [revealedHints, setRevealedHints] = useState(0);
  const [showSolution, setShowSolution] = useState(false);
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<LabRunOutcome | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const runSeqRef = useRef(0);

  // Abort any in-flight run when leaving this lab / unmounting.
  useEffect(() => {
    return () => {
      runSeqRef.current += 1;
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, []);

  const invalidateRun = () => {
    runSeqRef.current += 1;
    if (controllerRef.current) {
      controllerRef.current.abort();
      controllerRef.current = null;
    }
    setRunning(false);
  };

  const handleCodeChange = (next: string) => {
    setCode(next);
    saveLabDraft(lab.id, next);
    onEdit(lab.id);
    invalidateRun();
    setOutcome((prev) => (prev ? null : prev));
  };

  const resetToTodo = () => {
    setCode(lab.starter);
    clearLabDraft(lab.id);
    invalidateRun();
    setOutcome(null);
  };

  const revealHint = () => {
    setRevealedHints((n) => Math.min(lab.hints.length, n + 1));
  };

  const runChecks = async () => {
    if (running) return;
    onEdit(lab.id);
    runSeqRef.current += 1;
    const seq = runSeqRef.current;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setRunning(true);
    setOutcome(null);
    const result = await runLabChecks({
      code,
      fnName: lab.fnName,
      tests: lab.tests.map((test) => ({
        name: test.name,
        args: test.args,
        expected: test.expected,
      })),
      signal: controller.signal,
    });
    if (seq !== runSeqRef.current) return;
    if (result.aborted) {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        setRunning(false);
      }
      return;
    }
    if (controllerRef.current === controller) controllerRef.current = null;
    setRunning(false);
    setOutcome(result);
    if (
      !result.timedOut &&
      !result.startError &&
      result.results.length === lab.tests.length &&
      result.results.every((check) => check.pass)
    ) {
      onPassed(lab.id);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Tab" && !event.shiftKey) {
      event.preventDefault();
      const target = event.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const next = `${code.slice(0, start)}  ${code.slice(end)}`;
      handleCodeChange(next);
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        const pos = start + 2;
        el.setSelectionRange(pos, pos);
      });
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void runChecks();
    }
  };

  const statusLabel =
    status === "passed"
      ? t("Completed ✓")
      : status === "in_progress"
        ? t("In progress")
        : t("Not started");
  const statusClass =
    status === "passed" ? " is-passed" : status === "in_progress" ? " is-progress" : "";

  const allPass =
    outcome !== null &&
    !outcome.timedOut &&
    !outcome.startError &&
    outcome.results.length === lab.tests.length &&
    outcome.results.every((check) => check.pass);
  const passCount = outcome ? outcome.results.filter((check) => check.pass).length : 0;

  let resultsNode: ReactNode = null;
  if (outcome) {
    if (outcome.timedOut) {
      resultsNode = (
        <div className="banner banner--error learn-run-error" role="alert">
          <AlertTriangle size={14} aria-hidden="true" />
          <span className="banner-grow">{t("Timed out — check for an infinite loop.")}</span>
        </div>
      );
    } else if (outcome.startError) {
      resultsNode = (
        <div className="banner banner--error learn-run-error" role="alert">
          <AlertTriangle size={14} aria-hidden="true" />
          <span className="banner-grow">
            {t("Couldn’t start the lab runner: {error}", { error: t(outcome.startError) })}
          </span>
        </div>
      );
    } else if (allPass) {
      resultsNode = (
        <div className="learn-success" role="status">
          <div className="learn-success-row">
            <div className="learn-success-main">
              <CheckCircle2 size={17} aria-hidden="true" />
              <span>{t("All {n} tests pass — lab complete ✓", { n: outcome.results.length })}</span>
            </div>
            {nextLab ? (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => onOpenLab(nextLab.id)}
              >
                {t("Next lab →")}
              </button>
            ) : (
              <button type="button" className="btn btn-ghost" onClick={onBack}>
                {t("All exercises")} <ArrowRight size={13} aria-hidden="true" />
              </button>
            )}
          </div>
          <div className="learn-success-next">
            {nextLab
              ? t("Up next: {title}", { title: t(nextLab.title) })
              : t("That was the last lab — nicely done.")}
          </div>
        </div>
      );
    } else {
      resultsNode = (
        <>
          <div className="learn-results-summary">
            {t("{passed} of {total} tests pass", {
              passed: passCount,
              total: outcome.results.length,
            })}
          </div>
          <div className="learn-result-list">
            {outcome.results.map((result, index) => {
              const test = lab.tests[index];
              return (
                <div
                  key={index}
                  className={`learn-result-row${result.pass ? " is-pass" : " is-fail"}`}
                >
                  {result.pass ? (
                    <CheckCircle2
                      size={14}
                      className="learn-result-icon is-pass"
                      aria-hidden="true"
                    />
                  ) : (
                    <XCircle size={14} className="learn-result-icon is-fail" aria-hidden="true" />
                  )}
                  <div className="learn-result-body">
                    <span className="learn-result-name">
                      {test ? t(test.name) : result.name}
                    </span>
                    {!result.pass ? (
                      <span className="learn-result-detail">
                        <FailureDetail result={result} fnName={lab.fnName} t={t} />
                      </span>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </>
      );
    }
  }

  return (
    <div className="learn-lab">
      <button type="button" className="learn-back" onClick={onBack}>
        <ArrowLeft size={14} aria-hidden="true" /> {t("All exercises")}
      </button>

      <div className="learn-lab-head">
        <div className="eyebrow">{t("Coding lab")}</div>
        <h1 className="learn-lab-head-title">{t(lab.title)}</h1>
        <div className="learn-lab-meta-row">
          <span className={`learn-status${statusClass}`}>{statusLabel}</span>
          <span className="dot-sep" aria-hidden="true">
            ·
          </span>
          <span>{t("~{n} min", { n: lab.minutes })}</span>
          <span className="dot-sep" aria-hidden="true">
            ·
          </span>
          <span>{t(lab.difficulty)}</span>
        </div>
      </div>

      <div className="learn-prose">
        {lab.intro.split("\n\n").map((paragraph, index) => (
          <p key={index}>
            <InlineText text={t(paragraph)} />
          </p>
        ))}
      </div>

      <section className="learn-editor-card" aria-label={t("Your code")}>
        <div className="learn-editor-head">
          <div className="section-label">{t("Your code")}</div>
          <div className="learn-editor-tools">
            <button type="button" className="btn btn-quiet btn-sm" onClick={resetToTodo}>
              <RotateCcw size={12} aria-hidden="true" /> {t("Reset to TODO")}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={revealHint}
              disabled={revealedHints >= lab.hints.length}
            >
              <Lightbulb size={12} aria-hidden="true" />{" "}
              {revealedHints >= lab.hints.length
                ? t("All hints shown")
                : t("Show hint ({next}/{total})", {
                    next: revealedHints + 1,
                    total: lab.hints.length,
                  })}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setShowSolution((open) => !open)}
              aria-expanded={showSolution}
            >
              {showSolution ? (
                <EyeOff size={12} aria-hidden="true" />
              ) : (
                <Eye size={12} aria-hidden="true" />
              )}{" "}
              {showSolution ? t("Hide solution") : t("Show solution")}
            </button>
          </div>
        </div>

        {revealedHints > 0 ? (
          <div className="learn-hints" role="region" aria-label={t("Hints")}>
            {lab.hints.slice(0, revealedHints).map((hint, index) => (
              <p key={index} className="learn-hint">
                <span className="learn-hint-num" aria-hidden="true">
                  {index + 1}.
                </span>
                <span>
                  <InlineText text={t(hint)} />
                </span>
              </p>
            ))}
          </div>
        ) : null}

        <textarea
          ref={textareaRef}
          className="learn-editor"
          value={code}
          onChange={(event) => handleCodeChange(event.target.value)}
          onKeyDown={handleKeyDown}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          wrap="off"
          rows={10}
          aria-label={t("Your code editor")}
        />

        <div className="learn-editor-foot">
          <button
            type="button"
            className="btn btn-primary btn-lg"
            onClick={() => void runChecks()}
            disabled={running}
          >
            {running ? (
              <LoaderCircle size={14} className="spin" aria-hidden="true" />
            ) : (
              <Play size={14} aria-hidden="true" />
            )}
            {running ? t("Running…") : t("Run checks")}
          </button>
          <span className="learn-editor-hint">
            {running
              ? t("Running {n} checks…", { n: lab.tests.length })
              : t("Runs in a sandbox — nothing in your project changes.")}
          </span>
        </div>

        {showSolution ? (
          <div className="learn-solution">
            <div className="learn-solution-head">
              {t("Reference solution — compare after your attempt, and try the hints first.")}
            </div>
            <pre
              className="learn-code-block"
              tabIndex={0}
              aria-label={t("Reference solution")}
            >
              <code>{lab.solution}</code>
            </pre>
          </div>
        ) : null}
      </section>

      {outcome ? (
        <div className="learn-results" aria-live="polite">
          {resultsNode}
        </div>
      ) : null}

      <details className="learn-tests">
        <summary>{t("What’s tested ({n})", { n: lab.tests.length })}</summary>
        <div className="learn-tests-list">
          {lab.tests.map((test, index) => (
            <div key={index} className="learn-test-item">
              <div className="learn-test-name">{t(test.name)}</div>
              <div className="learn-test-line">
                {lab.fnName}({test.args.map(formatValue).join(", ")}) → {formatValue(test.expected)}
              </div>
            </div>
          ))}
        </div>
      </details>
    </div>
  );
}
