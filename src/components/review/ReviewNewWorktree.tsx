import { useEffect, useRef, useState, type FormEvent } from "react";
import { AlertTriangle, FolderPlus, LoaderCircle, X } from "lucide-react";
import { errMsg } from "../../lib/format";
import { createWorktree, listReviewBranches } from "../../lib/ipc";
import {
  slugFromBranch,
  validateNewWorktreeBranch,
  validateOptionalBaseBranch,
} from "../../lib/prReview";
import { useI18n } from "../../i18n";
import type { WorktreeInfo } from "../../types/wire";
import { useDialogFocus } from "./overlayHooks";

interface ReviewNewWorktreeProps {
  /** Main worktree path, used to offer branch suggestions for the starting base. */
  branchSourcePath?: string | null;
  onClose: () => void;
  onCreated: (worktree: WorktreeInfo) => void;
}

/** Calm modal for creating a linked worktree under .worktrees/ on a new branch. */
export function ReviewNewWorktree({
  branchSourcePath = null,
  onClose,
  onCreated,
}: ReviewNewWorktreeProps) {
  const { t } = useI18n();
  const [branch, setBranch] = useState("");
  const [base, setBase] = useState("");
  const [baseOptions, setBaseOptions] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorField, setErrorField] = useState<"branch" | "base" | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const branchRef = useRef<HTMLInputElement | null>(null);

  useDialogFocus(panelRef, {
    onClose,
    disabled: busy,
    initialFocus: "#review-new-wt-branch",
  });

  useEffect(() => {
    if (!branchSourcePath) return;
    let alive = true;
    listReviewBranches(branchSourcePath)
      .then((list) => {
        if (!alive) return;
        const clean = (Array.isArray(list) ? list : [])
          .filter((b): b is string => typeof b === "string" && b.trim().length > 0)
          .map((b) => b.trim());
        setBaseOptions(Array.from(new Set(clean)).slice(0, 80));
      })
      .catch(() => {
        // Branch suggestions are optional — the base field still accepts free text.
      });
    return () => {
      alive = false;
    };
  }, [branchSourcePath]);

  const slug = slugFromBranch(branch);

  const handleSubmit = async (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    if (busy) return;
    const branchError = validateNewWorktreeBranch(branch);
    if (branchError) {
      setError(branchError);
      setErrorField("branch");
      branchRef.current?.focus();
      return;
    }
    const baseError = validateOptionalBaseBranch(base);
    if (baseError) {
      setError(baseError);
      setErrorField("base");
      return;
    }
    setError(null);
    setErrorField(null);
    setBusy(true);
    try {
      const cleanBranch = branch.trim();
      const wt = await createWorktree(
        slugFromBranch(cleanBranch),
        cleanBranch,
        base.trim() || null,
      );
      onCreated(wt);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="review-dialog-backdrop"
      role="presentation"
      onMouseDown={(ev) => {
        if (ev.target === ev.currentTarget && !busy) onClose();
      }}
    >
      <div
        className="review-dialog review-new-wt-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="review-new-wt-title"
        tabIndex={-1}
        ref={panelRef}
      >
        <header className="review-dialog-head">
          <div className="review-dialog-title-row">
            <FolderPlus size={16} className="review-dialog-icon" aria-hidden="true" />
            <h2 id="review-new-wt-title" className="review-dialog-title">
              {t("New worktree")}
            </h2>
          </div>
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            onClick={onClose}
            disabled={busy}
            title={t("Close")}
            aria-label={t("Close new worktree dialog")}
          >
            <X size={15} />
          </button>
        </header>

        <form className="review-dialog-form" onSubmit={(ev) => void handleSubmit(ev)} noValidate>
          <div className="review-dialog-body">
            <label className="review-field" htmlFor="review-new-wt-branch">
              <span className="review-label">
                {t("Branch name")} <span className="review-req">{t("required")}</span>
              </span>
              <input
                id="review-new-wt-branch"
                ref={branchRef}
                className="review-input"
                value={branch}
                onChange={(e) => {
                  setBranch(e.target.value);
                  if (error) {
                    setError(null);
                    setErrorField(null);
                  }
                }}
                placeholder="feat/short-description"
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={errorField === "branch" ? true : undefined}
              />
              <span className="review-help">
                {slug
                  ? t("Creates .worktrees/{slug} on a new branch", { slug })
                  : t("Creates .worktrees/<slug> on a new branch")}
              </span>
            </label>

            <label className="review-field" htmlFor="review-new-wt-base">
              <span className="review-label">
                {t("Starting base branch")} <span className="review-opt">{t("optional")}</span>
              </span>
              <input
                id="review-new-wt-base"
                className="review-input"
                list="review-new-wt-base-options"
                value={base}
                onChange={(e) => {
                  setBase(e.target.value);
                  if (error) {
                    setError(null);
                    setErrorField(null);
                  }
                }}
                placeholder={t("Default branch (main / master)")}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={errorField === "base" ? true : undefined}
              />
              {baseOptions.length > 0 ? (
                <datalist id="review-new-wt-base-options">
                  {baseOptions.map((name) => (
                    <option key={name} value={name} />
                  ))}
                </datalist>
              ) : null}
              <span className="review-help">
                {t("Leave empty to start from the repository’s default branch.")}
              </span>
            </label>

            {error ? (
              <div className="banner banner--error review-form-error" role="alert">
                <AlertTriangle size={14} aria-hidden="true" />
                <span className="banner-grow">{error}</span>
              </div>
            ) : null}
          </div>

          <footer className="review-dialog-foot">
            <button
              type="button"
              className="btn btn-quiet btn-sm"
              onClick={onClose}
              disabled={busy}
            >
              {t("Cancel")}
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
              {busy ? (
                <LoaderCircle size={13} className="spin" aria-hidden="true" />
              ) : (
                <FolderPlus size={13} aria-hidden="true" />
              )}
              {busy ? t("Creating…") : t("Create worktree")}
            </button>
          </footer>
        </form>
      </div>
    </div>
  );
}
