import { extractAssessment } from "../assessments/briefing.js";
import { extractDeadlines } from "../inbox/deadlines.js";
import { saveApplicationDeadline } from "../store/application-due.js";
import { hasEarlyStage, saveAssessmentRequest } from "../store/assessments.js";

export function recordTrackerDeadlines(gigKey: string, text: string, evidence: string): void {
  const observedAt = new Date().toISOString();
  const details = extractAssessment(text, { board: true });
  if (details) {
    // Board URLs can contain tokens. Keep only the board and application identity.
    const board = new URL(evidence).hostname;
    const earlyStage = hasEarlyStage(gigKey, observedAt, {});
    saveAssessmentRequest({
      source: "tracker", key: JSON.stringify([gigKey, board, details.format, details.platform]),
      gigKey, evidence: board, observedAt,
      details: earlyStage ? extractAssessment(text, { board: true, earlyStage }) ?? details : details,
    });
  }
  for (const deadline of extractDeadlines(text)) {
    if (deadline.kind === "assessment" && details) continue;
    saveApplicationDeadline(gigKey, { ...deadline, source: "tracker", evidence, observedAt });
  }
}
