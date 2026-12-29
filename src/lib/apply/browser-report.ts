import { finishReservation } from "../store/apply-reservations.js";
// Browser agents report observations after the fact through MCP. The
// report only changes local records. It never opens a browser or submits.
import { enqueueGigForApply, recordApplyQuestion } from "./apply-loop.js";
import { closePlatformUntilReset, recordApplyResult } from "./queue.js";
import {
  claimApplyItemForReport,
  deferPlatform,
  getDb,
  listApplyQueue,
  startApplyAttempt,
  withTransaction,
  type DbOption,
} from "../store/index.js";
import type { ApplyConfig } from "../types.js";
import { transition, workFor, type Checkpoint } from "../store/stuck-work.js";
import { episodeStartedAt, sweepStuck, listStuckApplications } from "./stuck.js";
import {
  NOTICE_TEXT_REQUIRED,
  recordPlatformLimitObservation,
  type LimitWindow,
  type PlatformLimitObservation,
} from "../store/platform-limits.js";

import { OWNER_MESSAGES, type BlockedReason } from "./blockers.js";
import { signedOutBoard } from "./signed-out.js";
export { BLOCKED_REASONS, type BlockedReason } from "./blockers.js";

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

type Park = { checkpoint?: Omit<Checkpoint, "questionId"> & { holder: string } };

type BrowserReport = BrowserReportBase & (
  | (Posting & { status: "filled" })
  | (Posting & Park & { status: "needs-answer"; questions: { label: string; kind: string; options?: string[] }[] })
  | (Posting & { status: "started" })
  | (Posting & Park & { status: "blocked"; reason: BlockedReason; detail?: string; tabUrl?: string })
  | (RateLimitEvidence & { status: "rate-limited" })
  | { status: "budget"; reserveSlots: number }
  | { status: "signed-in" }
);

/**
 * PANT-3120: what the platform's page said about the limit it hit. All
 * optional; a rate-limited report with none of them holds the platform for a
 * day and records nothing. A valid hit with a reset closes the platform
 * until that reset instead (PANT-3121). limit, window or resetAt without noticeText is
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
  /**
   * #670: on a sign-in block, the board's signed-out stretch. When
   * alreadyReported is true an earlier report asked the owner, so this one
   * carries no ownerAction: skip the board until it is signed in again.
   */
  signedOut?: { since: string; alreadyReported: boolean };
}

export function reportBrowserApply(input: BrowserReport, opts: DbOption & { now?: string; config?: { apply?: ApplyConfig } } = {}): BrowserReportResult {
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
      const board = reason === "sign-in" ? signedOutBoard(previous.platform, { db }) : null;
      const repeat = !!board && board.reportId !== input.reportId && board.since <= previous.observed_at;
      const action = reason && previous.gig_key && !repeat
        ? ownerActionFor(previous.gig_key, previous.observed_at, reason, previous.platform, previous.detail, db)
        : {};
      const signedOut = board && board.since <= previous.observed_at ? { signedOut: { since: board.since, alreadyReported: repeat } } : {};
      return { queueId: previous.queue_id, replayed: true, ...action, ...signedOut };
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
      let validHit: PlatformLimitObservation | undefined;
      if (notice) {
        const recorded = recordPlatformLimitObservation({
          platform: input.platform, kind: "hit", value: input.limit ?? null, window: input.window ?? "day",
          noticeText: notice, feeder: "browser-report", foundAt: observed, resetAt: input.resetAt ?? null,
        }, { db, now });
        limitObservation = {
          observationId: recorded.observation.id, accepted: recorded.accepted,
          ...(recorded.rejectReason ? { rejectReason: recorded.rejectReason } : {}),
        };
        if (recorded.accepted) validHit = recorded.observation;
      }
      // PANT-3121: a valid hit closes the platform until its stated reset, not later;
      // without a valid reset the hold is a flat day from the observation, as before.
      if (validHit?.resetAt && validHit.resetAt > now) {
        closePlatformUntilReset(input.platform, validHit, { db, now });
      } else {
        const until = new Date(Date.parse(observed) + DAY_MS).toISOString();
        if (until > now) deferPlatform(input.platform, until, { db, now });
      }
    }

    // A blocked report releases capacity without claiming the queue item.
    if (input.status === "blocked") finishReservation(db, input.gigKey, "released");
    const blocked = input.status === "blocked" ? input : undefined;
    db.prepare(
      `INSERT INTO apply_browser_reports
         (report_id, platform, observed_at, reserve_slots, queue_id, gig_key, status, reason, detail, tab_url)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.reportId, input.platform, observed, input.reserveSlots ?? null, queueId,
      "gigKey" in input ? input.gigKey : null, input.status,
      blocked?.reason ?? null, blocked?.detail ?? null, blocked?.checkpoint ? null : blocked?.tabUrl ?? null,
    );
    // #670: a sign-in block inside a stretch an earlier report opened was already put to the owner.
    const board = blocked?.reason === "sign-in" ? signedOutBoard(input.platform, { db }) : null;
    const stretch = board && board.since <= observed ? board : null;
    const repeat = !!stretch && stretch.reportId !== input.reportId;
    const action = (input.status === "blocked" && !repeat) || input.status === "needs-answer"
      ? ownerActionFor(input.gigKey, observed, blocked?.reason ?? "needs-answer", input.platform, blocked?.detail, db)
      : {};
    if (input.status === "blocked" || input.status === "needs-answer" || input.status === "filled") {
      sweepStuck(now, { db, config: opts.config, reporting: true });
    }
    if (input.status === "blocked" || input.status === "needs-answer") {
      const cp = input.checkpoint;
      const auth = input.status === "blocked" && ["sign-in", "verification"].includes(input.reason);
      if (cp || auth) {
        const item = listStuckApplications(now, opts.config, { db }).find(i => i.gigKey === input.gigKey);
        // Historical evidence must never replace a newer page or revive a completed run.
        // For needs-answer the queue adds its own evidence at receipt time.
        const current = item && (item.since === observed || (input.status === "needs-answer" &&
          item.since === now && item.reason === "needs-answer" && !db.prepare(`SELECT 1 FROM apply_browser_reports
            WHERE gig_key=? AND status IN ('blocked','needs-answer','filled') AND observed_at>?`).get(input.gigKey, observed)));
        if (current) {
          const old = workFor(item, db);
          const holder = cp?.holder ?? (old?.lease_until && old.lease_until > now ? old.holder : undefined);
          transition(item, { via: "park", state: holder ? "reopened" : "stuck", holder: holder ?? undefined },
            { db, now, minutes: opts.config?.apply?.stuckLeaseMinutes });
          if (cp) {
            const page = new URL(cp.page);
            if (!["http:", "https:"].includes(page.protocol)) throw new Error("Invalid checkpoint page");
            const snapshot: Checkpoint = { questionId: input.reportId, page: page.origin + page.pathname, tabId: cp.tabId,
              step: cp.step, filledFields: cp.filledFields };
            db.prepare("UPDATE stuck_work SET checkpoint_json=? WHERE gig_key=? AND episode_started_at=?")
              .run(JSON.stringify(snapshot), item.gigKey, item.episodeStartedAt);
          }
          if (input.status === "needs-answer") finishReservation(db, item.gigKey, "released");
        } else if (cp) throw new Error("Cannot park a stale browser observation");
      }
    }
    const signedOut = stretch ? { signedOut: { since: stretch.since, alreadyReported: repeat } } : {};
    return { queueId, replayed: false, ...action, ...(limitObservation ? { limitObservation } : {}), ...signedOut };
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
