import { createHash } from "node:crypto";
import { extractAssessment } from "../assessments/briefing.js";
import { extractDeadlines } from "../inbox/deadlines.js";
import { saveApplicationDeadline } from "../store/application-due.js";
import { hasEarlyStage, saveAssessmentRequest } from "../store/assessments.js";

export function recordTrackerDeadlines(
  gigKey: string | undefined,
  row: { title: string; company: string; statusLabel: string; deadlineText?: string; assessmentDomains?: string[] },
  evidence: string,
): void {
  const observedAt = new Date().toISOString();
  const text = [row.statusLabel, row.deadlineText].filter(Boolean).join(" ");
  const context = { board: true, domains: row.assessmentDomains };
  const details = extractAssessment(text, context);
  if (details) {
    const url = new URL(evidence);
    const board = url.hostname;
    const rowId = createHash("sha256").update(JSON.stringify([url.pathname, row.title, row.company])).digest("hex");
    const earlyStage = hasEarlyStage(gigKey, observedAt, {});
    saveAssessmentRequest({
      source: "tracker", key: JSON.stringify([board, rowId, details.format, details.platform]),
      gigKey, evidence: board, observedAt, title: row.title, company: row.company,
      details: earlyStage ? extractAssessment(text, { ...context, earlyStage }) ?? details : details,
    });
  }
  if (!gigKey) return;
  for (const deadline of extractDeadlines(text)) {
    if (deadline.kind === "assessment" && details) continue;
    saveApplicationDeadline(gigKey, { ...deadline, source: "tracker", evidence, observedAt });
  }
}
