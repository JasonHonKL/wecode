import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { useI18n } from "../i18n";
import type { ToastItem } from "../types/ui";

interface ToastsProps {
  toasts: ToastItem[];
  onDismiss: (id: number) => void;
}

export function Toasts({ toasts, onDismiss }: ToastsProps) {
  const { t } = useI18n();
  if (toasts.length === 0) return null;
  return (
    <div className="toasts" aria-live="polite" aria-atomic="false">
      {toasts.map((item) => (
        <div key={item.id} className={`toast toast--${item.kind}`} role={item.kind === "error" ? "alert" : "status"}>
          {item.kind === "error" ? (
            <AlertCircle size={15} className="toast-icon" />
          ) : item.kind === "success" ? (
            <CheckCircle2 size={15} className="toast-icon" />
          ) : (
            <Info size={15} className="toast-icon" />
          )}
          <span className="toast-msg">{item.message}</span>
          <button
            type="button"
            className="toast-close"
            onClick={() => onDismiss(item.id)}
            aria-label={t("Dismiss notification")}
            title={t("Dismiss notification")}
          >
            <X size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}
