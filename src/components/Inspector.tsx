import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  Code2,
  Copy,
  Crosshair,
  FileCode,
  GitPullRequest,
  Map as MapIcon,
  MessageSquareText,
  PanelRightClose,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import { basename, copyToClipboard, formatNumber, kindLabel } from "../lib/format";
import { tCount, useI18n } from "../i18n";
import { normalizeFolderPath, summarizeFolder } from "../lib/tree";
import { findContainingParent } from "../lib/nodes";
import { addAskQuote, askQuotesKey } from "../lib/askQuotes";
import { useNodeDetail } from "../hooks/useNodeDetail";
import { useResizablePanel } from "../hooks/useResizablePanel";
import type {
  AgentId,
  AgentInfo,
  Citation,
  FileTreeNode,
  MapPayload,
  NodeDetail,
  Settings,
  TargetKind,
} from "../types/wire";
import type { Selection } from "../types/ui";
import { AskPanel } from "./AskPanel";
import { BriefPanel } from "./BriefPanel";
import { KindGlyph } from "./KindGlyph";
import { OpenInEditorButton } from "./OpenInEditorButton";
import { PanelResizeHandle } from "./PanelResizeHandle";
import { PathText } from "./PathText";

interface AgentProps {
  agents: AgentInfo[];
  agentsLoading: boolean;
  agentsError: string | null;
  selectedAgent: AgentId | null;
  onChooseAgent: (id: AgentId) => void | Promise<unknown>;
  onUpdateSettings: (patch: Partial<Settings>) => Promise<string | null>;
  onRefreshAgents: () => void;
}

interface InspectorProps extends AgentProps {
  selection: Selection;
  canBack: boolean;
  canForward: boolean;
  onBack: () => void;
  onForward: () => void;
  /** Legacy clear-selection close; only used as a fallback when `onCollapse` is absent. */
  onClose?: () => void;
  onCollapse?: () => void;
  /** Opens the GitHub pull requests panel in place of the inspector. */
  onOpenPullRequests?: () => void;
  onFocusInGraph: (id: string) => void;
  onOpenSymbol: (id: string) => void;
  onOpenFileNode: (filePath: string, fileNodeId: string | null) => void;
  onOpenFolderInMap: (path: string) => void;
  onNavigateCitation: (citation: Citation) => void;
  root: FileTreeNode;
  map: MapPayload | null;
  projectName: string;
}

type InspectorTab = "explain" | "ask";

function CopyPathButton({ text }: { text: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(t);
  }, [copied]);
  return (
    <button
      type="button"
      className={`icon-btn icon-btn--sm insp-action-btn${copied ? " is-copied" : ""}`}
      onClick={() => {
        void copyToClipboard(text).then((ok) => {
          if (ok) setCopied(true);
        });
      }}
      title={copied ? t("Copied") : t("Copy path ({path})", { path: text })}
      aria-label={t("Copy path")}
    >
      {copied ? <Check size={13} /> : <Copy size={13} />}
    </button>
  );
}

function Docstring({ text }: { text: string }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const isLong = text.length > 150 || text.split("\n").length > 3;
  return (
    <div className="insp-doc-wrap">
      <p
        className={`insp-doc${!expanded && isLong ? " is-clamped" : ""}`}
        title={!expanded && isLong ? text : undefined}
      >
        {text}
      </p>
      {isLong ? (
        <button
          type="button"
          className="link-btn insp-doc-toggle"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
        >
          {expanded ? t("Less") : t("More")}
        </button>
      ) : null}
    </div>
  );
}

interface NodeHeaderProps {
  detail: NodeDetail | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
  onFocusInGraph: (id: string) => void;
  onOpenSymbol: (id: string) => void;
  onOpenFileNode: (filePath: string, fileNodeId: string | null) => void;
}

