import { useState } from "react";
import { ExternalLink } from "lucide-react";
import { openInEditor } from "../lib/ipc";
import { errMsg } from "../lib/format";
import { useI18n } from "../i18n";

interface OpenInEditorButtonProps {
  filePath: string;
  line?: number | null;
  column?: number | null;
  className?: string;
  showLabel?: boolean;
}

/** Opens the active project file in VS Code / Cursor / Zed / Sublime / IDEA. */
export function OpenInEditorButton({
  filePath,
  line,
  column,
  className = "icon-btn icon-btn--sm insp-action-btn",
  showLabel = false,
}: OpenInEditorButtonProps) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleOpen = () => {
    if (busy || !filePath) return;
    setBusy(true);
    setError(null);
    openInEditor(filePath, line ?? null, column ?? null)
      .then(() => setBusy(false))
      .catch((e) => {
        const message = errMsg(e);
        setBusy(false);
        setError(message);
        window.alert(t("Could not open editor: {error}", { error: message }));
      });
  };

  const loc = line ? `${filePath}:${line}${column ? `:${column}` : ""}` : filePath;
  const title = error ?? `${t("Open in editor")} · ${loc}`;
  return (
    <button
      type="button"
      className={className}
      onClick={handleOpen}
      disabled={busy}
      title={title}
      aria-label={t("Open in editor")}
    >
      <ExternalLink size={14} aria-hidden="true" />
      {showLabel ? <span>{t("Open in editor")}</span> : null}
    </button>
  );
}
