import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  ExternalLink,
  GitPullRequest,
  Info,
  LoaderCircle,
  Minus,
  RefreshCw,
  ShieldCheck,
  Square,
  X,
  XCircle,
} from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { agentDisplayName, errMsg, genRequestId } from "../../lib/format";
import { getUiLanguage } from "../../lib/appSettings";
import { tCount, useI18n } from "../../i18n";
import {
  cancelExplain,
  commitAndPushWorktree,
  getReviewRules,
  runReviewChecks,
  validateReview,
} from "../../lib/ipc";
import {
  buildPrDescription,
  changeKindLabel,
  defaultCommitMessage,
  defaultPrTitle,
  shortHash,
} from "../../lib/prReview";
import {
  resultKindLabel,
  summarizeValidation,
  validationSummaryLine,
} from "../../lib/rules";
import type {
  AgentId,
  AgentInfo,
  ReviewRule,
  ReviewValidation,
  RuleResult,
  SymbolChange,
  WorktreeInfo,
  WorktreeSyncResult,
} from "../../types/wire";
import { KindGlyph } from "../KindGlyph";

interface ReviewCreatePrProps {
  worktree: WorktreeInfo;
  overview: { base: string; files: { path: string }[] };
  /** Effective base branch for this review comparison (defaults to overview.base). */
  baseBranch?: string | null;
  symbols: SymbolChange[];
  changeCounts: { added: number; modified: number; deleted: number };
  reviewedCount: number;
  reviewedTotal: number;
  agents: AgentInfo[];
  agentsError: string | null;
  selectedAgent: AgentId | null;
  model: string | null;
  onClose: () => void;
  onOpenRules: () => void;
  onDone: () => void;
}

type WizardStep = "summary" | "validate" | "create" | "done";

const STEP_ITEMS: { key: Exclude<WizardStep, "done">; num: string; label: string }[] = [
  { key: "summary", num: "1", label: "Summary" },
  { key: "validate", num: "2", label: "Validate" },
  { key: "create", num: "3", label: "Create PR" },
];

function RuleResultRow({ result }: { result: RuleResult }) {
  const hits = Array.isArray(result.hits) ? result.hits : [];
  const shown = hits.slice(0, 3);
  return (
    <li className={`review-wiz-rule is-${result.status}`}>
      <span className="review-wiz-rule-icon" aria-hidden="true">
        {result.status === "pass" ? (
          <Check size={14} />
        ) : result.status === "fail" ? (
          <XCircle size={14} />
        ) : result.status === "warn" ? (
          <AlertTriangle size={14} />
        ) : (
          <Minus size={14} />
        )}
      </span>
      <div className="review-wiz-rule-main">
        <div className="review-wiz-rule-title-line">
          <span className="review-wiz-rule-title">{result.title || result.id}</span>
          <span className="review-wiz-rule-kind">{resultKindLabel(result.kind)}</span>
        </div>
        {result.message ? <div className="review-wiz-rule-msg">{result.message}</div> : null}
        {shown.length > 0 ? (
          <ul className="review-wiz-hits">
            {shown.map((hit, i) => (
              <li
                key={i}
                className="review-wiz-hit"
                title={`${hit.file}:${hit.line} — ${hit.text}`}
              >
                <span className="review-wiz-hit-loc">
                  {hit.file}:{hit.line}
                </span>
                <span className="review-wiz-hit-text"> — {hit.text}</span>
              </li>
            ))}
            {hits.length > shown.length ? (
              <li className="review-wiz-hit-more">
                {tCount(
                  hits.length - shown.length,
                  "+{n} more hit",
                  "+{n} more hits",
                )}
              </li>
            ) : null}
          </ul>
        ) : null}
      </div>
    </li>
  );
}

/**
 * ADHD-friendly Create PR wizard: Summary → Validate (rules) → Create PR → Done.
 * Validation gates the PR step unless the user explicitly overrides failures.
 */
