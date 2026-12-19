import { useEffect, useState } from "react";
import { Check, Code2, FileCode, Network } from "lucide-react";
import { kindLabel } from "../../lib/format";
import { fetchNodeDetail } from "../../lib/nodes";
import { changeKindLabel } from "../../lib/prReview";
import type {
  AgentId,
  AgentInfo,
  AnnotationRecord,
  LanguageSetting,
  SymbolChange,
} from "../../types/wire";
import { KindGlyph } from "../KindGlyph";
import { PathText } from "../PathText";
import { ChangePurpose } from "./ChangePurpose";

interface ReviewDetailProps {
  worktreePath: string;
  symbol: SymbolChange;
  reviewed: boolean;
  onToggleReviewed: () => void;
  onOpenSymbol: (id: string) => void;
  /** Opens the symbol in the full program graph (Graph view). */
  onOpenInGraph: (id: string) => void;
  onOpenPreview: (filePath: string, line?: number | null, endLine?: number | null) => void;
  liveRecord?: { symbolId: string; record: AnnotationRecord; tick: number } | null;
  onRecord?: (symbolId: string, record: AnnotationRecord) => void;
  agents: AgentInfo[];
  agentsLoading: boolean;
  agentsError: string | null;
  selectedAgent: AgentId | null;
  model: string | null;
  language: LanguageSetting | null;
  refreshTick: number;
  flash: boolean;
}

type MainIndexState = "checking" | "available" | "missing";

/** Detail card for the focused changed symbol: header/actions, AI purpose, and line diff. */
export function ReviewDetail({
  worktreePath,
  symbol,
  reviewed,
  onToggleReviewed,
  onOpenSymbol,
  onOpenInGraph,
  onOpenPreview,
  liveRecord = null,
  onRecord,
  agents,
  agentsLoading,
  agentsError,
  selectedAgent,
  model,
  language,
  refreshTick,
  flash,
}: ReviewDetailProps) {
  const node = symbol.node;
  const [mainIndex, setMainIndex] = useState<MainIndexState>("checking");

  // Lazily check whether this symbol exists in the main checkout's index.
  useEffect(() => {
    let alive = true;
    setMainIndex("checking");
    fetchNodeDetail(node.id)
      .then(() => {
        if (alive) setMainIndex("available");
      })
      .catch(() => {
        if (alive) setMainIndex("missing");
      });
    return () => {
      alive = false;
    };
  }, [node.id, symbol.change, refreshTick]);

  const title = node.qualifiedName || node.name;
  const openSymbol = () => onOpenPreview(node.filePath, node.startLine, node.endLine);

  return (
    <section
      className={`review-detail${flash ? " is-flash" : ""}`}
      aria-label={`Focused change: ${node.name}`}
    >
      <header className="review-detail-head">
        <div className="review-detail-main">
          <div className="review-detail-title-row">
            <KindGlyph kind={node.kind} size="sm" />
            <h2 className="review-detail-name" title={title}>
              {node.name}
            </h2>
            <span className={`review-badge is-${symbol.change}`}>
              {changeKindLabel(symbol.change)}
            </span>
            <span className="review-stats">
              <span className="review-add">+{symbol.additions}</span>{" "}
              <span className="review-del">−{symbol.deletions}</span>
            </span>
          </div>
          <div className="review-detail-loc">
            <PathText
              path={node.filePath}
              line={node.startLine}
              maxDirChars={42}
              className="review-detail-path"
            />
            <span className="dot-sep" aria-hidden="true">
              ·
            </span>
            <span>{kindLabel(node.kind)}</span>
            {node.signature ? (
              <>
                <span className="dot-sep" aria-hidden="true">
                  ·
                </span>
                <code className="review-detail-sig" title={node.signature}>
                  {node.signature}
                </code>
              </>
            ) : null}
          </div>
        </div>

        <div className="review-detail-actions">
          <button
            type="button"
            className={`btn btn-ghost btn-sm review-mark-btn${reviewed ? " is-reviewed" : ""}`}
            aria-pressed={reviewed}
            onClick={onToggleReviewed}
            title={reviewed ? "Mark as not reviewed" : "Mark this change as reviewed"}
          >
            <Check size={13} aria-hidden="true" /> {reviewed ? "Reviewed" : "Mark reviewed"}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={openSymbol}
            title={`Open ${node.filePath} in the file preview`}
          >
            <FileCode size={13} aria-hidden="true" /> Open file
          </button>
          {mainIndex === "available" ? (
            <>
              <button
                type="button"
                className="btn btn-quiet btn-sm"
                onClick={() => onOpenSymbol(node.id)}
                title="Open this symbol in Symbol view (current checkout)"
              >
                <Code2 size={13} aria-hidden="true" /> Open in Symbol view
              </button>
              <button
                type="button"
                className="btn btn-quiet btn-sm"
                onClick={() => onOpenInGraph(node.id)}
                title="See this symbol in the full program graph"
              >
                <Network size={13} aria-hidden="true" /> Open in full graph
              </button>
            </>
          ) : mainIndex === "missing" ? (
            <span className="review-mainindex-note">Not in the main index yet — use Open file</span>
          ) : null}
        </div>
      </header>

      <ChangePurpose
        key={`${worktreePath}:${node.id}:${language ?? ""}`}
        worktreePath={worktreePath}
        symbol={node}
        agents={agents}
        agentsLoading={agentsLoading}
        agentsError={agentsError}
        selectedAgent={selectedAgent}
        model={model}
        language={language}
        onOpenPreview={onOpenPreview}
        liveRecord={liveRecord}
        onRecord={onRecord}
      />

      <section className="review-block review-changes-block" aria-label="What changed">
        <div className="review-block-head">
          <div className="section-label">What changed</div>
          <span className="review-stats">
            <span className="review-add">+{symbol.additions}</span>{" "}
            <span className="review-del">−{symbol.deletions}</span>
          </span>
        </div>
        {symbol.diff.length === 0 ? (
          <div className="review-diff-empty">
            No line-level diff was captured for this symbol.
          </div>
        ) : (
          <div
            className="review-difflines"
            role="region"
            aria-label={`Diff for ${node.name}`}
            tabIndex={0}
          >
            <div className="review-difflines-inner">
              {symbol.diff.map((line, i) => (
                <div key={i} className={`review-diffline is-${line.kind}`}>
                  <span className="review-diffline-num" aria-hidden="true">
                    {line.oldLine ?? ""}
                  </span>
                  <span className="review-diffline-num" aria-hidden="true">
                    {line.newLine ?? ""}
                  </span>
                  <span className="review-diffline-sign" aria-hidden="true">
                    {line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}
                  </span>
                  <span className="review-diffline-text">{line.text || " "}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>
    </section>
  );
}
