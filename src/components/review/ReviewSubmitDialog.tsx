import { useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  LoaderCircle,
  MessageSquare,
  PencilLine,
  X,
  XCircle,
} from "lucide-react";
import { errMsg } from "../../lib/format";
import { submitPrReview } from "../../lib/ipc";
import { useI18n } from "../../i18n";
import type { OpenPullRequest, PrReviewEvent, PrReviewOutcome } from "../../types/wire";
import { useDialogFocus } from "./overlayHooks";

interface ReviewSubmitDialogProps {
  worktreePath: string;
  pr: OpenPullRequest;
  onClose: () => void;
  onSubmitted: (outcome: PrReviewOutcome) => void;
}

interface VerdictOption {
  value: PrReviewEvent;
  labelKey: string;
  hintKey: string;
  icon: typeof Check;
}

const VERDICTS: VerdictOption[] = [
  {
    value: "approve",
    labelKey: "Approve",
    hintKey: "Approve this pull request.",
    icon: Check,
  },
  {
    value: "request_changes",
    labelKey: "Request changes",
    hintKey: "Ask the author to change something before merging.",
    icon: PencilLine,
  },
  {
    value: "comment",
    labelKey: "Comment",
    hintKey: "Leave feedback without approving or blocking.",
    icon: MessageSquare,
  },
];

/** Small calm dialog for submitting an approve / request-changes / comment review via gh. */
export function ReviewSubmitDialog({
  worktreePath,
  pr,
  onClose,
  onSubmitted,
}: ReviewSubmitDialogProps) {
  const { t } = useI18n();
  const [event, setEvent] = useState<PrReviewEvent>("comment");
  const [body, setBody] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useDialogFocus(panelRef, {
    onClose,
    disabled: submitting,
    initialFocus: "#review-submit-body",
  });

  const activeVerdict = VERDICTS.find((v) => v.value === event) ?? VERDICTS[2];
  const bodyRequired = event !== "approve";

  const handleSubmit = async () => {
    if (submitting) return;
    const text = body.trim();
    if (bodyRequired && !text) {
      setFieldError(t("Add a short comment for this review."));
      textareaRef.current?.focus();
      return;
    }
    setFieldError(null);
    setError(null);
    setSubmitting(true);
    try {
      const outcome = await submitPrReview(worktreePath, event, text || null);
      onSubmitted(outcome);
    } catch (e) {
      setError(errMsg(e));
      setSubmitting(false);
    }
  };

  return (
    <div
      className="review-dialog-backdrop"
      role="presentation"
      onMouseDown={(ev) => {
        if (ev.target === ev.currentTarget && !submitting) onClose();
      }}
    >
      <div
        className="review-dialog review-submit-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="review-submit-title"
        tabIndex={-1}
        ref={panelRef}
      >
        <header className="review-dialog-head">
          <div className="review-dialog-title-row">
            <MessageSquare size={16} className="review-dialog-icon" aria-hidden="true" />
            <h2 id="review-submit-title" className="review-dialog-title">
              {t("Submit review")}
            </h2>
            <span className="pill pill--accent">#{pr.number}</span>
          </div>
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            onClick={onClose}
            disabled={submitting}
            title={t("Close")}
            aria-label={t("Close submit review dialog")}
          >
            <X size={15} />
          </button>
        </header>

        <div className="review-dialog-body">
          <div className="review-submit-context">
            <div className="review-submit-pr-title" title={pr.title}>
              {pr.title}
            </div>
            <div className="review-submit-branches">
              <code>{pr.headBranch}</code>
              <span aria-hidden="true">→</span>
              <code>{pr.baseBranch}</code>
              <span className="dot-sep" aria-hidden="true">
                ·
              </span>
              <span>{t("Uses the GitHub CLI (gh) in the worktree.")}</span>
            </div>
          </div>

          <fieldset className="review-fieldset">
            <legend className="review-label">{t("Verdict")}</legend>
            <div className="seg review-submit-verdict" role="group" aria-label={t("Verdict")}>
              {VERDICTS.map((option) => {
                const Icon = option.icon;
                const active = event === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    className={`seg-btn review-submit-verdict-btn${active ? " is-active" : ""}${
                      option.value === "approve"
                        ? " is-approve"
                        : option.value === "request_changes"
                          ? " is-changes"
                          : ""
                    }`}
                    aria-pressed={active}
                    onClick={() => {
                      setEvent(option.value);
                      setFieldError(null);
                      setError(null);
                    }}
                    disabled={submitting}
                  >
                    <Icon size={12} aria-hidden="true" /> {t(option.labelKey)}
                  </button>
                );
              })}
            </div>
            <p className="review-help">{t(activeVerdict.hintKey)}</p>
          </fieldset>

          <label className="review-field" htmlFor="review-submit-body">
            <span className="review-label">
              {t("Review comment")}{" "}
              <span className={bodyRequired ? "review-req" : "review-opt"}>
                {bodyRequired ? t("required") : t("optional")}
              </span>
            </span>
            <textarea
              id="review-submit-body"
              ref={textareaRef}
              className="review-input review-textarea"
              rows={4}
              maxLength={4000}
              value={body}
              onChange={(e) => {
                setBody(e.target.value);
                if (fieldError) setFieldError(null);
              }}
              placeholder={
                event === "approve"
                  ? t("Optional note for the author…")
                  : t("What should change or what did you check?")
              }
              disabled={submitting}
              aria-invalid={fieldError ? true : undefined}
              spellCheck
            />
            {fieldError ? (
              <span className="review-field-error" role="alert">
                {fieldError}
              </span>
            ) : null}
          </label>

          {error ? (
            <div className="banner banner--error review-form-error" role="alert">
              <AlertTriangle size={14} aria-hidden="true" />
              <span className="banner-grow">
                {t("Couldn’t submit review: {error}", { error })}
              </span>
            </div>
          ) : null}
        </div>

        <footer className="review-dialog-foot">
          <button
            type="button"
            className="btn btn-quiet btn-sm"
            onClick={onClose}
            disabled={submitting}
          >
            {t("Cancel")}
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm review-submit-btn"
            onClick={() => void handleSubmit()}
            disabled={submitting}
          >
            {submitting ? (
              <LoaderCircle size={13} className="spin" aria-hidden="true" />
            ) : event === "request_changes" ? (
              <XCircle size={13} aria-hidden="true" />
            ) : (
              <Check size={13} aria-hidden="true" />
            )}
            {submitting ? t("Submitting…") : t("Submit review")}
          </button>
        </footer>
      </div>
    </div>
  );
}
