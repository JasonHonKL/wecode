import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  Lightbulb,
  LoaderCircle,
  Play,
  RotateCcw,
  Sparkles,
  Trash2,
  XCircle,
} from "lucide-react";
import {
  clearLabDraft,
  customLabId,
  loadLabDraft,
  saveLabDraft,
  type CustomLearnModule,
  type LabStatus,
} from "../../lib/learnProgress";
import {
  runLabChecks,
  type LabCheckResult,
  type LabRunOutcome,
} from "../../lib/learnRunner";
import { truncate } from "../../lib/format";
import { useI18n, type TranslateVars } from "../../i18n";
import { CodeEditor } from "./CodeEditor";
import { InlineText } from "./InlineText";

export interface CustomModuleDetailProps {
  module: CustomLearnModule;
  labStatus: LabStatus | undefined;
  lessonDone: boolean;
  onBack: () => void;
  onEditLab: (labId: string) => void;
  onPassedLab: (labId: string) => void;
  onToggleLessonDone: () => void;
  onDelete: () => void;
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

export function CustomModuleDetail({
  module,
  labStatus,
  lessonDone,
  onBack,
  onEditLab,
  onPassedLab,
  onToggleLessonDone,
  onDelete,
}: CustomModuleDetailProps) {
  const { t } = useI18n();
  const lab = module.lab;
  const labId = customLabId(module.id);
  const [code, setCode] = useState<string>(() =>
    lab ? loadLabDraft(labId) ?? lab.starter : "",
  );
  const [revealedHints, setRevealedHints] = useState(0);
  const [showSolution, setShowSolution] = useState(false);
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<LabRunOutcome | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);
  const runSeqRef = useRef(0);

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
    saveLabDraft(labId, next);
    onEditLab(labId);
    invalidateRun();
    setOutcome((prev) => (prev ? null : prev));
  };

  const resetToTodo = () => {
    if (!lab) return;
    setCode(lab.starter);
    clearLabDraft(labId);
    invalidateRun();
    setOutcome(null);
  };

  const revealHint = () => {
    if (!lab) return;
    setRevealedHints((n) => Math.min(lab.hints.length, n + 1));
  };

  const runChecks = async () => {
    if (!lab || running) return;
    onEditLab(labId);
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
      onPassedLab(labId);
    }
  };

  const passed = lab ? labStatus === "passed" : lessonDone;
  const inProgress = lab ? labStatus === "in_progress" : false;
  const statusLabel = passed ? t("Done ✓") : inProgress ? t("In progress") : t("Not started");
  const statusClass = passed ? " is-passed" : inProgress ? " is-progress" : "";

  const allPass =
    outcome !== null &&
    !outcome.timedOut &&
    !outcome.startError &&
    outcome.results.length === (lab?.tests.length ?? 0) &&
    outcome.results.every((check) => check.pass);
  const passCount = outcome ? outcome.results.filter((check) => check.pass).length : 0;

  let resultsNode: ReactNode = null;
  if (outcome && lab) {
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
            <button type="button" className="btn btn-ghost btn-sm" onClick={onBack}>
              {t("Back to map")}
            </button>
          </div>
          <div className="learn-success-next">{t("Lesson complete ✓ — revisit it any time.")}</div>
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
                    <span className="learn-result-name">{test ? test.name : result.name}</span>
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
    <div className="learn-detail learn-custom">
      <div className="learn-custom-top">
        <button type="button" className="learn-back" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" /> {t("Back to map")}
        </button>
        {confirmDelete ? (
          <span className="learn-custom-confirm" role="group" aria-label={t("Remove this lesson?")}>
            <span>{t("Remove this lesson?")}</span>
            <button type="button" className="btn btn-danger-ghost btn-sm" onClick={onDelete}>
              {t("Remove")}
            </button>
            <button
              type="button"
              className="btn btn-quiet btn-sm"
              onClick={() => setConfirmDelete(false)}
            >
              {t("Cancel")}
            </button>
          </span>
        ) : (
          <button
            type="button"
            className="btn btn-quiet btn-sm learn-custom-delete"
            onClick={() => setConfirmDelete(true)}
          >
            <Trash2 size={12} aria-hidden="true" /> {t("Remove")}
          </button>
        )}
      </div>

      <div className="learn-detail-head">
        <span className="learn-custom-badge">
          <Sparkles size={11} aria-hidden="true" /> {t("Agent-made lesson")}
        </span>
        <h1 className="learn-detail-title">{module.title}</h1>
        {module.goal ? <p className="learn-detail-goal">{module.goal}</p> : null}
        <div className="learn-detail-meta">
          <span className={`learn-status${statusClass}`}>
            {passed ? <Check size={12} aria-hidden="true" /> : null}
            {statusLabel}
          </span>
          <span className="dot-sep" aria-hidden="true">
            ·
          </span>
          <span>{t("~{n} min", { n: module.minutes })}</span>
          {module.steps.length > 0 ? (
            <>
              <span className="dot-sep" aria-hidden="true">
                ·
              </span>
              <span>
                {module.steps.length === 1
                  ? t("1 step")
                  : t("{n} steps", { n: module.steps.length })}
              </span>
            </>
          ) : null}
        </div>
      </div>

      {module.steps.length > 0 ? (
        <ol className="learn-step-cards">
          {module.steps.map((step, index) => (
            <li
              key={index}
              className="learn-step-card"
              style={{ "--i": index } as CSSProperties}
            >
              <span className="learn-step-card-num" aria-hidden="true">
                {index + 1}
              </span>
              <div className="learn-step-card-body">
                {step.heading ? (
                  <h3 className="learn-step-card-heading">
                    <InlineText text={step.heading} />
                  </h3>
                ) : null}
                {step.body ? (
                  <p className="learn-step-card-text">
                    <InlineText text={step.body} />
                  </p>
                ) : null}
              </div>
            </li>
          ))}
        </ol>
      ) : null}

      {lab ? (
        <>
          {lab.intro ? (
            <div className="learn-prose learn-custom-lab-intro">
              <p>
                <InlineText text={lab.intro} />
              </p>
            </div>
          ) : null}

          <section className="learn-editor-card" aria-label={t("Your code")}>
            <div className="learn-editor-head">
              <div className="section-label">{t("Your code")}</div>
              <div className="learn-editor-tools">
                <button type="button" className="btn btn-quiet btn-sm" onClick={resetToTodo}>
                  <RotateCcw size={12} aria-hidden="true" /> {t("Reset to TODO")}
                </button>
                {lab.hints.length > 0 ? (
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
                ) : null}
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
                      <InlineText text={hint} />
                    </span>
                  </p>
                ))}
              </div>
            ) : null}

            <CodeEditor
              value={code}
              onChange={handleCodeChange}
              onRun={() => void runChecks()}
              ariaLabel={t("Your code editor")}
              fileName={`${lab.fnName}.js`}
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
              <span className="learn-editor-hint learn-editor-kbd">
                {t("Tab indents · {key}+Enter runs", { key: "⌘/Ctrl" })}
              </span>
            </div>

            {showSolution ? (
              <div className="learn-solution">
                <div className="learn-solution-head">
                  {t("Reference solution — compare after your attempt, and try the hints first.")}
                </div>
                <CodeEditor
                  value={lab.solution}
                  readOnly
                  ariaLabel={t("Reference solution")}
                  className="is-solution"
                />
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
                  <div className="learn-test-name">{test.name}</div>
                  <div className="learn-test-line">
                    {lab.fnName}({test.args.map(formatValue).join(", ")}) →{" "}
                    {formatValue(test.expected)}
                  </div>
                </div>
              ))}
            </div>
          </details>

          <div className="learn-detail-foot">
            {passed ? (
              <>
                <span className="learn-step-done-note">
                  <Check size={13} aria-hidden="true" /> {t("Done ✓")}
                </span>
                <button type="button" className="btn btn-ghost btn-sm" onClick={onBack}>
                  {t("Back to map")}
                </button>
                <span className="learn-foot-hint">
                  {t("Completed ✓ — edit and re-run any time.")}
                </span>
              </>
            ) : (
              <span className="learn-foot-hint">
                {t("Pass all checks to finish this lab — or come back tomorrow.")}
              </span>
            )}
          </div>
        </>
      ) : (
        <div className="learn-detail-foot">
          {lessonDone ? (
            <>
              <span className="learn-step-done-note">
                <Check size={13} aria-hidden="true" /> {t("Done ✓")}
              </span>
              <button type="button" className="btn btn-quiet btn-sm" onClick={onToggleLessonDone}>
                {t("Mark as not done")}
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={onBack}>
                {t("Back to map")}
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn btn-primary btn-lg" onClick={onToggleLessonDone}>
                {t("Mark lesson done")}
              </button>
              <span className="learn-foot-hint">
                {t("Read the steps above, then mark this lesson done.")}
              </span>
            </>
          )}
        </div>
      )}
    </div>
  );
}
