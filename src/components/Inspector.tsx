import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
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
  X,
} from "lucide-react";
import { copyToClipboard, formatNumber, kindLabel } from "../lib/format";
import { normalizeFolderPath, summarizeFolder } from "../lib/tree";
import { findContainingParent } from "../lib/nodes";
import { useNodeDetail } from "../hooks/useNodeDetail";
import { useResizablePanel } from "../hooks/useResizablePanel";
import { toggleWatchPanel, useAgentWorkspace } from "../lib/agentWorkspace";
import type {
  AgentId,
  AgentInfo,
  Citation,
  FileTreeNode,
  MapPayload,
  TargetKind,
} from "../types/wire";
import type { Selection } from "../types/ui";
import { AskPanel } from "./AskPanel";
import { BriefPanel } from "./BriefPanel";
import { KindGlyph } from "./KindGlyph";
import { PanelResizeHandle } from "./PanelResizeHandle";
import { PathText } from "./PathText";

interface AgentProps {
  agents: AgentInfo[];
  agentsLoading: boolean;
  agentsError: string | null;
  selectedAgent: AgentId | null;
  onChooseAgent: (id: AgentId) => void;
  onRefreshAgents: () => void;
}

interface InspectorProps extends AgentProps {
  selection: Selection;
  canBack: boolean;
  canForward: boolean;
  onBack: () => void;
  onForward: () => void;
  onClose: () => void;
  onCollapse?: () => void;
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
      title={copied ? "Copied" : `Copy path (${text})`}
      aria-label="Copy path"
    >
      {copied ? <Check size={13} /> : <Copy size={13} />}
    </button>
  );
}

function Docstring({ text }: { text: string }) {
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
          {expanded ? "Less" : "More"}
        </button>
      ) : null}
    </div>
  );
}

interface TargetPanelsProps extends AgentProps {
  tab: InspectorTab;
  panelKeyBase: string;
  targetKind: TargetKind;
  targetId: string;
  targetName: string;
  onNavigateCitation: (citation: Citation) => void;
}

/** Both panels stay mounted (inactive one is hidden) so in-flight streams survive tab switches. */
function TargetPanels({
  tab,
  panelKeyBase,
  targetKind,
  targetId,
  targetName,
  agents,
  agentsLoading,
  agentsError,
  selectedAgent,
  onChooseAgent,
  onRefreshAgents,
  onNavigateCitation,
}: TargetPanelsProps) {
  return (
    <div className="insp-panels">
      <div
        className="insp-tabpanel"
        id="insp-panel-explain"
        role="tabpanel"
        aria-labelledby="insp-tab-explain"
        hidden={tab !== "explain"}
      >
        <BriefPanel
          key={`brief-${panelKeyBase}`}
          targetKind={targetKind}
          targetId={targetId}
          targetName={targetName}
          agents={agents}
          agentsLoading={agentsLoading}
          agentsError={agentsError}
          selectedAgent={selectedAgent}
          onChooseAgent={onChooseAgent}
          onRefreshAgents={onRefreshAgents}
          onNavigateCitation={onNavigateCitation}
        />
      </div>
      <div
        className="insp-tabpanel"
        id="insp-panel-ask"
        role="tabpanel"
        aria-labelledby="insp-tab-ask"
        hidden={tab !== "ask"}
      >
        <AskPanel
          key={`ask-${panelKeyBase}`}
          targetKind={targetKind}
          targetId={targetId}
          targetName={targetName}
          agents={agents}
          selectedAgent={selectedAgent}
          onNavigateCitation={onNavigateCitation}
          active={tab === "ask"}
        />
      </div>
    </div>
  );
}

interface NodeTargetProps extends AgentProps {
  id: string;
  tab: InspectorTab;
  onFocusInGraph: (id: string) => void;
  onOpenSymbol: (id: string) => void;
  onOpenFileNode: (filePath: string, fileNodeId: string | null) => void;
  onNavigateCitation: (citation: Citation) => void;
}

