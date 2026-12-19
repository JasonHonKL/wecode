import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  AlertTriangle,
  FileCode,
  Info,
  LoaderCircle,
  RefreshCw,
  X,
} from "lucide-react";
import { basename, errMsg } from "../../lib/format";
import { getReviewFile, getSource } from "../../lib/ipc";
import { guessLanguageFromPath, statusLetter, statusWord } from "../../lib/prReview";
import { useI18n } from "../../i18n";
import type { WorktreeChangedFile } from "../../types/wire";
import { CodeBlock } from "../CodeBlock";
import { PathText } from "../PathText";

export interface PreviewTarget {
  path: string;
  status?: WorktreeChangedFile["status"];
  line?: number | null;
  endLine?: number | null;
}

interface ReviewFilePreviewProps {
  worktreePath: string;
  target: PreviewTarget;
  onClose: () => void;
}

type Phase = "loading" | "ready" | "error";

interface PreviewSource {
  content: string;
  language: string;
}

/**
 * Read-only file preview modal for the Review view. Modified/added files load from the
 * worktree via getReviewFile; deleted files fall back to the base checkout via getSource.
 */
export function ReviewFilePreview({ worktreePath, target, onClose }: ReviewFilePreviewProps) {
  const { t } = useI18n();
  const { path, status } = target;
  const isDeleted = status === "deleted";
  const [phase, setPhase] = useState<Phase>("loading");
  const [source, setSource] = useState<PreviewSource | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let alive = true;
    setPhase("loading");
    setError(null);
    setSource(null);
    const request: Promise<PreviewSource> = isDeleted
      ? getSource(path).then((src) => ({
          content: src.content,
          language: src.language || guessLanguageFromPath(path),
        }))
      : getReviewFile(worktreePath, path).then((src) => ({
          content: src.content,
          language: src.language || guessLanguageFromPath(path),
        }));
    request
      .then((src) => {
        if (!alive) return;
        setSource(src);
        setPhase("ready");
      })
      .catch((e) => {
        if (!alive) return;
        setError(errMsg(e));
        setPhase("error");
      });
    return () => {
      alive = false;
    };
  }, [worktreePath, path, isDeleted, nonce]);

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

  const onBackdropMouseDown = (ev: ReactMouseEvent<HTMLDivElement>) => {
    if (ev.target === ev.currentTarget) onClose();
  };

  const onBackdropKeyDown = (ev: ReactKeyboardEvent<HTMLDivElement>) => {
    if (ev.key !== "Escape" || ev.defaultPrevented) return;
    ev.preventDefault();
    ev.stopPropagation();
    onClose();
  };

  const line = typeof target.line === "number" && Number.isFinite(target.line) && target.line > 0
    ? target.line
    : null;
  const endLine =
    line !== null &&
    typeof target.endLine === "number" &&
    Number.isFinite(target.endLine) &&
    target.endLine > line
      ? target.endLine
      : null;
  const highlight = line !== null ? { start: line, end: endLine ?? line } : null;

  return (
    <div
      className="review-preview-backdrop"
      role="presentation"
      onMouseDown={onBackdropMouseDown}
      onKeyDown={onBackdropKeyDown}
    >
      <div
        className="review-preview"
        role="dialog"
        aria-modal="true"
        aria-label={t("File preview: {path}", { path })}
        tabIndex={-1}
        ref={panelRef}
      >
        <header className="review-preview-head">
          {status ? (
            <span
              className={`review-status is-${status}`}
              title={statusWord(status)}
              aria-label={statusWord(status)}
            >
              {statusLetter(status)}
            </span>
          ) : (
            <FileCode size={14} className="review-preview-fileicon" aria-hidden="true" />
          )}
          <div className="review-preview-title" title={path}>
            <PathText path={path} maxDirChars={44} className="review-preview-pathtext" />
            {status ? <span className="review-preview-status-word">{statusWord(status)}</span> : null}
          </div>
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            onClick={onClose}
            title={t("Close preview")}
            aria-label={t("Close file preview")}
          >
            <X size={15} />
          </button>
        </header>

        {isDeleted ? (
          <div className="review-preview-note">
            <Info size={13} aria-hidden="true" />
            <span>{t("Deleted in this worktree — showing the base version.")}</span>
          </div>
        ) : null}

        <div className="review-preview-body">
          {phase === "loading" ? (
            <div className="review-preview-state" role="status">
              <LoaderCircle size={14} className="spin" /> {t("Opening file…")}
            </div>
          ) : phase === "error" ? (
            <div className="review-preview-error" role="alert">
              <AlertTriangle size={15} aria-hidden="true" />
              <div className="review-preview-error-main">
                <strong>
                  {t("Couldn’t open {name}", { name: basename(path) || path })}
                </strong>
                <span>{error}</span>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setNonce((n) => n + 1)}
              >
                <RefreshCw size={12} /> {t("Retry")}
              </button>
            </div>
          ) : source ? (
            <CodeBlock
              content={source.content}
              startLine={1}
              language={source.language}
              scrollKey={`${path}:${line ?? 1}:${nonce}:${status ?? ""}`}
              highlight={highlight}
              emptyText={t("This file is empty.")}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