function NodeHeader({
  detail,
  loading,
  error,
  reload,
  onFocusInGraph,
  onOpenSymbol,
  onOpenFileNode,
}: NodeHeaderProps) {
  const { t } = useI18n();
  if (!detail && loading) {
    return (
      <div className="insp-head insp-head--skeleton" aria-label={t("Loading symbol")}>
        <div className="insp-head-top">
          <span className="skel skel-block" style={{ width: 26, height: 26 }} />
          <div className="insp-head-titles">
            <span className="skel skel-line" style={{ width: 170, height: 16 }} />
            <span className="skel skel-line" style={{ width: 130 }} />
          </div>
        </div>
        <span className="skel skel-line" style={{ width: "86%", marginTop: 14 }} />
        <span className="skel skel-line" style={{ width: "62%" }} />
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="insp-error">
        <AlertTriangle size={18} className="insp-error-icon" />
        <div className="insp-error-title">{t("Couldn’t load this symbol")}</div>
        <div className="insp-error-text">
          {error ?? t("It may have been removed by a reindex.")}
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={reload}>
          <RefreshCw size={12} /> {t("Retry")}
        </button>
      </div>
    );
  }

  const node = detail.node;
  const parent = findContainingParent(detail);
  const containingClass = parent && parent.kind !== "file" ? parent : null;
  const qualified = node.qualifiedName || node.name;
  const locTitle =
    node.kind === "file"
      ? t("{path} — open the file node", { path: node.filePath })
      : t("{path}:{line} — open the file node", {
          path: node.filePath,
          line: node.startLine,
        });

  return (
    <header className="insp-head">
      <div className="insp-head-top">
        <KindGlyph kind={node.kind} size="md" />
        <div className="insp-head-titles">
          <h2 className="insp-name" title={qualified}>
            {node.name}
          </h2>
          <div className="insp-meta">
            <span className="insp-kind">{kindLabel(node.kind)}</span>
            {node.isExported ? <span className="insp-flag">{t("exported")}</span> : null}
            {node.isAsync ? <span className="insp-flag">async</span> : null}
          </div>
        </div>
        <div className="insp-actions">
          <OpenInEditorButton
            filePath={node.filePath}
            line={node.kind === "file" ? null : node.startLine}
            column={node.kind === "file" ? null : node.startColumn}
          />
          <button
            type="button"
            className="icon-btn icon-btn--sm insp-action-btn"
            onClick={() => onFocusInGraph(node.id)}
            title={t("Focus in graph")}
            aria-label={t("Focus in graph")}
          >
            <Crosshair size={14} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn--sm insp-action-btn"
            onClick={() => onOpenSymbol(node.id)}
            title={t("View code")}
            aria-label={t("View code in Symbol view")}
          >
            <Code2 size={14} />
          </button>
          <CopyPathButton
            text={node.kind === "file" ? node.filePath : `${node.filePath}:${node.startLine}`}
          />
        </div>
      </div>
      <div className="insp-loc-row">
        <button
          type="button"
          className="insp-loc"
          onClick={() => onOpenFileNode(node.filePath, detail.fileNodeId ?? null)}
          title={locTitle}
        >
          <FileCode size={12} />
          <PathText
            path={node.filePath}
            line={node.kind === "file" ? null : node.startLine}
            maxDirChars={22}
          />
        </button>
        {containingClass ? (
          <button
            type="button"
            className="insp-parent-link"
            onClick={() => onOpenSymbol(containingClass.id)}
            title={t("Open containing {kind} {name}", {
              kind: kindLabel(containingClass.kind),
              name: containingClass.qualifiedName || containingClass.name,
            })}
          >
            {t("in")} <KindGlyph kind={containingClass.kind} size="xs" />
            <span className="insp-parent-name">{containingClass.name}</span>
          </button>
        ) : null}
      </div>
      {node.signature ? <pre className="insp-signature">{node.signature}</pre> : null}
      {node.docstring ? <Docstring text={node.docstring} /> : null}
    </header>
  );
}

