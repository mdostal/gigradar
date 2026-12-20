// The apply queue's policy layer (PANT-1863, PANT-1868), on top of the
// store's apply_queue and apply_attempts (src/lib/store/apply-queue.ts,
// apply-attempts.ts).
//
// Why a queue: a platform stops accepting applications after some number a
// day, so the work has to persist and be drained a day at a time, the
// applications most worth sending first (a draft already written, then
// highest pay). Why a result log: a run that dies mid-way must leave a
// record of every posting it touched, so a restart repeats nothing.
//
// This file decides WHEN an item may be claimed and what a result does to
// the queue. It does not decide whether an application is sent at all
// (that is Config.submitPolicy, src/lib/apply/submit-policy.ts) and it
// drives no browser; whatever applies calls nextApplyItem(), does the
// work, and reports back through recordApplyResult().
import {
  DEFAULT_APPLY_LEASE_MS,
  claimNextApplyItem,
  completeApplyItem,
  deferPlatform,
  finishApplyAttempt,
  getApplyAttempt,
  getApplyItem,
  getDb,
  getGig,
  getPlatformHold,
  listApplyQueue,
  markApplyItemNeedsCheck,
  markInterruptedAttempts,
  platformSubmissionTimes,
  reconcileSubmittedApplyItems,
  reconcileRecordedApplications,
  recoverStaleApplyItems,
  releaseStaleDuplicatePending,
  startApplyAttempt,
  withTransaction,
  type ApplyAnswerUsed,
  type ApplyAttemptStatus,
  type DbOption,
  type StoredApplyAttempt,
  type StoredApplyQueueItem,
} from "../store/index.js";
import type { Config } from "../types.js";
import { findDuplicateApplication, type DuplicateApplication } from "./dedupe.js";
import {
  DEFAULT_PLATFORM_RATE_LIMITS,
  nextUtcDayResetIso,
  resolvePlatformRateLimit,
  scoreQueueCandidate,
  windowStartIso,
} from "./pacing.js";

import { privatePayPriority } from "./pay.js";

export { DEFAULT_PLATFORM_RATE_LIMITS };

const DAY_MS = 86_400_000;

/**
 * The most items one nextApplyItem() call will claim and set aside as
 * duplicates before it stops and asks to be called again. The call runs in
 * one write transaction, so it must end whatever the data looks like.
 */
export const MAX_DUPLICATES_PER_CALL = 100;

type ApplyConfigSource = Pick<Config, "apply"> & Partial<Pick<Config, "groups" | "sources" | "profile">>;

function iso(value: string | undefined): string {
  return (value === undefined ? new Date() : new Date(value)).toISOString();
}

/** The platform's effective daily cap (after any configured reserveBuffer), else the built-in default, else null (uncapped). */
export function platformDailyCap(platform: string, config: ApplyConfigSource): number | null {
  return resolvePlatformRateLimit(platform, config)?.effectivePerDay ?? null;
}

/**
 * How many more applications the platform's effective cap allows right now:
 * the effective daily cap minus the applications sent on the platform in the
 * current counting window (`rolling-24h` or `utc-day`), read from the result
 * log and the recorded applications. Never below 0; null for an uncapped platform.
 */
export function remainingToday(platform: string, config: ApplyConfigSource, opts: DbOption & { now?: string } = {}): number | null {
  const limit = resolvePlatformRateLimit(platform, config);
  if (!limit) return null;
  const used = platformSubmissionTimes(platform, windowStartIso(iso(opts.now), limit.resetWindow), opts).length;
  return Math.max(0, limit.effectivePerDay - used);
}

export interface NextApplyItemInput {
  platform: string;
  /** Who is asking; becomes the lease owner. */
  lane?: string;
  config: ApplyConfigSource;
  now?: string;
  /** How long the claim is held before it counts as abandoned. Default 15 minutes; extend it with extendApplyLease(). */
  leaseMs?: number;
}

/** A queue item nextApplyItem() claimed, found to be a duplicate, logged as one and did not hand out. */
export interface SkippedDuplicate {
  item: StoredApplyQueueItem;
  duplicateOf: DuplicateApplication;
}

