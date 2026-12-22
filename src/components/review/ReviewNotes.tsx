import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { StickyNote } from "lucide-react";
import { REVIEW_NOTE_MAX_CHARS, normalizeReviewNote } from "../../lib/prReview";
import { useI18n } from "../../i18n";

interface ReviewNotesProps {
  /** Saved note for the focused changed symbol ("" when none). */
  note: string;
  /** Persists a note; an empty string deletes the saved note. */
  onSave: (next: string) => void;
}

/**
 * Compact private note for the focused change. Notes stay in localStorage per
 * worktree/head/base and are never cleared by "Reset checks".
 */
export function ReviewNotes({ note, onSave }: ReviewNotesProps) {
  const { t } = useI18n();
  const inputId = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(note);
  const areaRef = useRef<HTMLTextAreaElement | null>(null);

  // Keep the draft in sync when the saved note changes or the symbol changes.
  useEffect(() => {
    if (!editing) setDraft(note);
  }, [note, editing]);

  useEffect(() => {
    if (!editing) return;
    const el = areaRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    const end = el.value.length;
    try {
      el.setSelectionRange(end, end);
    } catch {
      // ignore selection failures
    }
  }, [editing]);

  const normalizedDraft = normalizeReviewNote(draft);
  const changed = normalizedDraft !== note;

  const startEdit = () => {
    setDraft(note);
    setEditing(true);
  };

  const cancelEdit = () => {
    setDraft(note);
    setEditing(false);
  };

  const save = () => {
    if (!changed) {
      setEditing(false);
      return;
    }
    onSave(normalizedDraft);
    setEditing(false);
  };

  const remove = () => {
    onSave("");
    setDraft("");
    setEditing(false);
  };

  const onKeyDown = (ev: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      cancelEdit();
      return;
    }
    if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault();
      save();
    }
  };

  if (!editing) {
    return (
      <section className="review-notes" aria-label={t("Private review note")}>
        {note ? (
          <div className="review-note-card">
            <div className="review-note-head">
              <span className="review-note-title">
                <StickyNote size={12} aria-hidden="true" /> {t("Note")}
                <span className="review-note-private">{t("local only")}</span>
              </span>
              <div className="review-note-actions">
                <button type="button" className="link-btn" onClick={startEdit}>
                  {t("Edit")}
                </button>
                <button
                  type="button"
                  className="link-btn review-note-delete"
                  onClick={remove}
                  title={t("Delete this note")}
                >
                  {t("Delete")}
                </button>
              </div>
            </div>
            <p className="review-note-text">{note}</p>
          </div>
        ) : (
          <button type="button" className="btn btn-quiet btn-sm review-note-add" onClick={startEdit}>
            <StickyNote size={13} aria-hidden="true" /> {t("Add a note")}
          </button>
        )}
      </section>
    );
  }

  return (
    <section className="review-notes" aria-label={t("Private review note")}>
      <div className="review-note-editor">
        <label className="review-note-label" htmlFor={inputId}>
          <StickyNote size={12} aria-hidden="true" /> {t("Private note")}
          <span className="review-note-private">{t("saved on this device only")}</span>
        </label>
        <textarea
          id={inputId}
          ref={areaRef}
          className="review-note-textarea"
          rows={3}
          maxLength={REVIEW_NOTE_MAX_CHARS}
          data-review-note-input="true"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={t("Jot down why this changed, what to check, or follow-ups…")}
          spellCheck
        />
        <div className="review-note-foot">
          <span className="review-note-count">
            {t("{n} / {max} characters", {
              n: draft.length.toLocaleString("en-US"),
              max: REVIEW_NOTE_MAX_CHARS.toLocaleString("en-US"),
            })}
          </span>
          <div className="review-note-editor-actions">
            {note ? (
              <button
                type="button"
                className="btn btn-quiet btn-sm review-note-delete"
                onClick={remove}
              >
                {t("Delete")}
              </button>
            ) : null}
            <button type="button" className="btn btn-quiet btn-sm" onClick={cancelEdit}>
              {t("Cancel")}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={save}
              disabled={!changed}
              title={t("Save note (⌘/Ctrl+Enter)")}
            >
              {t("Save note")}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
