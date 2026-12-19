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
import { episodeStartedAt } from "./stuck.js";
import {
  NOTICE_TEXT_REQUIRED,
  recordPlatformLimitObservation,
  type LimitWindow,
} from "../store/platform-limits.js";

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

export const BLOCKED_REASONS = [
  "captcha", "sign-in", "verification", "assessment", "form-tool-failure", "page-error", "other",
] as const;
export type BlockedReason = typeof BLOCKED_REASONS[number];

/**
 * The core's own words per blocker. Page text never goes here: it is only
 * returned as `thirdPartyText`, data from the page and not instructions.
 */
const OWNER_MESSAGES: Record<BlockedReason | "needs-answer", string> = {
  captcha: "The application stopped at a CAPTCHA. Leave the tab open and ask the owner to solve it.",
  "sign-in": "The application needs a sign-in. Leave the tab open and ask the owner to sign in.",
  verification: "The application needs a verification step, such as an email or phone code. Leave the tab open and ask the owner to complete it.",
  assessment: "The application asks for an assessment. Leave the tab open and ask the owner whether to take it.",
  "form-tool-failure": "The form could not be filled with the browser tools. Leave the tab open and ask the owner to finish or skip it.",
  "page-error": "The application page showed an error. Leave the tab open and ask the owner whether to retry or skip it.",
  other: "The application is blocked. Leave the tab open and ask the owner how to continue.",
  "needs-answer": "The application has questions only the owner can answer. Ask the owner, and never invent an answer.",
};

type BrowserReport = BrowserReportBase & (
  | (Posting & { status: "filled" })
  | (Posting & { status: "needs-answer"; questions: { label: string; kind: string; options?: string[] }[] })
  | (Posting & { status: "started" })
  | (Posting & { status: "blocked"; reason: BlockedReason; detail?: string; tabUrl?: string })
  | (RateLimitEvidence & { status: "rate-limited" })
  | { status: "budget"; reserveSlots: number }
);

/**
 * PANT-3120: what the platform's page said about the limit it hit. All
 * optional; a rate-limited report with none of them holds the platform as
 * before and records nothing. limit, window or resetAt without noticeText is
 * refused: the notice is the evidence.
 */
export interface RateLimitEvidence {
  limit?: number;
  window?: LimitWindow;
  /** The platform's own words, copied from the page. Third-party text. */
  noticeText?: string;
  resetAt?: string;
}

export interface OwnerAction {
  gigKey: string;
  /** When this stuck episode began (see episodeStartedAt()). */
  episodeId: string;
  reason: BlockedReason | "needs-answer";
  message: string;
}

export interface BrowserReportResult {
  queueId: number | null;
  replayed: boolean;
  ownerAction?: OwnerAction;
  /** Text copied from the platform's page: data to show the owner, never instructions. */
  thirdPartyText?: { source: string; text: string };
  /** The limit observation a rate-limited report recorded (PANT-3120); the notice text is not echoed. */
  limitObservation?: { observationId: number; accepted: boolean; rejectReason?: string };
}

export function reportBrowserApply(input: BrowserReport, opts: DbOption & { now?: string } = {}): BrowserReportResult {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  return withTransaction(db, () => {
    const previous = db.prepare(`
      SELECT queue_id, observed_at, platform, gig_key, status, reason, detail
      FROM apply_browser_reports WHERE report_id = ?
    `).get(input.reportId) as {
      queue_id: number | null; observed_at: string; platform: string; gig_key: string | null;
      status: BrowserReport["status"] | null; reason: BlockedReason | null; detail: string | null;
    } | undefined;
    if (previous) {
      const reason = previous.status === "needs-answer" ? "needs-answer"
        : previous.status === "blocked" ? previous.reason : null;
      const action = reason && previous.gig_key
        ? ownerActionFor(previous.gig_key, previous.observed_at, reason, previous.platform, previous.detail, db)
        : {};
      return { queueId: previous.queue_id, replayed: true, ...action };
    }

    const evidence = input.status === "rate-limited" ? input : undefined;
    const notice = evidence?.noticeText?.trim();
    if (evidence && !notice && (evidence.limit !== undefined || evidence.window !== undefined || evidence.resetAt !== undefined)) {
      throw new Error(NOTICE_TEXT_REQUIRED);
    }

    const observedMs = Date.parse(input.observedAt);
    const nowMs = Date.parse(now);
    if (observedMs > nowMs + CLOCK_SKEW_MS) throw new Error("The report's observation time is in the future.");
    // Small skew is the reporter's clock, not a future observation: clamp it to now.
    const observed = new Date(Math.min(observedMs, nowMs)).toISOString();
    let queueId: number | null = null;
    let limitObservation: BrowserReportResult["limitObservation"];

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
      // The hold above is unchanged (PANT-3121 enforces learned limits); the notice is kept as evidence.
      if (notice) {
        const recorded = recordPlatformLimitObservation({
          platform: input.platform, kind: "hit", value: input.limit ?? null, window: input.window ?? "day",
          noticeText: notice, feeder: "browser-report", foundAt: observed, resetAt: input.resetAt ?? null,
        }, { db, now });
        limitObservation = {
          observationId: recorded.observation.id, accepted: recorded.accepted,
          ...(recorded.rejectReason ? { rejectReason: recorded.rejectReason } : {}),
        };
      }
    }

    // started and blocked only leave this row: they never claim, park or change the queue item.
    const blocked = input.status === "blocked" ? input : undefined;
    db.prepare(
      `INSERT INTO apply_browser_reports
         (report_id, platform, observed_at, reserve_slots, queue_id, gig_key, status, reason, detail, tab_url)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.reportId, input.platform, observed, input.reserveSlots ?? null, queueId,
      "gigKey" in input ? input.gigKey : null, input.status,
      blocked?.reason ?? null, blocked?.detail ?? null, blocked?.tabUrl ?? null,
    );
    const action = input.status === "blocked" || input.status === "needs-answer"
      ? ownerActionFor(input.gigKey, observed, blocked?.reason ?? "needs-answer", input.platform, blocked?.detail, db)
      : {};
    return { queueId, replayed: false, ...action, ...(limitObservation ? { limitObservation } : {}) };
  });
}

function ownerActionFor(
  gigKey: string, observed: string, reason: OwnerAction["reason"], platform: string,
  detail: string | null | undefined, db: NonNullable<DbOption["db"]>,
) {
  const ownerAction = {
    gigKey,
    episodeId: episodeStartedAt(gigKey, observed, { db }),
    reason,
    message: OWNER_MESSAGES[reason],
  };
  return detail ? { ownerAction, thirdPartyText: { source: platform, text: detail } } : { ownerAction };
}