interface FolderHeaderProps {
  path: string;
  projectName: string;
  root: FileTreeNode;
  map: MapPayload | null;
  onOpenFolderInMap: (path: string) => void;
  onOpenFileNode: (filePath: string, fileNodeId: string | null) => void;
}

function FolderHeader({
  path,
  projectName,
  root,
  map,
  onOpenFolderInMap,
  onOpenFileNode,
}: FolderHeaderProps) {
  const { t } = useI18n();
  const folderPath = normalizeFolderPath(path);
  const isRoot = folderPath === ".";
  const label = isRoot ? projectName : folderPath;
  const displayName = isRoot ? projectName : folderPath.split("/").pop() || folderPath;

  const counts = useMemo(() => summarizeFolder(root, folderPath), [root, folderPath]);
  const module = useMemo(
    () => (map?.modules ?? []).find((m) => normalizeFolderPath(m.path) === folderPath) ?? null,
    [map, folderPath],
  );

  const fileCount = module?.fileCount ?? counts.files;
  const symbolCount = module?.symbolCount ?? counts.nodes;

  return (
    <header className="insp-head">
      <div className="insp-head-top">
        <KindGlyph kind="folder" size="md" />
        <div className="insp-head-titles">
          <h2 className="insp-name" title={label}>
            {displayName}
          </h2>
          <div className="insp-meta">
            <span className="insp-kind">{t("folder")}</span>
          </div>
        </div>
        <div className="insp-actions">
          <button
            type="button"
            className="icon-btn icon-btn--sm insp-action-btn"
            onClick={() => onOpenFolderInMap(folderPath)}
            title={t("Show in map")}
            aria-label={t("Show in module map")}
          >
            <MapIcon size={14} />
          </button>
          <CopyPathButton text={folderPath} />
        </div>
      </div>
      <div className="insp-folder-path" title={isRoot ? t("Project root") : folderPath}>
        {isRoot ? t("Project root (.)") : <PathText path={folderPath} maxDirChars={26} />}
      </div>
      <div className="insp-folder-stats">
        <div>
          <span className="ifs-num">{formatNumber(fileCount)}</span>
          <span className="ifs-label">{t("files")}</span>
        </div>
        <div>
          <span className="ifs-num">{formatNumber(symbolCount)}</span>
          <span className="ifs-label">{t("symbols")}</span>
        </div>
        {module ? (
          <div>
            <span className="ifs-num">{formatNumber(module.dependents)}</span>
            <span className="ifs-label">{t("dependents")}</span>
          </div>
        ) : null}
      </div>

      {module && Array.isArray(module.files) && module.files.length > 0 ? (
        <div className="insp-folder-files">
          <div className="iff-head">
            <span className="section-label">{t("Files in this module")}</span>
            <span className="iff-count">{module.files.length}</span>
          </div>
          <div className="iff-list">
            {module.files.slice(0, 10).map((f) => (
              <button
                key={f.path}
                type="button"
                className="iff-row"
                onClick={() => onOpenFileNode(f.path, null)}
                title={t("Open {path}", { path: f.path })}
              >
                <FileCode size={12} className="iff-icon" />
                <PathText className="iff-path" path={f.path} maxDirChars={14} />
              </button>
            ))}
            {module.files.length > 10 ? (
              <div className="iff-more">
                {tCount(module.files.length - 10, "+{n} more file", "+{n} more files")}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </header>
  );
}

/** Right-hand inspector: target header + Explain/Ask tabs, with back/forward selection history. */
export function Inspector({
  selection,
  agents,
  agentsLoading,
  agentsError,
  selectedAgent,
  onChooseAgent,
  onUpdateSettings,
  onRefreshAgents,
  canBack,
  canForward,
  onBack,
  onForward,
  onClose,
  onCollapse,
  onOpenPullRequests,
  onFocusInGraph,
  onOpenSymbol,
  onOpenFileNode,
  onOpenFolderInMap,
  onNavigateCitation,
  root,
  map,
  projectName,
}: InspectorProps) {
  const { t } = useI18n();
  const isNode = selection.kind === "node";
  const folderPath = selection.kind === "folder" ? normalizeFolderPath(selection.path) : null;
  const targetKind: TargetKind = isNode ? "node" : "folder";
  const targetId = isNode ? selection.id : (folderPath ?? ".");
  const targetKey = `${targetKind}:${targetId}`;

  const { detail, loading, error, reload } = useNodeDetail(isNode ? selection.id : null);
  const nodeName = isNode ? (detail?.node.name ?? "") : "";

  const folderIsRoot = folderPath === ".";
  const folderLabel = folderPath ? (folderIsRoot ? projectName : folderPath) : "";
  const folderDisplayName = folderPath
    ? folderIsRoot
      ? projectName
      : basename(folderPath) || folderPath
    : "";
  const askTargetName = isNode ? nodeName : folderDisplayName;
  const briefTargetName = isNode ? nodeName : folderLabel;
  const briefReady = !isNode || Boolean(detail);

  const [tab, setTab] = useState<InspectorTab>("explain");
  const [askConversationActive, setAskConversationActive] = useState(false);
  const [askFocusNonce, setAskFocusNonce] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const askActiveRef = useRef(askConversationActive);
  askActiveRef.current = askConversationActive;

  // Quotes are stored per target so pending quotes follow the node/folder they came from.
  const quoteTargetKey = askQuotesKey(targetKind, targetId);
  const handleAskAboutQuote = useCallback(
    (quote: string) => {
      addAskQuote(quoteTargetKey, quote);
      setTab("ask");
      setAskFocusNonce((n) => n + 1);
    },
    [quoteTargetKey],
  );
  const handleAskFollowUp = useCallback(() => {
    setTab("ask");
    setAskFocusNonce((n) => n + 1);
  }, []);

  const { width, dragging, handleProps } = useResizablePanel({
    storageKey: "wecode.inspectorWidth",
    defaultWidth: 384,
    min: 320,
    max: 680,
    edge: "left",
    label: t("Resize inspector"),
  });
  const hidePanel = onCollapse ?? onClose;
  const hidePanelCompact = width < 360;

  // Reset the outer scroll on target changes for Explain, or for Ask with no active chat.
  // An active Ask conversation keeps its scroll position while the user clicks other nodes.
  useEffect(() => {
    if (tabRef.current === "explain" || !askActiveRef.current) {
      const el = scrollRef.current;
      if (el) el.scrollTop = 0;
    }
  }, [targetKey]);

  const onTabKeyDown = (ev: KeyboardEvent<HTMLDivElement>) => {
    if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
    ev.preventDefault();
    const next: InspectorTab = tab === "explain" ? "ask" : "explain";
    setTab(next);
    const el = ev.currentTarget.querySelector<HTMLButtonElement>(`#insp-tab-${next}`);
    el?.focus();
  };

  return (
    <aside
      className="inspector"
      aria-label={t("Inspector")}
      style={{ width, flex: "0 0 auto" }}
    >
      <PanelResizeHandle edge="left" dragging={dragging} {...handleProps} />
      <div className="inspector-topbar">
        <div className="inspector-nav">
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            onClick={onBack}
            disabled={!canBack}
            title={t("Back")}
            aria-label={t("Back")}
          >
            <ArrowLeft size={14} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            onClick={onForward}
            disabled={!canForward}
            title={t("Forward")}
            aria-label={t("Forward")}
          >
            <ArrowRight size={14} />
          </button>
        </div>
        <span className="inspector-crumb">{isNode ? t("Symbol") : t("Folder")}</span>
        <div className="inspector-topbar-actions">
          {onOpenPullRequests ? (
            <button
              type="button"
              className="btn btn-quiet btn-sm"
              onClick={onOpenPullRequests}
              title={t("Open the GitHub pull requests panel")}
            >
              <GitPullRequest size={12} />
              <span>{t("Pull requests")}</span>
            </button>
          ) : null}
          {hidePanel ? (
            <button
              type="button"
              className={`inspector-hide-btn${hidePanelCompact ? " is-compact" : ""}`}
              onClick={hidePanel}
              title={t("Hide inspector (keeps the selected symbol — reopen it from the top bar)")}
              aria-label={t("Hide inspector (keeps the selected symbol — reopen it from the top bar)")}
            >
              <PanelRightClose size={14} aria-hidden="true" />
              <span className="inspector-hide-label">{t("Hide")}</span>
            </button>
          ) : null}
        </div>
      </div>

      <div className="insp-tabs" role="tablist" aria-label={t("Inspector panels")} onKeyDown={onTabKeyDown}>
        <button
          type="button"
          role="tab"
          id="insp-tab-explain"
          aria-selected={tab === "explain"}
          aria-controls="insp-panel-explain"
          tabIndex={tab === "explain" ? 0 : -1}
          className={`insp-tab${tab === "explain" ? " is-active" : ""}`}
          onClick={() => setTab("explain")}
        >
          <Sparkles size={14} aria-hidden="true" /> {t("Explain")}
        </button>
        <button
          type="button"
          role="tab"
          id="insp-tab-ask"
          aria-selected={tab === "ask"}
          aria-controls="insp-panel-ask"
          tabIndex={tab === "ask" ? 0 : -1}
          className={`insp-tab${tab === "ask" ? " is-active" : ""}`}
          onClick={() => setTab("ask")}
        >
          <MessageSquareText size={14} aria-hidden="true" /> {t("Ask")}
        </button>
      </div>

      <div className="inspector-scroll" ref={scrollRef}>
        {isNode ? (
          <NodeHeader
            key={`node-head:${selection.id}`}
            detail={detail}
            loading={loading}
            error={error}
            reload={reload}
            onFocusInGraph={onFocusInGraph}
            onOpenSymbol={onOpenSymbol}
            onOpenFileNode={onOpenFileNode}
          />
        ) : (
          <FolderHeader
            key={`folder-head:${folderPath}`}
            path={selection.path}
            projectName={projectName}
            root={root}
            map={map}
            onOpenFolderInMap={onOpenFolderInMap}
            onOpenFileNode={onOpenFileNode}
          />
        )}

        <div className="insp-divider" />

        <div className="insp-panels">
          <div
            className="insp-tabpanel"
            id="insp-panel-explain"
            role="tabpanel"
            aria-labelledby="insp-tab-explain"
            hidden={tab !== "explain"}
          >
            {briefReady ? (
              <BriefPanel
                key={`brief-${targetKey}`}
                targetKind={targetKind}
                targetId={targetId}
                targetName={briefTargetName}
                agents={agents}
                agentsLoading={agentsLoading}
                agentsError={agentsError}
                selectedAgent={selectedAgent}
                onChooseAgent={onChooseAgent}
                onUpdateSettings={onUpdateSettings}
                onRefreshAgents={onRefreshAgents}
                onNavigateCitation={onNavigateCitation}
                onAskAboutQuote={handleAskAboutQuote}
                onAskFollowUp={handleAskFollowUp}
                active={tab === "explain"}
              />
            ) : null}
          </div>
          <div
            className="insp-tabpanel"
            id="insp-panel-ask"
            role="tabpanel"
            aria-labelledby="insp-tab-ask"
            hidden={tab !== "ask"}
          >
            <AskPanel
              targetKind={targetKind}
              targetId={targetId}
              targetName={askTargetName}
              agents={agents}
              agentsLoading={agentsLoading}
              selectedAgent={selectedAgent}
              onChooseAgent={onChooseAgent}
              onUpdateSettings={onUpdateSettings}
              onNavigateCitation={onNavigateCitation}
              active={tab === "ask"}
              onConversationActiveChange={setAskConversationActive}
              focusComposerNonce={askFocusNonce}
            />
          </div>
        </div>
      </div>
    </aside>
  );
}
