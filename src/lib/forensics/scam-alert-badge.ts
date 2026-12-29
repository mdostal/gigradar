// One label, tone and tooltip for a counterparty scam alert (PANT-2905), so
// the dashboard (src/app) and the MCP Apps view (src/mcp/apps) say the same
// thing. evaluateScamAlertGate() only returns a warning for a high-risk or
// caution verdict, or for a counterparty the user blocked, so the badge must
// read "Blocked" for a blocked one whatever its verdict: before this, a
// blocked counterparty with a "verified" verdict showed a green "Verified".
import type { ScamAlertSummary } from "../types.js";

export type ScamAlertTone = "danger" | "warn" | "ok" | "muted";

export interface ScamAlertBadge {
  /** Short text for the badge. Plain text: no emoji, the tone carries colour. */
  label: string;
  tone: ScamAlertTone;
  /** Every signal as "label: detail", one per line, for a tooltip. */
  title: string;
}

export function scamAlertBadge(alert: ScamAlertSummary): ScamAlertBadge {
  const title = [
    ...alert.signals.map((s) => `${s.label}: ${s.detail}`),
    ...(alert.dispositionNote ? [`Your note: ${alert.dispositionNote}`] : []),
  ].join("\n");
  if (alert.userDisposition === "blocked") return { label: "Blocked company", tone: "danger", title };
  if (alert.userDisposition === "dismissed") return { label: "Alert dismissed", tone: "muted", title };
  switch (alert.verdict) {
    case "high_risk":
      return { label: "Scam risk", tone: "danger", title };
    case "caution":
      return { label: "Verify company", tone: "warn", title };
    case "verified":
      return { label: "Company verified", tone: "ok", title };
    default:
      return { label: "Company unchecked", tone: "muted", title };
  }
}
