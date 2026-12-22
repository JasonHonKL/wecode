// Friendly, localized status + wait-time guidance for agent-backed Explain / Ask runs.
// The backend emits machine status strings ("running agent", "cached") for every streamed
// explain; never show those raw strings in the UI.

import { t } from "../i18n";

/** Maps backend/run status codes to calm, human-readable labels. */
export function friendlyExplainStatus(
  raw: string | null | undefined,
  fallback: string,
  mode: "explain" | "ask" = "explain",
): string {
  const value = (raw ?? "").trim();
  if (!value) return fallback;
  const lower = value.toLowerCase();
  if (lower === "running agent" || lower === "running" || lower === "thinking") {
    return mode === "ask"
      ? t("Reading the code and writing an answer…")
      : t("Reading the code and drafting the explanation…");
  }
  if (lower === "cached") {
    return t("Loaded from the saved brief");
  }
  return value;
}

/** Reassuring support line that changes once a run has been waiting for a while. */
export function explainWaitHint(elapsedSeconds: number): string {
  if (elapsedSeconds >= 45) {
    return t(
      "Still working — complex symbols can take a little longer. Keep waiting, or cancel and try a faster model.",
    );
  }
  return t(
    "Usually takes 15–40 seconds. You can keep reading while it runs, or cancel and try a faster model.",
  );
}

/** Actionable hint shown under failed Explain runs. */
export function explainRetryHint(): string {
  return t(
    "If this keeps failing, switch the agent or model above — faster models respond sooner.",
  );
}