export type NextApplyItemResult =
  | {
      /**
       * The claimed item, now `running` under the caller's lease. When
       * `item.needsCheck` is true its previous lane died mid-attempt and
       * may have submitted: verify no application exists before filling.
       */
      item: StoredApplyQueueItem;
      reason: null;
      /** Items of any platform whose lane had died, recovered by this call (the claimed item may be one of them). */
      recovered: StoredApplyQueueItem[];
      /** Items this call claimed and recorded as duplicates before reaching this one. */
      duplicates: SkippedDuplicate[];
    }
  | {
      item: null;
      /**
       * - `cap-reached`: the platform's daily cap is used up, by submissions, by items other lanes hold, or by
       *   attempts that were interrupted and not yet verified as not sent.
       * - `deferred`: the platform is on hold after a rate limit, or everything waiting is held back (also
       *   returned, with `availableAt` now, when the call set aside MAX_DUPLICATES_PER_CALL duplicates: call again).
       * - `in-flight`: the only items waiting are gigs being applied to on another platform right now.
       * - `empty`: nothing is waiting on this platform.
       */
      reason: "cap-reached" | "deferred" | "in-flight" | "empty";
      /** The reason in words, for a log line or the person. */
      detail: string;
      /** When to try again, when that is known. */
      availableAt: string | null;
      recovered: StoredApplyQueueItem[];
      duplicates: SkippedDuplicate[];
    };

/**
 * The next item a lane should apply to on a platform, or why there is
 * none. In one transaction: takes back items whose lease expired (marking
 * their attempts, and any old attempt no running item stands behind,
 * `interrupted`), finishes items the result log says were submitted,
 * releases `duplicate-pending` items whose earlier copy went stale, checks
 * the platform's hold and cap, then claims in drain order. Items other
 * lanes are working on count against the cap, and so does an interrupted
 * attempt nobody has verified yet, so neither parallel lanes nor a lane
 * that died after sending can overshoot it. When the cap is used up the
 * only item still handed out is one flagged `needsCheck`: checking it adds
 * no application the cap has not already counted.
 *
 * A claimed item is checked with findDuplicateApplication() before it is
 * handed out. A duplicate is never returned: an attempt is logged for it as
 * `duplicate` (naming the earlier application), the item is finished, or
 * parked as `duplicate-pending` when that application is still in flight,
 * and the next item is claimed instead. That covers what the store knows
 * (recorded applications, the result log, the queue); an item with
 * `needsCheck` still needs the site itself checked. The loop is bounded
 * (MAX_DUPLICATES_PER_CALL) and nothing it sets aside is claimable again
 * within the call.
 *
 * The claim is a lease of `leaseMs`. A lane whose work may outlast it
 * calls extendApplyLease(id, { lane, claimSeq: item.claimSeq }) as a
 * heartbeat; when that returns null the lane has lost the item and must
 * stop. Start the attempt straight after the claim (or pass `claimSeq:
 * item.claimSeq` to startApplyAttempt()): the attempt carries the claim's
 * token, and recordApplyResult() ignores a result from a claim that is no
 * longer the item's.
 */
