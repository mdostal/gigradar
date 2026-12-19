// Browser agents report observations after the fact through MCP. The
// report only changes local records. It never opens a browser or submits.
import { enqueueGigForApply, recordApplyQuestion } from "./apply-loop.js";
import { recordApplyResult } from "./queue.js";
import {
  claimApplyItemForReport,
  deferPlatform,
  getDb,
  listApplyQueue,
  startApplyAttempt,
  withTransaction,
  type DbOption,
} from "../store/index.js";

const DAY_MS = 86_400_000;
/** How far ahead of this clock an observation may be: the browser's clock can run a few minutes fast. */
const CLOCK_SKEW_MS = 10 * 60_000;

interface BrowserReportBase {
  reportId: string;
  observedAt: string;
  platform: string;
  reserveSlots?: number;
}

interface Posting {
  gigKey: string;
  postingUrl?: string;
}

type BrowserReport = BrowserReportBase & (
  | (Posting & { status: "filled" })
  | (Posting & { status: "needs-answer"; questions: { label: string; kind: string; options?: string[] }[] })
  | { status: "rate-limited" }
  | { status: "budget"; reserveSlots: number }
);

export function reportBrowserApply(input: BrowserReport, opts: DbOption & { now?: string } = {}) {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  return withTransaction(db, () => {
    const previous = db.prepare("SELECT queue_id FROM apply_browser_reports WHERE report_id = ?")
      .get(input.reportId) as { queue_id: number | null } | undefined;
    if (previous) return { queueId: previous.queue_id, replayed: true };

    const observedMs = Date.parse(input.observedAt);
    const nowMs = Date.parse(now);
    if (observedMs > nowMs + CLOCK_SKEW_MS) throw new Error("The report's observation time is in the future.");
    // Small skew is the reporter's clock, not a future observation: clamp it to now.
    const observed = new Date(Math.min(observedMs, nowMs)).toISOString();
    let queueId: number | null = null;

    if (input.status === "filled" || input.status === "needs-answer") {
      const existing = listApplyQueue({ gigKey: input.gigKey, platform: input.platform }, { db })[0];
      if (existing && existing.updatedAt > observed && (existing.claimSeq !== null || existing.state !== "queued")) {
        throw new Error("The queue item changed after this observation. Check its current state before reporting again.");
      }
      const item = existing ?? enqueueGigForApply(input.gigKey, {
        db, now, allowDeferredOnCap: true, platform: input.platform, url: input.postingUrl,
      }).item;
      const lane = "browser-agent";
      const claimed = claimApplyItemForReport(item.id, lane, { db, now });
      if (!claimed) throw new Error("The application is finished or has active queue work. Check the current queue item.");

      const attemptId = startApplyAttempt({
        queueId: item.id, gigKey: item.gigKey, platform: item.platform, lane, claimSeq: claimed.claimSeq,
      }, { db, now });
      if (input.status === "needs-answer") {
        for (const question of input.questions) recordApplyQuestion(item, question, { db, now });
      }
      const note = input.status === "filled" ? "Form filled and saved on the platform" : "Waiting for an answer";
      const result = recordApplyResult(item.id, attemptId, { status: input.status, note }, { db, now });
      if (result.ignored) throw new Error(result.reason ?? "The queue item could not be updated.");
      queueId = item.id;
    } else if (input.status === "rate-limited") {
      const until = new Date(Date.parse(observed) + DAY_MS).toISOString();
      if (until > now) deferPlatform(input.platform, until, { db, now });
    }

    db.prepare(
      "INSERT INTO apply_browser_reports (report_id, platform, observed_at, reserve_slots, queue_id) VALUES (?, ?, ?, ?, ?)",
    ).run(input.reportId, input.platform, observed, input.reserveSlots ?? null, queueId);
    return { queueId, replayed: false };
  });
}