export function ReviewCreatePr({
  worktree,
  overview,
  baseBranch = null,
  symbols,
  changeCounts,
  reviewedCount,
  reviewedTotal,
  agents,
  agentsError,
  selectedAgent,
  model,
  onClose,
  onOpenRules,
  onDone,
}: ReviewCreatePrProps) {
  const { t } = useI18n();
  const branch = worktree.branch?.trim() || worktree.relativePath || "worktree";
  const effectiveBase = baseBranch?.trim() || overview.base || "main";
  const filesCount = overview.files.length;
  const symbolCount = symbols.length;
  const isDirty = worktree.dirtyFiles > 0;
  const dirtyCount = worktree.dirtyFiles;

  const [step, setStep] = useState<WizardStep>("summary");
  const stepNumber = step === "summary" ? 1 : step === "validate" ? 2 : step === "create" ? 3 : 4;

  // Rules (for estimating the count during validation + the empty-rules note)
  const [rules, setRules] = useState<ReviewRule[] | null>(null);
  useEffect(() => {
    let alive = true;
    getReviewRules()
      .then((res) => {
        if (!alive) return;
        setRules(Array.isArray(res?.rules) ? res.rules : []);
      })
      .catch(() => {
        if (alive) setRules(null);
      });
    return () => {
      alive = false;
    };
  }, []);
  const enabledRuleCount = useMemo(
    () => (rules ? rules.filter((r) => r.enabled).length : null),
    [rules],
  );

  // Validation state
  const [validation, setValidation] = useState<ReviewValidation | null>(null);
  const [validating, setValidating] = useState(false);
  const [validateError, setValidateError] = useState<string | null>(null);
  const [validateCancelled, setValidateCancelled] = useState(false);
  const [deterministicMode, setDeterministicMode] = useState(false);
  const [override, setOverride] = useState(false);
  const activeValidateRef = useRef<{ requestId: string; cancelled: boolean } | null>(null);
  const validateSeqRef = useRef(0);

  // Create form state
  const [commitMessage, setCommitMessage] = useState("");
  const [prTitle, setPrTitle] = useState("");
  const [prBody, setPrBody] = useState("");
  const [push, setPush] = useState(true);
  const [createPr, setCreatePr] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submittedPr, setSubmittedPr] = useState(false);
  const [result, setResult] = useState<WorktreeSyncResult | null>(null);
  const [openUrlError, setOpenUrlError] = useState<string | null>(null);

  const panelRef = useRef<HTMLDivElement | null>(null);

  // Focus the dialog on open and restore focus to the opener on close.
  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus({ preventScroll: true });
    return () => {
      if (prev && document.contains(prev)) {
        try {
          prev.focus({ preventScroll: true });
        } catch {
          // ignore focus restoration failures
        }
      }
    };
  }, []);

  // Cancel an in-flight validation when the modal unmounts.
  useEffect(
    () => () => {
      validateSeqRef.current += 1;
      const a = activeValidateRef.current;
      if (a) {
        a.cancelled = true;
        activeValidateRef.current = null;
        void cancelExplain(a.requestId).catch(() => {});
      }
    },
    [],
  );

  const agentLabel = selectedAgent
    ? agents.find((a) => a.id === selectedAgent)?.name || agentDisplayName(selectedAgent)
    : null;
  const prRequested = push && createPr;
  const counts = useMemo(() => summarizeValidation(validation?.results), [validation]);
  const blocked = Boolean(validation && (validation.passed === false || counts.failed > 0));
  const canProceed = Boolean(validation) && !validating && (!blocked || override);
  const noRulesEnabled =
    !validating &&
    (rules !== null
      ? rules.filter((r) => r.enabled).length === 0
      : validation !== null && validation.results.length === 0);

  const cancelActiveValidation = () => {
    validateSeqRef.current += 1;
    const a = activeValidateRef.current;
    if (a) {
      a.cancelled = true;
      activeValidateRef.current = null;
      void cancelExplain(a.requestId).catch(() => {});
    }
  };

  const beginValidateRun = (mode: "full" | "deterministic") => {
    if (mode === "full" && !selectedAgent) return;
    cancelActiveValidation();
    setOverride(false);
    setValidation(null);
    setValidateError(null);
    setValidateCancelled(false);
    setValidating(true);
    setDeterministicMode(mode === "deterministic");
    const seq = validateSeqRef.current;

    if (mode === "deterministic") {
      runReviewChecks(worktree.path, effectiveBase)
        .then((res) => {
          if (seq !== validateSeqRef.current) return;
          setValidation(res ?? null);
          setValidating(false);
        })
        .catch((e) => {
          if (seq !== validateSeqRef.current) return;
          setValidateError(errMsg(e));
          setValidating(false);
        });
      return;
    }

    if (!selectedAgent) return;
    const local = { requestId: genRequestId(), cancelled: false };
    activeValidateRef.current = local;
    validateReview({
      requestId: local.requestId,
      worktreePath: worktree.path,
      baseBranch: effectiveBase,
      agent: selectedAgent,
      model: model ?? null,
      language: getUiLanguage(),
    })
      .then((res) => {
        if (
          activeValidateRef.current !== local ||
          local.cancelled ||
          seq !== validateSeqRef.current
        ) {
          return;
        }
        activeValidateRef.current = null;
        setValidation(res ?? null);
        setValidating(false);
      })
      .catch((e) => {
        if (
          activeValidateRef.current !== local ||
          local.cancelled ||
          seq !== validateSeqRef.current
        ) {
          return;
        }
        activeValidateRef.current = null;
        setValidateError(errMsg(e));
        setValidating(false);
      });
  };

  // Base changes invalidate validation; re-run it when the Validate step is open.
  const prevBaseRef = useRef(effectiveBase);
  useEffect(() => {
    if (prevBaseRef.current === effectiveBase) return;
    prevBaseRef.current = effectiveBase;
    cancelActiveValidation();
    setValidation(null);
    setValidateError(null);
    setValidateCancelled(false);
    setOverride(false);
    setDeterministicMode(false);
    if (step === "validate") {
      if (selectedAgent) beginValidateRun("full");
      else beginValidateRun("deterministic");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveBase]);

  const enterValidateStep = () => {
    setStep("validate");
    setOverride(false);
    setValidation(null);
    setValidateError(null);
    setValidateCancelled(false);
    if (selectedAgent) {
      beginValidateRun("full");
    } else {
      cancelActiveValidation();
      setValidating(false);
      setDeterministicMode(false);
    }
  };

  const cancelCurrentValidation = () => {
    cancelActiveValidation();
    setValidating(false);
    setValidateCancelled(true);
    setValidation(null);
    setValidateError(null);
  };

  const goBackToSummary = () => {
    cancelActiveValidation();
    setValidating(false);
    setStep("summary");
  };

  const goToCreateStep = () => {
    if (!validation || !canProceed || validating) return;
    setCommitMessage(defaultCommitMessage(branch));
    setPrTitle(defaultPrTitle(branch));
    setPrBody(
      buildPrDescription({
        filesCount,
        symbols,
        counts: changeCounts,
        reviewedCount,
        reviewedTotal,
        results: validation.results,
        base: effectiveBase,
      }),
    );
    setPush(true);
    setCreatePr(true);
    setFormError(null);
    setOpenUrlError(null);
    setStep("create");
  };

  const actionLabel = isDirty
    ? push
      ? prRequested
        ? t("Commit, push & create PR")
        : t("Commit & push")
      : t("Commit changes")
    : prRequested
      ? t("Push & create PR")
      : push
        ? t("Push branch")
        : t("Commit changes");

  const handleSubmit = async () => {
    if (submitting) return;
    if (prRequested && !prTitle.trim()) {
      setFormError(t("Add a PR title"));
      return;
    }
    setFormError(null);
    setSubmitting(true);
    setOpenUrlError(null);
    setSubmittedPr(prRequested);
    try {
      const res = await commitAndPushWorktree({
        worktreePath: worktree.path,
        message: commitMessage.trim() || defaultCommitMessage(branch),
        push,
        createPr: prRequested,
        prTitle: prRequested ? prTitle.trim() || null : null,
        prBody: prRequested ? prBody.trim() || null : null,
      });
      setResult(res);
      setStep("done");
    } catch (e) {
      setFormError(errMsg(e));
    } finally {
      setSubmitting(false);
    }
  };

  const handleClose = () => {
    if (submitting) return;
    if (result) onDone();
    else onClose();
  };

  const onBackdropMouseDown = (ev: ReactMouseEvent<HTMLDivElement>) => {
    if (ev.target === ev.currentTarget) handleClose();
  };

  const onBackdropKeyDown = (ev: ReactKeyboardEvent<HTMLDivElement>) => {
    if (ev.key !== "Escape" || ev.defaultPrevented) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (!submitting) handleClose();
  };

  const handleOpenPr = async () => {
    const prUrl = result?.prUrl;
    if (!prUrl) return;
    try {
      await openUrl(prUrl);
      setOpenUrlError(null);
    } catch (e) {
      setOpenUrlError(errMsg(e));
    }
  };

  const prUrl = result?.prUrl ?? null;

  return (
    <div
      className="review-wiz-backdrop"
      role="presentation"
      onMouseDown={onBackdropMouseDown}
      onKeyDown={onBackdropKeyDown}
    >
      <div
        className="review-wiz"
        role="dialog"
        aria-modal="true"
        aria-labelledby="review-wiz-title"
        tabIndex={-1}
        ref={panelRef}
      >
        <header className="review-wiz-head">
          <div className="review-wiz-head-main">
            <div className="review-wiz-title-row">
              <GitPullRequest size={16} className="review-wiz-title-icon" aria-hidden="true" />
              <h2 id="review-wiz-title" className="review-wiz-title">
                {t("Create pull request")}
              </h2>
              <span className="review-wiz-branch" title={branch}>
                {branch}
              </span>
            </div>
            <div className="review-wiz-steps" aria-label={t("Create PR steps")}>
              {STEP_ITEMS.map((item, idx) => {
                const n = idx + 1;
                const state =
                  stepNumber === 4 || stepNumber > n
                    ? "done"
                    : stepNumber === n
                      ? "current"
                      : "todo";
                return (
                  <Fragment key={item.key}>
                    {idx > 0 ? (
                      <span className="review-wiz-step-sep" aria-hidden="true">
                        ·
                      </span>
                    ) : null}
                    <span
                      className={`review-wiz-step is-${state}`}
                      aria-current={state === "current" ? "step" : undefined}
                    >
                      <span className="review-wiz-step-num" aria-hidden="true">
                        {state === "done" ? <Check size={10} /> : item.num}
                      </span>
                      <span>{t(item.label)}</span>
                    </span>
                  </Fragment>
                );
              })}
            </div>
          </div>
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            onClick={handleClose}
            disabled={submitting}
            title={t("Close")}
            aria-label={t("Close create PR dialog")}
          >
            <X size={15} />
          </button>
        </header>

        <div className="review-wiz-body">
          {/* 1. Summary */}
          {step === "summary" ? (
            <div className="review-wiz-summary">
              <div className="review-wiz-card">
                <div className="review-wiz-branch-line">
                  <span className="review-wiz-compare">
                    <span className="review-wiz-side-label">{t("compare")}</span>
                    <span className="review-wiz-branch-name" title={branch}>
                      {branch}
                    </span>
                  </span>
                  <span className="review-worktree-head" title={`HEAD ${worktree.head}`}>
                    {shortHash(worktree.head)}
                  </span>
                  <ArrowRight size={13} className="review-wiz-arrow" aria-hidden="true" />
                  <span className="review-wiz-base" title={t("Base branch")}>
                    <span className="review-wiz-side-label">{t("base")}</span>{" "}
                    <strong>{effectiveBase}</strong>
                  </span>
                </div>
                <div className="review-wiz-count-line">
                  <span>
                    {tCount(filesCount, "{n} file changed", "{n} files changed")} ·{" "}
                    {tCount(symbolCount, "{n} symbol changed", "{n} symbols changed")}
                  </span>
                  <span className="dot-sep" aria-hidden="true">
                    ·
                  </span>
                  <span
                    className="review-change-counts"
                    title={t(
                      "{added} added · {modified} modified · {deleted} deleted symbols",
                      {
                        added: changeCounts.added,
                        modified: changeCounts.modified,
                        deleted: changeCounts.deleted,
                      },
                    )}
                  >
                    <span className="review-count-add">+{changeCounts.added}</span>
                    <span className="review-count-mod">~{changeCounts.modified}</span>
                    <span className="review-count-del">−{changeCounts.deleted}</span>
                  </span>
                </div>
                <div className="review-wiz-progress-line">
                  <span className="review-progress-label">
                    {t("{reviewed} of {total} reviewed", {
                      reviewed: reviewedCount,
                      total: reviewedTotal,
                    })}
                  </span>
                  <span className="review-wiz-hint">
                    {t("Optional — you can create the PR before reviewing everything.")}
                  </span>
                </div>
              </div>

              {symbols.length > 0 ? (
                <div className="review-wiz-symbols-block">
                  <div className="review-subhead">{t("Changed symbols")}</div>
                  <ul className="review-wiz-symbol-grid">
                    {symbols.slice(0, 8).map((s) => (
                      <li key={s.node.id} className="review-wiz-symbol">
                        <KindGlyph kind={s.node.kind} size="xs" />
                        <span
                          className="review-wiz-symbol-name"
                          title={s.node.qualifiedName || s.node.name}
                        >
                          {s.node.qualifiedName || s.node.name}
                        </span>
                        <span className={`review-gbadge is-${s.change}`}>
                          {changeKindLabel(s.change)}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {symbols.length > 8 ? (
                    <div className="review-wiz-more">
                      {tCount(
                        symbols.length - 8,
                        "+{n} more changed symbol",
                        "+{n} more changed symbols",
                      )}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {/* 2. Validate */}
          {step === "validate" ? (
            <div className="review-wiz-validate">
              {validating ? (
                <div className="review-wiz-validating" role="status" aria-live="polite">
                  <LoaderCircle size={15} className="spin" aria-hidden="true" />
                  <span className="review-wiz-validating-text">
                    {deterministicMode
                      ? t("Running deterministic checks…")
                      : enabledRuleCount === null
                        ? t("Checking rules with {agent}…", {
                            agent: agentLabel ?? t("your agent"),
                          })
                        : tCount(
                            enabledRuleCount,
                            "Checking {n} rule with {agent}…",
                            "Checking {n} rules with {agent}…",
                            { agent: agentLabel ?? t("your agent") },
                          )}
                  </span>
                  <button
                    type="button"
                    className="btn btn-quiet btn-sm review-wiz-cancel-run"
                    onClick={cancelCurrentValidation}
                  >
                    <Square size={10} aria-hidden="true" /> {t("Cancel")}
                  </button>
                </div>
              ) : null}

              {validateError && !validating ? (
                <div className="banner banner--error review-wiz-error" role="alert">
                  <AlertTriangle size={15} aria-hidden="true" />
                  <span className="banner-grow">
                    {t("Validation failed: {error}", { error: validateError })}
                  </span>
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => beginValidateRun(selectedAgent ? "full" : "deterministic")}
                  >
                    {t("Retry")}
                  </button>
                </div>
              ) : null}

              {!selectedAgent && !validating && !validation && !validateError ? (
                <div className="review-wiz-note review-wiz-note--agent">
                  <Info size={15} aria-hidden="true" />
                  <div className="review-wiz-note-body">
                    <strong>{t("Agent rules can’t run without a coding agent.")}</strong>
                    <p>
                      {t("Install Claude Code, Codex, or opencode to include them — or run the deterministic checks only.")}
                    </p>
                    {agentsError ? (
                      <p className="review-wiz-hint">
                        {t("Agent detection failed: {error}", { error: agentsError })}
                      </p>
                    ) : null}
                    {validateCancelled ? (
                      <p className="review-wiz-hint">
                        {t("Validation cancelled. Re-run when you’re ready.")}
                      </p>
                    ) : null}
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => beginValidateRun("deterministic")}
                    >
                      <ShieldCheck size={13} aria-hidden="true" />{" "}
                      {t("Run deterministic checks only")}
                    </button>
                  </div>
                </div>
              ) : null}

              {selectedAgent && validateCancelled && !validating && !validation && !validateError ? (
                <div className="review-wiz-note">
                  <Info size={14} aria-hidden="true" />
                  <div className="review-wiz-note-body">
                    <p>{t("Validation cancelled. Use Re-run when you’re ready.")}</p>
                  </div>
                </div>
              ) : null}

              {noRulesEnabled ? (
                <div className="review-wiz-note">
                  <Info size={14} aria-hidden="true" />
                  <div className="review-wiz-note-body">
                    <strong>{t("No rules are enabled for this project.")}</strong>
                    <p>
                      {t("Validation has nothing to check. Enable built-in checks or add your own rules in the Rules tab.")}
                    </p>
                    <button type="button" className="link-btn" onClick={onOpenRules}>
                      {t("Open Rules")}
                    </button>
                  </div>
                </div>
              ) : null}

              {validation && validation.results.length > 0 ? (
                <div className="review-wiz-results" aria-live="polite">
                  <div className="review-wiz-results-head">
                    <span
                      className="review-wiz-results-counts"
                      title={validationSummaryLine(validation.results)}
                    >
                      {validationSummaryLine(validation.results)}
                      {counts.skipped > 0
                        ? ` · ${t("{n} skipped", { n: counts.skipped })}`
                        : ""}
                    </span>
                    <span
                      className={`review-wiz-chip ${validation.passed ? "is-pass" : "is-fail"}`}
                    >
                      {validation.passed ? (
                        <>
                          <Check size={12} aria-hidden="true" /> {t("Passed")}
                        </>
                      ) : (
                        <>
                          <XCircle size={12} aria-hidden="true" /> {t("Needs attention")}
                        </>
                      )}
                    </span>
                  </div>
                  <ul className="review-wiz-rule-list">
                    {validation.results.map((res) => (
                      <RuleResultRow key={res.id} result={res} />
                    ))}
                  </ul>
                </div>
              ) : null}

              {validation && blocked ? (
                <div className="review-wiz-override">
                  <p className="review-wiz-override-note">
                    {t("Some checks failed. Fix them and re-run, or override to create the PR anyway.")}
                  </p>
                  <label className="review-wiz-checkbox">
                    <input
                      type="checkbox"
                      checked={override}
                      onChange={(e) => setOverride(e.target.checked)}
                      disabled={validating}
                    />
                    <span>{t("I understand — create the PR anyway")}</span>
                  </label>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* 3. Create PR */}
          {step === "create" ? (
            <div className="review-wiz-form">
              {isDirty ? (
                <label className="review-wiz-field" htmlFor="review-wiz-commit-msg">
                  <span className="review-wiz-label">{t("Commit message")}</span>
                  <input
                    id="review-wiz-commit-msg"
                    className="review-wiz-input"
                    value={commitMessage}
                    onChange={(e) => setCommitMessage(e.target.value)}
                    placeholder={defaultCommitMessage(branch)}
                    disabled={submitting}
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <span className="review-wiz-help">
                    {t(
                      dirtyCount === 1
                        ? "{n} uncommitted file in this worktree. Leave empty to use the suggested message."
                        : "{n} uncommitted files in this worktree. Leave empty to use the suggested message.",
                      { n: dirtyCount },
                    )}
                  </span>
                </label>
              ) : null}

              <fieldset className="review-wiz-fieldset">
                <legend className="section-label review-wiz-legend">{t("Pull request")}</legend>
                <label className="review-wiz-field" htmlFor="review-wiz-pr-title">
                  <span className="review-wiz-label">{t("PR title")}</span>
                  <input
                    id="review-wiz-pr-title"
                    className="review-wiz-input"
                    value={prTitle}
                    onChange={(e) => {
                      setPrTitle(e.target.value);
                      if (formError === t("Add a PR title")) setFormError(null);
                    }}
                    placeholder={defaultPrTitle(branch)}
                    disabled={submitting || !prRequested}
                    aria-invalid={formError === t("Add a PR title") ? true : undefined}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
                <label className="review-wiz-field" htmlFor="review-wiz-pr-body">
                  <span className="review-wiz-label">{t("Description")}</span>
                  <textarea
                    id="review-wiz-pr-body"
                    className="review-wiz-textarea"
                    rows={9}
                    value={prBody}
                    onChange={(e) => setPrBody(e.target.value)}
                    disabled={submitting || !prRequested}
                    spellCheck={false}
                  />
                </label>
              </fieldset>

              <div className="review-wiz-options">
                <label className="review-wiz-checkbox">
                  <input
                    type="checkbox"
                    checked={push}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setPush(next);
                      if (!next) setCreatePr(false);
                    }}
                    disabled={submitting}
                  />
                  <span>{t("Push branch to origin")}</span>
                </label>
                <label className={`review-wiz-checkbox${push ? "" : " is-disabled"}`}>
                  <input
                    type="checkbox"
                    checked={push && createPr}
                    onChange={(e) => setCreatePr(e.target.checked && push)}
                    disabled={submitting || !push}
                  />
                  <span>{t("Create a pull request with gh")}</span>
                </label>
                <span className="review-wiz-help review-wiz-help--indent">
                  {t("Uses the GitHub CLI (gh) in the worktree.")}
                </span>
              </div>

              {formError ? (
                <div className="banner banner--error review-wiz-error" role="alert">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span className="banner-grow">{formError}</span>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* 4. Done */}
          {step === "done" && result ? (
            <div className="review-wiz-done">
              <div className="review-wiz-done-head">
                <span className="review-wiz-done-icon" aria-hidden="true">
                  <Check size={20} />
                </span>
                <div className="review-wiz-done-copy">
                  <div className="review-wiz-done-title">{t("Worktree synced")}</div>
                  <p className="review-wiz-done-summary">{result.summary}</p>
                </div>
              </div>

              <dl className="review-wiz-facts">
                <div className="review-wiz-fact">
                  <dt>{t("Branch")}</dt>
                  <dd className="review-wiz-fact-mono">{result.branch}</dd>
                </div>
                {result.commitHash ? (
                  <div className="review-wiz-fact">
                    <dt>{t("Commit")}</dt>
                    <dd className="review-wiz-fact-mono" title={result.commitHash}>
                      {shortHash(result.commitHash)}
                    </dd>
                  </div>
                ) : null}
                <div className="review-wiz-fact">
                  <dt>{t("Pushed")}</dt>
                  <dd>{result.pushed ? t("Pushed to origin") : t("Not pushed")}</dd>
                </div>
              </dl>

              {prUrl ? (
                <div className="review-wiz-pr">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm review-wiz-open-pr"
                    onClick={() => void handleOpenPr()}
                  >
                    <ExternalLink size={13} aria-hidden="true" /> {t("Open PR on GitHub")}
                  </button>
                  <div className="review-wiz-pr-url-wrap">
                    <code className="review-wiz-pr-url" tabIndex={0}>
                      {prUrl}
                    </code>
                  </div>
                  {openUrlError ? (
                    <div className="review-wiz-note">
                      <Info size={13} aria-hidden="true" />
                      <div className="review-wiz-note-body">
                        <p>
                          {t("Couldn’t open your browser automatically: {error}. Copy the URL above or use the button again.", {
                            error: openUrlError,
                          })}
                        </p>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {submittedPr && !prUrl && (result.committed || result.pushed) ? (
                <div className="review-wiz-note">
                  <Info size={13} aria-hidden="true" />
                  <div className="review-wiz-note-body">
                    <p>
                      {t("A pull request wasn’t opened automatically. The GitHub CLI (gh) may not be available in this worktree — check the summary above.")}
                    </p>
                  </div>
                </div>
              ) : null}

              {!result.committed && !result.pushed && !result.prUrl ? (
                <div className="review-wiz-note">
                  <Info size={13} aria-hidden="true" />
                  <div className="review-wiz-note-body">
                    <p>{t("Nothing to commit or push.")}</p>
                  </div>
                </div>
              ) : null}

              {!result.prUrl && !submittedPr ? (
                <div className="review-wiz-note">
                  <Info size={13} aria-hidden="true" />
                  <div className="review-wiz-note-body">
                    <p>{t("No pull request was requested for this run.")}</p>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <footer className="review-wiz-foot">
          {step === "summary" ? (
            <>
              <button type="button" className="btn btn-quiet btn-sm" onClick={onClose}>
                {t("Cancel")}
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={enterValidateStep}
              >
                {t("Next: Validate")} <ArrowRight size={13} aria-hidden="true" />
              </button>
            </>
          ) : step === "validate" ? (
            <>
              <button type="button" className="btn btn-quiet btn-sm" onClick={goBackToSummary}>
                <ArrowLeft size={13} aria-hidden="true" /> {t("Back")}
              </button>
              <div className="review-wiz-foot-right">
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => beginValidateRun(selectedAgent ? "full" : "deterministic")}
                  disabled={validating}
                >
                  <RefreshCw
                    size={13}
                    className={validating ? "spin" : ""}
                    aria-hidden="true"
                  />{" "}
                  {t("Re-run")}
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={goToCreateStep}
                  disabled={!canProceed || validating}
                  title={
                    canProceed
                      ? t("Continue to create the pull request")
                      : t("Run validation and resolve failures (or override) to continue")
                  }
                >
                  {t("Next: Create PR")} <ArrowRight size={13} aria-hidden="true" />
                </button>
              </div>
            </>
          ) : step === "create" ? (
            <>
              <button
                type="button"
                className="btn btn-quiet btn-sm"
                onClick={() => setStep("validate")}
                disabled={submitting}
              >
                <ArrowLeft size={13} aria-hidden="true" /> {t("Back")}
              </button>
              <div className="review-wiz-foot-right">
                <button
                  type="button"
                  className="btn btn-quiet btn-sm"
                  onClick={handleClose}
                  disabled={submitting}
                >
                  {t("Cancel")}
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => void handleSubmit()}
                  disabled={submitting}
                >
                  {submitting ? (
                    <LoaderCircle size={13} className="spin" aria-hidden="true" />
                  ) : (
                    <GitPullRequest size={13} aria-hidden="true" />
                  )}
                  {submitting ? t("Running git…") : actionLabel}
                </button>
              </div>
            </>
          ) : (
            <button type="button" className="btn btn-primary btn-sm" onClick={onDone}>
              {t("Done")}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