export function nextApplyItem(input: NextApplyItemInput, opts: DbOption = {}): NextApplyItemResult {
  const db = opts.db ?? getDb();
  const now = iso(input.now);
  const { platform, config } = input;
  return withTransaction(db, () => {
    const recovered = recoverStaleApplyItems(now, { db, maxAttempts: config.apply?.maxAttempts });
    markInterruptedAttempts(now, 0, { db, queueIds: recovered.map((i) => i.id) });
    markInterruptedAttempts(now, input.leaseMs ?? DEFAULT_APPLY_LEASE_MS, { db, detached: true });
    reconcileSubmittedApplyItems(now, { db });
    reconcileRecordedApplications(now, { db });
    releaseStaleDuplicatePending(now, { db });

    const hold = getPlatformHold(platform, { db, now });
    if (hold) {
      return { item: null, reason: "deferred" as const, detail: `${platform}: on hold until ${hold} after a rate limit`, availableAt: hold, recovered, duplicates: [] };
    }

    const limit = resolvePlatformRateLimit(platform, config);
    const cap = limit?.effectivePerDay ?? null;
    let capReached: Extract<NextApplyItemResult, { item: null }> | null = null;
    if (limit && cap !== null) {
      const times = platformSubmissionTimes(platform, windowStartIso(now, limit.resetWindow), { db });
      const inFlight = listApplyQueue({ platform, state: "running" }, { db }).length;
      if (times.length + inFlight >= cap) {
        const freeing = cap > 0 ? times[times.length - cap] : undefined;
        const availableAt =
          cap <= 0
            ? null
            : limit.resetWindow === "utc-day"
              ? nextUtcDayResetIso(now)
              : freeing
                ? new Date(Date.parse(freeing) + DAY_MS).toISOString()
                : null;
        const windowLabel = limit.resetWindow === "utc-day" ? "today (UTC)" : "in the last 24 hours";
        const bufferNote = limit.reserveBuffer > 0 ? ` (${limit.reserveBuffer} held in safety reserve out of ${limit.perDay})` : "";
        capReached = {
          item: null,
          reason: "cap-reached" as const,
          detail:
            `${platform}: ${times.length} of ${cap} applications submitted (or interrupted and not yet verified) ${windowLabel}${bufferNote}` +
            (inFlight > 0 ? `, ${inFlight} in progress` : ""),
          availableAt,
          recovered,
          duplicates: [],
        };
        // perDay 0 (or reserveBuffer >= perDay) switches automated applies off altogether.
        if (cap <= 0) return capReached;
      }
    }

    const hasPrivateFloor = Boolean(
      config.groups?.some((group) => group.needs.engagementProfiles.some((profile) => profile.privateFloor !== undefined)),
    );
    // The composite score is opt-in through `apply.ranking`. Without it the
    // order is dev's: the private pay floor when one is set, else DRAIN_ORDER.
    const useCompositeRanking = config.apply?.ranking !== undefined;
    const nowMs = Date.parse(now);
    const priority = useCompositeRanking
      ? (gigKey: string, needsCheck: boolean, meta?: { payTop: number | null; hasDraft: boolean; createdAt: string }) => {
          const gig = getGig(gigKey, { db });
          return scoreQueueCandidate(
            {
              payTop: meta?.payTop ?? null,
              hasDraft: meta?.hasDraft ?? false,
              createdAt: meta?.createdAt ?? now,
              needsCheck,
            },
            gig,
            config,
            nowMs,
          );
        }
      : hasPrivateFloor
        ? (gigKey: string, needsCheck: boolean) => {
            const gig = getGig(gigKey, { db });
            return needsCheck || !gig ? 0 : privatePayPriority(gig, config);
          }
        : undefined;
    const duplicates: SkippedDuplicate[] = [];
    while (duplicates.length < MAX_DUPLICATES_PER_CALL) {
      // With the cap used up, only an item that may already have been sent is handed out, to be verified.
      const item = claimNextApplyItem({ config, platform, lane: input.lane, leaseMs: input.leaseMs, now, needsCheckOnly: capReached !== null, priority }, { db });
      if (!item) break;
      const duplicateOf = findDuplicateApplication({ gigKey: item.gigKey, company: item.company, role: item.role, queueId: item.id }, { db, now });
      if (!duplicateOf) return { item, reason: null, recovered, duplicates };

      const attemptId = startApplyAttempt({ queueId: item.id, gigKey: item.gigKey, platform, lane: input.lane, claimSeq: item.claimSeq }, { db, now });
      const activity = duplicateOf.inFlight ? "An application is in progress" : "An application was already recorded";
      const company = duplicateOf.company ? ` at ${duplicateOf.company}` : "";
      const outcome = recordApplyResult(
        item.id,
        attemptId,
        {
          status: "duplicate",
          note: `${activity} for ${duplicateOf.title}${company} (${duplicateOf.gigKey}) through ${duplicateOf.channel}.`,
          duplicateOf: duplicateOf.queueId,
        },
        { db, now, config },
      );
      duplicates.push({ item: outcome.item, duplicateOf });
    }
    if (duplicates.length >= MAX_DUPLICATES_PER_CALL) {
      return {
        item: null,
        reason: "deferred" as const,
        detail: `${platform}: ${duplicates.length} duplicates set aside in one call; call again for the next item`,
        availableAt: now,
        recovered,
        duplicates,
      };
    }
    if (capReached) return { ...capReached, duplicates };

    const waiting = listApplyQueue({ platform, state: ["queued", "deferred"] }, { db });
    const ready = waiting.filter((i) => i.notBefore === null || i.notBefore <= now);
    if (ready.length > 0) {
      // Ready but not claimed: the gig is running on another platform (one running row per gig).
      return {
        item: null,
        reason: "in-flight" as const,
        detail: `${platform}: ${ready.length} item(s) waiting on the same gig being applied to on another platform`,
        availableAt: null,
        recovered,
        duplicates,
      };
    }
    const held = waiting.map((i) => i.notBefore!).sort();
    if (held.length > 0) {
      return {
        item: null,
        reason: "deferred" as const,
        detail: `${platform}: ${held.length} item(s) held back until ${held[0]}`,
        availableAt: held[0]!,
        recovered,
        duplicates,
      };
    }
    return { item: null, reason: "empty" as const, detail: `${platform}: nothing waiting in the apply queue`, availableAt: null, recovered, duplicates };
  });
}