function NodeTarget({
  id,
  tab,
  agents,
  agentsLoading,
  agentsError,
  selectedAgent,
  onChooseAgent,
  onRefreshAgents,
  onFocusInGraph,
  onOpenSymbol,
  onOpenFileNode,
  onNavigateCitation,
}: NodeTargetProps) {
  const { detail, loading, error, reload } = useNodeDetail(id);

  if (!detail && loading) {
    return (
      <>
        <div className="insp-head insp-head--skeleton" aria-label="Loading symbol">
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
        <div className="insp-divider" />
      </>
    );
  }

  if (!detail) {
    return (
      <div className="insp-error">
        <AlertTriangle size={18} className="insp-error-icon" />
        <div className="insp-error-title">Couldn’t load this symbol</div>
        <div className="insp-error-text">{error ?? "It may have been removed by a reindex."}</div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={reload}>
          <RefreshCw size={12} /> Retry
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
      ? `${node.filePath} — open the file node`
      : `${node.filePath}:${node.startLine} — open the file node`;

  return (
    <>
      <header className="insp-head">
        <div className="insp-head-top">
          <KindGlyph kind={node.kind} size="md" />
          <div className="insp-head-titles">
            <h2 className="insp-name" title={qualified}>
              {node.name}
            </h2>
            <div className="insp-meta">
              <span className="insp-kind">{kindLabel(node.kind)}</span>
              {node.isExported ? <span className="insp-flag">exported</span> : null}
              {node.isAsync ? <span className="insp-flag">async</span> : null}
            </div>
          </div>
          <div className="insp-actions">
            <button
              type="button"
              className="icon-btn icon-btn--sm insp-action-btn"
              onClick={() => onFocusInGraph(node.id)}
              title="Focus in graph"
              aria-label="Focus in graph"
            >
              <Crosshair size={14} />
            </button>
            <button
              type="button"
              className="icon-btn icon-btn--sm insp-action-btn"
              onClick={() => onOpenSymbol(node.id)}
              title="View code"
              aria-label="View code in Symbol view"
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
              title={`Open containing ${kindLabel(containingClass.kind)} ${containingClass.qualifiedName || containingClass.name}`}
            >
              in <KindGlyph kind={containingClass.kind} size="xs" />
              <span className="insp-parent-name">{containingClass.name}</span>
            </button>
          ) : null}
        </div>
        {node.signature ? <pre className="insp-signature">{node.signature}</pre> : null}
        {node.docstring ? <Docstring text={node.docstring} /> : null}
      </header>

      <div className="insp-divider" />

      <TargetPanels
        tab={tab}
        panelKeyBase={`node:${node.id}`}
        targetKind="node"
        targetId={node.id}
        targetName={node.name}
        agents={agents}
        agentsLoading={agentsLoading}
        agentsError={agentsError}
        selectedAgent={selectedAgent}
        onChooseAgent={onChooseAgent}
        onRefreshAgents={onRefreshAgents}
        onNavigateCitation={onNavigateCitation}
      />
    </>
  );
}

interface FolderTargetProps extends AgentProps {
  path: string;
  tab: InspectorTab;
  projectName: string;
  root: FileTreeNode;
  map: MapPayload | null;
  onOpenFolderInMap: (path: string) => void;
  onOpenFileNode: (filePath: string, fileNodeId: string | null) => void;
  onNavigateCitation: (citation: Citation) => void;
}

