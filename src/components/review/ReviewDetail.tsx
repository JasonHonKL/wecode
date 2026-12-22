import { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  Code2,
  FileCode,
  LoaderCircle,
  Network,
  Play,
  ShieldAlert,
  StickyNote,
} from "lucide-react";
import { kindLabel } from "../../lib/format";
import { fetchNodeDetail } from "../../lib/nodes";
import { changeKindLabel } from "../../lib/prReview";
import { RISK_TIER_LABELS, riskReasonsText } from "../../lib/reviewTriage";
import { useI18n } from "../../i18n";
import type {
  AgentId,
  AgentInfo,
  AnnotationRecord,
  ReviewRiskAssessment,
  Settings,
  SymbolChange,
} from "../../types/wire";
import { KindGlyph } from "../KindGlyph";
import { PathText } from "../PathText";
import { ChangePurpose } from "./ChangePurpose";
import { ReviewNotes } from "./ReviewNotes";
import { useDismiss } from "./overlayHooks";

interface ReviewDetailProps {
  worktreePath: string;
  /** Effective base branch for this comparison (threaded to explanations). */
  baseBranch?: string | null;
  symbol: SymbolChange;
  reviewed: boolean;
  onToggleReviewed: () => void;
  onOpenSymbol: (id: string) => void;
  /** Opens the symbol in the full program graph (Graph view). */
  onOpenInGraph: (id: string) => void;
  onOpenPreview: (filePath: string, line?: number | null, endLine?: number | null) => void;
  /** Private note saved locally for this symbol ("" when none). */
  note?: string;
  /** Persists the private note ("" deletes it). */
  onSaveNote?: (next: string) => void;
  liveRecord?: { symbolId: string; record: AnnotationRecord; tick: number } | null;
  onRecord?: (symbolId: string, record: AnnotationRecord) => void;
  agents: AgentInfo[];
  agentsLoading: boolean;
  agentsError: string | null;
  selectedAgent: AgentId | null;
  onChooseAgent: (id: AgentId) => void | Promise<unknown>;
  onUpdateSettings: (patch: Partial<Settings>) => Promise<string | null>;
  model: string | null;
  refreshTick: number;
  flash: boolean;
  /** Deterministic graph-derived risk assessment for this change. */
  risk?: ReviewRiskAssessment | null;
  /** Dispatch a fix order to a worker agent in this worktree. */
  onSendFix?: (note: string) => void;
  fixSending?: boolean;
}

type MainIndexState = "checking" | "available" | "missing";

