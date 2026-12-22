import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, Check, Copy, RotateCcw } from "lucide-react";
import { t } from "../i18n";

interface ErrorBoundaryProps {
  children: ReactNode;
  /** Optional label shown in diagnostics, e.g. "Inspector" or "Review view". */
  label?: string;
  /** Called before clearing the error state (useful to reset view-local state). */
  onReset?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
  copied: boolean;
}

/**
 * Catches render/lifecycle errors in a subtree and shows a recoverable fallback
 * instead of crashing the whole window. Diagnostics can be copied for bug reports.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, copied: false };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error, copied: false };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[WeCode] view crashed", this.props.label ?? "app", error, info.componentStack);
  }

  private handleRetry = () => {
    this.props.onReset?.();
    this.setState({ error: null, copied: false });
  };

  private handleReload = () => {
    window.location.reload();
  };

  private handleCopy = () => {
    const error = this.state.error;
    const details = [
      `WeCode error${this.props.label ? ` (${this.props.label})` : ""}`,
      error?.message ?? String(error ?? "Unknown error"),
      error?.stack ?? "",
      `url: ${window.location.href}`,
      `time: ${new Date().toISOString()}`,
    ].join("\n");
    navigator.clipboard
      ?.writeText(details)
      .then(() => this.setState({ copied: true }))
      .catch(() => {
        // Clipboard unavailable; recovery buttons still work.
      });
  };

  render() {
    const { error, copied } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="error-boundary" role="alert">
        <div className="error-boundary-card">
          <span className="error-boundary-icon" aria-hidden="true">
            <AlertTriangle size={20} />
          </span>
          <h2 className="error-boundary-title">{t("This view hit a snag")}</h2>
          <p className="error-boundary-text">
            {t("The rest of WeCode is still running. Reload this view, or copy the error details for a bug report.")}
          </p>
          <pre className="error-boundary-detail">{error.message || String(error)}</pre>
          <div className="error-boundary-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={this.handleRetry}>
              <RotateCcw size={13} aria-hidden="true" /> {t("Reload view")}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={this.handleReload}>
              {t("Reload window")}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={this.handleCopy}>
              {copied ? (
                <>
                  <Check size={13} aria-hidden="true" /> {t("Copied")}
                </>
              ) : (
                <>
                  <Copy size={13} aria-hidden="true" /> {t("Copy error")}
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