export interface ApplyResultInput {
  status: ApplyAttemptStatus;
  /** A short note for the queue item. Defaults to the reasons joined. */
  note?: string;
  /** What was observed after sending. Required for `submitted`. */
  confirmation?: string | null;
  reasons?: string[];
  /** Question labels and answer sources, never answer values. */
  answersUsed?: ApplyAnswerUsed[] | null;
  resumeUsed?: string | null;
  /**
   * `duplicate` only: the queue item findDuplicateApplication() matched
   * (`DuplicateApplication.queueId`). If that item's application is still
   * in flight, this one is parked as `duplicate-pending` rather than
   * finished, and released if the other ends without a submission.
   */
  duplicateOf?: number | null;
  /**
   * The lane checked the site and found no application had been sent for
   * this item. Clears the item's `needsCheck` flag whatever the status
   * (e.g. `closed` or `failed` after the check). Without it, only
   * `submitted` and a finishing `duplicate` clear the flag.
   */
  verifiedNotSent?: boolean;
  /**
   * The submit control was used but no confirmation was seen (report the
   * status as `filled` or `failed`, never `submitted`). Sets the item's
   * sticky `needsCheck` flag whatever the status, and even if this lane
   * had lost the item: from then on the item is treated as in flight by
   * the duplicate check, counts against the platform's daily cap like an
   * interrupted attempt, and is never handed out with `needsCheck: false`
   * until something verifies the outcome.
   */
  outcomeUnknown?: boolean;
  /** Retry this policy-blocked item later without holding the whole platform. */
  policyRetryAt?: string;
}

export interface RecordApplyResultOutcome {
  /** The attempt as logged. Always written, even when the queue ignored the result. */
  attempt: StoredApplyAttempt;
  /** The queue item after the call (unchanged when `ignored`). */
  item: StoredApplyQueueItem;
  /**
   * True when the result was logged but NOT applied to the queue item: the
   * reporting lane had lost its lease, or the item was no longer running.
   * `submitted` is never ignored.
   */
  ignored: boolean;
  reason: string | null;
  /** Items parked as duplicates of this one that went back to the queue because it ended without a submission. */
  released: StoredApplyQueueItem[];
  /** Set when the result was `rate-limited`: the platform is on hold until then. */
  deferredUntil: string | null;
  /** How many items are waiting behind that hold, this one included. */
  deferredCount: number;
}

/**
 * Records how an attempt on a queue item ended: finishes the attempt and
 * moves the queue item to the matching state in ONE transaction, so the
 * log and the queue cannot disagree after a crash.
 *
 * Ownership is by claim, not by lane name. The attempt carries the token
 * of the claim it was started under (`claimSeq`, see startApplyAttempt()),
 * and a result other than `submitted` only changes the queue item if that
 * is still the item's current claim, the attempt's lane (if it named one)
 * still holds the lease, and the attempt was not already written off as
 * `interrupted`; otherwise the attempt is still logged and the outcome
 * says `ignored`. Two unnamed lanes, or two processes sharing a lane name,
 * are told apart by the token. `submitted` is applied whoever reports it.
 *
 * On `rate-limited` the platform is put on hold until the same time next
 * day (24 hours from now), which stops that platform's drain, including
 * for items enqueued later. Pass `config` so `Config.apply.maxAttempts` is
 * honoured.
 *
 * This writes the queue and the result log only. Recording the
 * application itself (`applications`, the gig's status) is
 * recordApplication()'s job, for the caller that observed the submission.
 */