/** Detail card for the focused changed symbol: header/actions, private note, AI purpose, and line diff. */
export function ReviewDetail({
  worktreePath,
  baseBranch = null,
  symbol,
  reviewed,
  onToggleReviewed,
  onOpenSymbol,
  onOpenInGraph,
  onOpenPreview,
  note = "",
  onSaveNote,
  liveRecord = null,
  onRecord,
  agents,
  agentsLoading,
  agentsError,
  selectedAgent,
  onChooseAgent,
  onUpdateSettings,
  model,
  refreshTick,
  flash,
  risk = null,
  onSendFix,
  fixSending = false,
}: ReviewDetailProps) {
  const { t, lang } = useI18n();
  const node = symbol.node;
  const [mainIndex, setMainIndex] = useState<MainIndexState>("checking");
  const [openMenu, setOpenMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useDismiss(openMenu, () => setOpenMenu(false), menuRef);

  // Lazily check whether this symbol exists in the main checkout's index.
  useEffect(() => {
    let alive = true;
    setOpenMenu(false);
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

  // Close the small Open menu when the focused symbol changes.
  useEffect(() => {
    setOpenMenu(false);
  }, [node.id]);

  const title = node.qualifiedName || node.name;
  const openSymbol = () => onOpenPreview(node.filePath, node.startLine, node.endLine);

  return (
    <section
      className={`review-detail${flash ? " is-flash" : ""}`}
      aria-label={t("Focused change: {name}", { name: node.name })}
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
            {note ? (
              <span className="review-detail-note-flag" title={t("This change has a private note")}>
                <StickyNote size={11} aria-hidden="true" /> {t("Note")}
              </span>
            ) : null}
            {risk ? (
              <span
                className={`review-risk-pill is-${risk.tier}`}
                title={riskReasonsText(risk)}
              >
                {risk.tier === "high" ? <ShieldAlert size={10} aria-hidden="true" /> : null}
                {t(RISK_TIER_LABELS[risk.tier])} · {risk.score}
              </span>
            ) : null}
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
          {risk ? (
            <div className="review-risk-strip" aria-label={t("Risk assessment")}>
              <span className={`review-risk-dot is-${risk.tier}`} aria-hidden="true" />
              <span className="review-risk-reasons">
                {riskReasonsText(risk) || t("Routine change")}
                {risk.failedRules && risk.failedRules.length > 0
                  ? ` · ${t("Failed rules")}: ${risk.failedRules.join(", ")}`
                  : ""}
              </span>
              <span className="review-risk-fan">
                {t("fan-in {in} · fan-out {out}", { in: risk.fanIn, out: risk.fanOut })}
              </span>
            </div>
          ) : null}
        </div>

        <div className="review-detail-actions">
          <button
            type="button"
            className={`btn btn-ghost btn-sm review-mark-btn${reviewed ? " is-reviewed" : ""}`}
            aria-pressed={reviewed}
            onClick={onToggleReviewed}
            title={
              reviewed ? t("Mark as not reviewed") : t("Mark this change as reviewed")
            }
          >
            <Check size={13} aria-hidden="true" />{" "}
            {reviewed ? t("Reviewed") : t("Mark reviewed")}
          </button>
          {note && onSendFix ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm review-send-fix-btn"
              onClick={() => onSendFix(note)}
              disabled={fixSending}
              title={t("Send this note to a worker agent in this worktree to fix")}
            >
              {fixSending ? (
                <LoaderCircle size={12} className="spin" aria-hidden="true" />
              ) : (
                <Play size={12} aria-hidden="true" />
              )}
              {fixSending ? t("Sending…") : t("Send fix to agent")}
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={openSymbol}
            title={t("Open {path} in the file preview", { path: node.filePath })}
          >
            <FileCode size={13} aria-hidden="true" /> {t("Open file")}
          </button>
          {mainIndex === "available" ? (
            <div className="review-open-menu-wrap" ref={menuRef}>
              <button
                type="button"
                className="btn btn-quiet btn-sm review-open-menu-btn"
                aria-haspopup="menu"
                aria-expanded={openMenu}
                onClick={() => setOpenMenu((v) => !v)}
                title={t("Open elsewhere")}
              >
                {t("Open")} <ChevronDown size={12} aria-hidden="true" />
              </button>
              {openMenu ? (
                <div className="popover review-open-menu" role="menu" aria-label={t("Open elsewhere")}>
                  <button
                    type="button"
                    role="menuitem"
                    className="menu-item"
                    onClick={() => {
                      setOpenMenu(false);
                      onOpenSymbol(node.id);
                    }}
                    title={t("Open this symbol in Symbol view (current checkout)")}
                  >
                    <Code2 size={13} aria-hidden="true" /> {t("Open in Symbol view")}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="menu-item"
                    onClick={() => {
                      setOpenMenu(false);
                      onOpenInGraph(node.id);
                    }}
                    title={t("See this symbol in the full program graph")}
                  >
                    <Network size={13} aria-hidden="true" /> {t("Open in full graph")}
                  </button>
                </div>
              ) : null}
            </div>
          ) : mainIndex === "missing" ? (
            <span className="review-mainindex-note">
              {t("Not in the main index yet — use Open file")}
            </span>
          ) : null}
        </div>
      </header>

      {onSaveNote ? (
        <ReviewNotes key={`${node.id}:${node.filePath}`} note={note} onSave={onSaveNote} />
      ) : null}

      <ChangePurpose
        key={`${worktreePath}:${node.id}:${lang}:${baseBranch ?? "auto"}`}
        worktreePath={worktreePath}
        baseBranch={baseBranch}
        symbol={node}
        agents={agents}
        agentsLoading={agentsLoading}
        agentsError={agentsError}
        selectedAgent={selectedAgent}
        onChooseAgent={onChooseAgent}
        onUpdateSettings={onUpdateSettings}
        model={model}
        onOpenPreview={onOpenPreview}
        liveRecord={liveRecord}
        onRecord={onRecord}
      />

      <section className="review-block review-changes-block" aria-label={t("What changed")}>
        <div className="review-block-head">
          <div className="section-label">{t("What changed")}</div>
          <span className="review-stats">
            <span className="review-add">+{symbol.additions}</span>{" "}
            <span className="review-del">−{symbol.deletions}</span>
          </span>
        </div>
        {symbol.diff.length === 0 ? (
          <div className="review-diff-empty">
            {t("No line-level diff was captured for this symbol.")}
          </div>
        ) : (
          <div
            className="review-difflines"
            role="region"
            aria-label={t("Diff for {name}", { name: node.name })}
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
