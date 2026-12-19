import { Code2, Folder, Map as MapIcon, Search, Waypoints } from "lucide-react";
import { useI18n } from "../i18n";

interface FolderOnGraphPlaceholderProps {
  path: string;
  projectName: string;
  onOpenMap: () => void;
  onShowOverview: () => void;
}

export function FolderOnGraphPlaceholder({
  path,
  projectName,
  onOpenMap,
  onShowOverview,
}: FolderOnGraphPlaceholderProps) {
  const { t } = useI18n();
  const label = path === "." ? projectName : path;
  return (
    <div className="placeholder">
      <div className="placeholder-icon">
        <Folder size={22} />
      </div>
      <div className="placeholder-eyebrow">{t("Folder selected")}</div>
      <h2 className="placeholder-title">{label}</h2>
      <p className="placeholder-text">
        {t("A folder is selected, so its architecture brief and follow-up Q&A are open in the inspector. Open the module map to explore its files and dependencies, or pick a symbol to see its neighborhood graph.")}
      </p>
      <div className="placeholder-actions">
        <button type="button" className="btn btn-primary" onClick={onOpenMap}>
          <MapIcon size={14} /> {t("Open module map")}
        </button>
        <button type="button" className="btn btn-ghost" onClick={onShowOverview}>
          <Waypoints size={14} /> {t("Show overview")}
        </button>
      </div>
    </div>
  );
}

interface EmptySymbolViewProps {
  hasFolder: boolean;
  onOpenPalette: () => void;
  onOpenMap: () => void;
  isMac: boolean;
}

export function EmptySymbolView({ hasFolder, onOpenPalette, onOpenMap, isMac }: EmptySymbolViewProps) {
  const { t } = useI18n();
  return (
    <div className="placeholder">
      <div className="placeholder-icon">
        <Code2 size={22} />
      </div>
      <div className="placeholder-eyebrow">{t("Symbol view")}</div>
      <h2 className="placeholder-title">
        {hasFolder ? t("Pick a symbol to read its code") : t("No symbol selected")}
      </h2>
      <p className="placeholder-text">
        {hasFolder
          ? t("The folder brief stays open in the inspector. Choose a file from the explorer or search for a symbol to inspect its source, callers and callees.")
          : t("Search for a function, class or file to see its source alongside its callers and callees — and generate a grounded brief.")}
      </p>
      <div className="placeholder-actions">
        <button type="button" className="btn btn-primary" onClick={onOpenPalette}>
          <Search size={14} /> {t("Search symbols")} <kbd className="btn-kbd">{isMac ? "⌘K" : "Ctrl K"}</kbd>
        </button>
        {hasFolder ? (
          <button type="button" className="btn btn-ghost" onClick={onOpenMap}>
            <MapIcon size={14} /> {t("Open module map")}
          </button>
        ) : null}
      </div>
    </div>
  );
}
