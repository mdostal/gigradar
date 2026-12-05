import { createHash } from "node:crypto";
import { extractAssessment } from "../assessments/briefing.js";
import { extractDeadlines } from "../inbox/deadlines.js";
import { saveApplicationDeadline } from "../store/application-due.js";
import { hasEarlyStage, saveAssessmentRequest } from "../store/assessments.js";
import type { DbOption } from "../store/gigs.js";
import type { TrackerRow } from "./tracker.js";

/**
 * Records what a board row says is due: an assessment request (with or
 * without a stored application, so an unplaced row still reaches the due
 * list) and any labelled deadline on the application. `evidence` is the
 * row's page; an assessment request keeps only its host.
 */
export function recordTrackerDeadlines(
  gigKey: string | undefined,
  row: Pick<TrackerRow, "title" | "company" | "stageLabel" | "deadlineText" | "assessmentDomains">,
  evidence: string,
  opts: DbOption & { now?: string } = {},
): void {
  const db = opts.db;
  const observedAt = new Date(opts.now ?? Date.now()).toISOString();
  const text = [row.stageLabel, row.deadlineText].filter(Boolean).join(" ");
  const context = { board: true, domains: row.assessmentDomains };
  const details = extractAssessment(text, context);
  if (details) {
    const url = new URL(evidence);
    const board = url.hostname;
    const rowId = createHash("sha256").update(JSON.stringify([url.pathname, row.title, row.company])).digest("hex");
    const earlyStage = hasEarlyStage(gigKey, observedAt, { db });
    saveAssessmentRequest({
      source: "tracker", key: JSON.stringify([board, rowId, details.format, details.platform]),
      gigKey, evidence: board, observedAt, title: row.title, company: row.company,
      details: earlyStage ? extractAssessment(text, { ...context, earlyStage }) ?? details : details,
    }, { db });
  }
  if (!gigKey) return;
  for (const deadline of extractDeadlines(text)) {
    if (deadline.kind === "assessment" && details) continue;
    saveApplicationDeadline(gigKey, { ...deadline, source: "tracker", evidence, observedAt }, { db });
  }
}
