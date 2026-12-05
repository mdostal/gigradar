import { extractDeadlines } from "../inbox/deadlines.js";
import { saveApplicationDeadline } from "../store/application-due.js";

export function recordTrackerDeadlines(gigKey: string, text: string, evidence: string): void {
  const observedAt = new Date().toISOString();
  for (const deadline of extractDeadlines(text)) {
    saveApplicationDeadline(gigKey, { ...deadline, source: "tracker", evidence, observedAt });
  }
}