function FolderTarget({
  path,
  tab,
  projectName,
  root,
  map,
  agents,
  agentsLoading,
  agentsError,
  selectedAgent,
  onChooseAgent,
  onRefreshAgents,
  onOpenFolderInMap,
  onOpenFileNode,
  onNavigateCitation,
}: FolderTargetProps) {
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
    <>
      <header className="insp-head">
        <div className="insp-head-top">
          <KindGlyph kind="folder" size="md" />
          <div className="insp-head-titles">
            <h2 className="insp-name" title={label}>
              {displayName}
            </h2>
            <div className="insp-meta">
              <span className="insp-kind">folder</span>
            </div>
          </div>
          <div className="insp-actions">
            <button
              type="button"
              className="icon-btn icon-btn--sm insp-action-btn"
              onClick={() => onOpenFolderInMap(folderPath)}
              title="Show in map"
              aria-label="Show in module map"
            >
              <MapIcon size={14} />
            </button>
            <CopyPathButton text={folderPath} />
          </div>
        </div>
        <div className="insp-folder-path" title={isRoot ? "Project root" : folderPath}>
          {isRoot ? "Project root (.)" : <PathText path={folderPath} maxDirChars={26} />}
        </div>
        <div className="insp-folder-stats">
          <div>
            <span className="ifs-num">{formatNumber(fileCount)}</span>
            <span className="ifs-label">files</span>
          </div>
          <div>
            <span className="ifs-num">{formatNumber(symbolCount)}</span>
            <span className="ifs-label">symbols</span>
          </div>
          {module ? (
            <div>
              <span className="ifs-num">{formatNumber(module.dependents)}</span>
              <span className="ifs-label">dependents</span>
            </div>
          ) : null}
        </div>

        {module && Array.isArray(module.files) && module.files.length > 0 ? (
          <div className="insp-folder-files">
            <div className="iff-head">
              <span className="section-label">Files in this module</span>
              <span className="iff-count">{module.files.length}</span>
            </div>
            <div className="iff-list">
              {module.files.slice(0, 10).map((f) => (
                <button
                  key={f.path}
                  type="button"
                  className="iff-row"
                  onClick={() => onOpenFileNode(f.path, null)}
                  title={`Open ${f.path}`}
                >
                  <FileCode size={12} className="iff-icon" />
                  <PathText className="iff-path" path={f.path} maxDirChars={14} />
                </button>
              ))}
              {module.files.length > 10 ? (
                <div className="iff-more">+{module.files.length - 10} more files</div>
              ) : null}
            </div>
          </div>
        ) : null}
      </header>

      <div className="insp-divider" />

      <TargetPanels
        tab={tab}
        panelKeyBase={`folder:${folderPath}`}
        targetKind={"folder" as TargetKind}
        targetId={folderPath}
        targetName={label}
        agents={agents}
        agentsLoading={agentsLoading}
        agentsError={agentsError}
        selectedAgent={selectedAgent}
        onChooseAgent={onChooseAgent}
        onRefreshAgents={onRefreshAgents}
        onNavigateCitation={onNavigateCitation}
      />
    </>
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
  onRefreshAgents,
  canBack,
  canForward,
  onBack,
  onForward,
  onClose,
  onCollapse,
  onFocusInGraph,
  onOpenSymbol,
  onOpenFileNode,
  onOpenFolderInMap,
  onNavigateCitation,
  root,
  map,
  projectName,
}: InspectorProps) {
  const targetKind: TargetKind = selection.kind === "node" ? "node" : "folder";
  const targetId = selection.kind === "node" ? selection.id : selection.path;
  const targetKey = `${targetKind}:${targetId}`;
  const [tab, setTab] = useState<InspectorTab>("explain");
  const agentWs = useAgentWorkspace();
  const { width, dragging, handleProps } = useResizablePanel({
    storageKey: "wecode.inspectorWidth",
    defaultWidth: 384,
    min: 320,
    max: 680,
    edge: "left",
    label: "Resize inspector",
  });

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
      aria-label="Inspector"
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
            title="Back to previous selection"
            aria-label="Back to previous selection"
          >
            <ArrowLeft size={14} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            onClick={onForward}
            disabled={!canForward}
            title="Forward"
            aria-label="Forward"
          >
            <ArrowRight size={14} />
          </button>
        </div>
        <span className="inspector-crumb">{selection.kind === "node" ? "Symbol" : "Folder"}</span>
        <div className="inspector-topbar-actions aw-topbar-actions">
          <button
            type="button"
            className="btn btn-quiet btn-sm insp-switch-watch"
            onClick={() => {
              onClose();
              toggleWatchPanel(true);
            }}
            title="Switch to Multi-Agent PR & Path Coordinator"
          >
            <GitPullRequest size={12} />
            <span>Agents ({agentWs.agents.length})</span>
          </button>
          {onCollapse ? (
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              onClick={onCollapse}
              title="Collapse inspector"
              aria-label="Collapse inspector"
            >
              <PanelRightClose size={14} />
            </button>
          ) : null}
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            onClick={onClose}
            title="Close inspector"
            aria-label="Close inspector"
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div className="insp-tabs" role="tablist" aria-label="Inspector panels" onKeyDown={onTabKeyDown}>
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
          <Sparkles size={14} aria-hidden="true" /> Explain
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
          <MessageSquareText size={14} aria-hidden="true" /> Ask
        </button>
      </div>

      <div className="inspector-scroll" key={targetKey}>
        {selection.kind === "node" ? (
          <NodeTarget
            id={selection.id}
            tab={tab}
            agents={agents}
            agentsLoading={agentsLoading}
            agentsError={agentsError}
            selectedAgent={selectedAgent}
            onChooseAgent={onChooseAgent}
            onRefreshAgents={onRefreshAgents}
            onFocusInGraph={onFocusInGraph}
            onOpenSymbol={onOpenSymbol}
            onOpenFileNode={onOpenFileNode}
            onNavigateCitation={onNavigateCitation}
          />
        ) : (
          <FolderTarget
            path={selection.path}
            tab={tab}
            projectName={projectName}
            root={root}
            map={map}
            agents={agents}
            agentsLoading={agentsLoading}
            agentsError={agentsError}
            selectedAgent={selectedAgent}
            onChooseAgent={onChooseAgent}
            onRefreshAgents={onRefreshAgents}
            onOpenFolderInMap={onOpenFolderInMap}
            onOpenFileNode={onOpenFileNode}
            onNavigateCitation={onNavigateCitation}
          />
        )}
      </div>
    </aside>
  );
}