export function recordApplyResult(
  queueId: number,
  attemptId: number,
  result: ApplyResultInput,
  opts: DbOption & { now?: string; config?: ApplyConfigSource } = {},
): RecordApplyResultOutcome {
  const db = opts.db ?? getDb();
  const now = iso(opts.now);
  return withTransaction(db, () => {
    const started = getApplyAttempt(attemptId, { db });
    if (!started) throw new Error(`apply queue: no apply attempt with id ${attemptId}`);
    if (started.queueId !== null && started.queueId !== queueId) {
      throw new Error(`apply queue: attempt ${attemptId} belongs to queue item ${started.queueId}, not ${queueId}`);
    }
    const before = getApplyItem(queueId, { db });
    if (!before) throw new Error(`apply queue: no apply_queue item with id ${queueId}`);

    const rateLimited = result.status === "rate-limited";
    const deferredUntil = rateLimited ? new Date(Date.parse(now) + DAY_MS).toISOString() : null;
    // An attempt already marked interrupted means the item was taken back from its lane.
    const writtenOff = started.status === "interrupted" && result.status !== "submitted";
    const unknown = result.outcomeUnknown === true && result.status !== "submitted";
    const outcome = writtenOff
      ? {
          item: unknown ? markApplyItemNeedsCheck(queueId, { db }) : before,
          ignored: true,
          reason: `attempt ${attemptId} was marked interrupted: its lane no longer holds item ${queueId}`,
          released: [] as StoredApplyQueueItem[],
        }
      : completeApplyItem(
          queueId,
          {
            status: result.status,
            note: result.note ?? (result.reasons?.length ? result.reasons.join("; ") : null),
            lane: started.lane ?? undefined,
            // An attempt on a queue item is held to the claim it was started under, named lane or not.
            claimSeq: started.queueId === null ? undefined : started.claimSeq,
            verifiedNotSent: result.verifiedNotSent,
            outcomeUnknown: unknown,
            notBefore: deferredUntil ?? result.policyRetryAt,
            maxAttempts: opts.config?.apply?.maxAttempts,
            duplicateOf: result.duplicateOf,
          },
          { db, now },
        );
    const attempt = finishApplyAttempt(
      attemptId,
      {
        status: result.status,
        confirmation: result.confirmation,
        // The note is kept in the log too, so the attempt says why on its own.
        reasons: result.note ? [...new Set([result.note, ...(result.reasons ?? [])])] : result.reasons,
        answersUsed: result.answersUsed,
        resumeUsed: result.resumeUsed,
        outcomeUnknown: unknown,
      },
      { db, now },
    );
    // A rate limit is a fact about the platform, whoever saw it.
    const deferredCount = deferredUntil ? deferPlatform(before.platform, deferredUntil, { db, now }) : 0;
    return { attempt, ...outcome, deferredUntil, deferredCount };
  });
}

/** Hosts whose every posting goes through one known application flow. */
const PLATFORM_HOSTS: [suffix: string, platform: string][] = [
  ["greenhouse.io", "greenhouse"],
  ["lever.co", "lever"],
  ["ashbyhq.com", "ashby"],
  ["apply.workable.com", "workable"],
  ["smartrecruiters.com", "smartrecruiters"],
  // PANT-3142: the remaining ATSes a board feed names as the employer's application page.
  ["rippling.com", "rippling"],
  ["rippling-ats.com", "rippling"],
  ["breezy.hr", "breezy"],
  ["theladders.com", "ladders"],
  // PANT-1963: a board-hosted application (Indeed Apply, ZipRecruiter
  // 1-Click) is rate-limited per board, whatever its regional host.
  ["indeed.com", "indeed"],
  ["ziprecruiter.com", "ziprecruiter"],
  ["dice.com", "dice"],
  ["glassdoor.com", "glassdoor"],
];

/**
 * The platform id an application url belongs to, used as the queue's
 * `platform` and the rate-limit key: the known applicant-tracking hosts
 * (boards.greenhouse.io and job-boards.greenhouse.io -> "greenhouse",
 * jobs.lever.co -> "lever", jobs.ashbyhq.com -> "ashby",
 * apply.workable.com -> "workable", jobs.smartrecruiters.com ->
 * "smartrecruiters", ats.rippling.com -> "rippling", <employer>.breezy.hr
 * -> "breezy"), linkedin.com/jobs -> "linkedin-easy-apply", and
 * otherwise the hostname without "www.". "unknown" for something that is
 * not a url.
 */
export function platformForUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "unknown";
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  if (!host) return "unknown";
  for (const [suffix, platform] of PLATFORM_HOSTS) {
    if (host === suffix || host.endsWith(`.${suffix}`)) return platform;
  }
  if ((host === "linkedin.com" || host.endsWith(".linkedin.com")) && /^\/jobs(\/|$)/.test(parsed.pathname)) {
    return "linkedin-easy-apply";
  }
  return host;
}
