// The apply queue's policy layer (PANT-1863, PANT-1868), on top of the
// store's apply_queue and apply_attempts (src/lib/store/apply-queue.ts,
// apply-attempts.ts).
//
// Why a queue: a platform stops accepting applications after some number a
// day, so the work has to persist and be drained a day at a time, the
// applications most worth sending first (a draft already written, then
// Why a result log: a run that dies mid-way must leave a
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
  peekOrderedApplyItems,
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
  recordHoldEvent,
  reconcileSubmittedApplyItems,
  reconcileRecordedApplications,
  recoverStaleApplyItems,
  releaseStaleDuplicatePending,
  setPlatformHold,
  startApplyAttempt,
  withTransaction,
  type ApplyAnswerUsed,
  type ApplyAttemptStatus,
  type DbOption,
  type HoldEventInput,
  type StoredApplyAttempt,
  type StoredApplyQueueItem,
  type StoredGig,
} from "../store/index.js";
import { platformLabel } from "../metrics/platform-label.js";
import { persistIssue } from "../notify/issues.js";
import { listPlatformLimitObservations, type PlatformLimitObservation } from "../store/platform-limits.js";
import { CONFIG_SCHEMA_VERSION } from "../config/schema.js";
import { needsPayCheck } from "../matching/comp-detection.js";
import { isFractionalPitchCandidate, isPayUnknown } from "../matching/pay-unknown.js";
import { evaluateCodeFreshness } from "../status/code-freshness.js";
import { findDuplicateApplication, sameCompanyRole, type DuplicateApplication } from "./dedupe.js";
import {
  DEFAULT_PLATFORM_RATE_LIMITS,
  nextUtcDayResetIso,
  resolvePlatformRateLimit,
  windowStartIso,
} from "./pacing.js";

import { finishReservation, reservationPlan, sweepReservations } from "../store/apply-reservations.js";
import { STARTED_WITHOUT_OUTCOME } from "../store/apply-started.js";
import { listStuckApplications } from "./stuck.js";
import { signedOutBoard } from "./signed-out.js";
import { PAY_NOT_POSTED, queueRanking, type ApplyConfigSource, type RankingOptions } from "./queue-ranking.js";
export { buildRankKey } from "./queue-ranking.js";

export { DEFAULT_PLATFORM_RATE_LIMITS };

const DAY_MS = 86_400_000;

/**
 * The most items one nextApplyItem() call will claim and set aside as
 * duplicates before it stops and asks to be called again. The call runs in
 * one write transaction, so it must end whatever the data looks like.
 */
export const MAX_DUPLICATES_PER_CALL = 100;


function iso(value: string | undefined): string {
  return (value === undefined ? new Date() : new Date(value)).toISOString();
}

/**
 * The platform's effective daily cap from config alone (after any configured
 * reserveBuffer), else the built-in default, else null (uncapped). For
 * callers without a db; the claim uses effectivePlatformLimit(), which also
 * reads the learned limits.
 */
export function platformDailyCap(platform: string, config: ApplyConfigSource): number | null {
  return resolvePlatformRateLimit(platform, config)?.effectivePerDay ?? null;
}

/** How the day budget is counted: the merged pacing windows, or the platform's own reset time of day. */
export type PlatformResetWindow = "rolling-24h" | "utc-day" | "platform-reset";

/** A week or month limit a valid observation states, and the submissions in its rolling window. */
export interface PlatformWindowLimit {
  limit: number;
  used: number;
  observationId: number;
}

/**
 * A platform's budget right now (PANT-3121, design-discussion §10.4-10.5):
 * the lower of the owner's setting and the newest valid day-window
 * observation, plus any open hit and the week and month windows.
 */
export interface EffectivePlatformLimit {
  /**
   * min(the owner's perDay or, only when the owner set none, the built-in
   * default; the newest valid day-window observation). Null only when no
   * day limit applies but a week/month window or a closure does.
   */
  hardPerDay: number | null;
  /** max(0, hardPerDay - reserveBuffer), or null with hardPerDay. */
  effectivePerDay: number | null;
  /** From the owner's setting or the default; 0 when only a learned value applies. */
  reserveBuffer: number;
  resetWindow: PlatformResetWindow;
  /** Where hardPerDay came from; null when there is no day limit. */
  source: "config" | "learned" | "default" | null;
  /** The observation hardPerDay came from, when source is learned. */
  observationId?: number;
  /** `platform-reset` only: the binding observation's reset time, whose time of day starts each day window. */
  dayResetAt?: string;
  /** A learned day value above the owner's setting (or the default): shown, not used. */
  learnedHigherIgnored?: number | null;
  week?: PlatformWindowLimit;
  month?: PlatformWindowLimit;
  /** An open valid hit: the platform is closed until its reset, and claimable from then. */
  closedUntil?: string;
  closedByObservationId?: number;
}

const WINDOW_DAYS = { week: 7, month: 30 } as const;

function malformedObservation(o: PlatformLimitObservation, db: NonNullable<DbOption["db"]>, now: string): void {
  // record_platform_limit never stores a discovered row without a value; one that has none is skipped, not guessed at.
  persistIssue({
    severity: "warning",
    source: `platform-limit:${o.platform}`,
    dedupeKey: `platform-limit-malformed:${o.id}`,
    title: "Platform limit observation skipped",
    message: `Observation ${o.id} for ${o.platform} has no value and was not used for the budget.`,
    context: { observationId: o.id, platform: o.platform },
  }, { db, now });
}

/**
 * The platform's budget from the owner's config and the valid learned
 * limits (never rejected, cleared or expired rows, and only browser-fed
 * rows exist in the ledger). A learned value only ever lowers a budget:
 * one above the owner's setting is reported in `learnedHigherIgnored` and
 * not used. The built-in default counts only when the owner set no value.
 * Null when nothing limits the platform. With no valid observations this
 * is the config/default cap of resolvePlatformRateLimit().
 */
export function effectivePlatformLimit(
  platform: string,
  config: ApplyConfigSource,
  opts: DbOption & { now?: string; readOnly?: boolean } = {},
): EffectivePlatformLimit | null {
  const db = opts.db ?? getDb();
  const now = iso(opts.now);
  const observations = listPlatformLimitObservations({ platform }, { db, now });
  return resolveObservedLimit(platform, config, observations, { db, now, readOnly: opts.readOnly });
}

export function resolveObservedLimit(platform: string, config: ApplyConfigSource,
  observations: PlatformLimitObservation[],
  opts: { db: NonNullable<DbOption["db"]>; now: string; readOnly?: boolean; through?: string },
): EffectivePlatformLimit | null {
  const { db, now } = opts;
  const rateLimits = config.apply?.rateLimits;
  const ownerSet = Boolean(rateLimits && Object.hasOwn(rateLimits, platform));
  const base = resolvePlatformRateLimit(platform, config);
  const valued = (window: "day" | "week" | "month") => {
    for (const o of observations) {
      if (o.window !== window) continue;
      if (o.value !== null) return o;
      if (!opts.readOnly && o.kind === "discovered") malformedObservation(o, db, now);
    }
    return undefined;
  };

  const day = valued("day");
  let out: EffectivePlatformLimit | null = base
    ? {
        hardPerDay: base.perDay,
        effectivePerDay: base.effectivePerDay,
        reserveBuffer: base.reserveBuffer,
        resetWindow: base.resetWindow,
        source: ownerSet ? "config" : "default",
      }
    : null;
  if (day) {
    const value = day.value!;
    if (!base || value < base.perDay) {
      const reserveBuffer = base?.reserveBuffer ?? 0;
      out = {
        hardPerDay: value,
        effectivePerDay: Math.max(0, value - reserveBuffer),
        reserveBuffer,
        resetWindow: day.resetAt ? "platform-reset" : (base?.resetWindow ?? "rolling-24h"),
        source: "learned",
        observationId: day.id,
        ...(day.resetAt ? { dayResetAt: day.resetAt } : {}),
        learnedHigherIgnored: null,
      };
    } else {
      out = { ...out!, learnedHigherIgnored: value > base.perDay ? value : null };
    }
  }

  const windows: Partial<Record<"week" | "month", PlatformWindowLimit>> = {};
  for (const window of ["week", "month"] as const) {
    const o = valued(window);
    if (!o) continue;
    const since = new Date(Date.parse(now) - WINDOW_DAYS[window] * DAY_MS).toISOString();
    windows[window] = { limit: o.value!, used: platformSubmissionTimes(platform, since, opts).length, observationId: o.id };
  }
  const hit = observations.find((o) => o.kind === "hit" && o.resetAt !== null && o.resetAt > now);

  if (!out && !windows.week && !windows.month && !hit) return null;
  out ??= { hardPerDay: null, effectivePerDay: null, reserveBuffer: 0, resetWindow: "rolling-24h", source: null };
  return {
    ...out,
    ...windows,
    ...(hit ? { closedUntil: hit.resetAt!, closedByObservationId: hit.id } : {}),
  };
}

/**
 * The day window the budget counts submissions in: `since` for
 * platformSubmissionTimes() (strict `>`), and the next boundary when the
 * window is a fixed day (null for rolling-24h).
 */
export function platformDayWindow(now: string, limit: Pick<EffectivePlatformLimit, "resetWindow" | "dayResetAt">): { since: string; start: string | null; nextReset: string | null } {
  if (limit.resetWindow === "platform-reset" && limit.dayResetAt) {
    const nowMs = Date.parse(now);
    const offset = ((Date.parse(limit.dayResetAt) % DAY_MS) + DAY_MS) % DAY_MS;
    let start = nowMs - (((nowMs % DAY_MS) + DAY_MS) % DAY_MS) + offset;
    if (start > nowMs) start -= DAY_MS;
    return { since: new Date(start - 1).toISOString(), start: new Date(start).toISOString(), nextReset: new Date(start + DAY_MS).toISOString() };
  }
  if (limit.resetWindow === "utc-day") {
    const since = windowStartIso(now, "utc-day");
    return { since, start: new Date(Date.parse(since) + 1).toISOString(), nextReset: nextUtcDayResetIso(now) };
  }
  return { since: windowStartIso(now, "rolling-24h"), start: null, nextReset: null };
}

/**
 * How many more applications the platform's budget allows right now: the
 * least left under the effective day cap (counted on its clock) and any
 * week or month window, 0 while an observed hit keeps the platform closed.
 * Read from the result log and the recorded applications. Never below 0;
 * null for an uncapped platform.
 */
export function remainingToday(platform: string, config: ApplyConfigSource, opts: DbOption & { now?: string; readOnly?: boolean } = {}): number | null {
  const now = iso(opts.now);
  const limit = effectivePlatformLimit(platform, config, { ...opts, now });
  return remainingForLimit(platform, limit, now, opts);
}

function remainingForLimit(platform: string, limit: EffectivePlatformLimit | null, now: string, opts: DbOption) {
  if (!limit) return null;
  if (limit.closedUntil) return 0;
  const left: number[] = [];
  if (limit.effectivePerDay !== null) {
    left.push(limit.effectivePerDay - platformSubmissionTimes(platform, platformDayWindow(now, limit).since, opts).length);
  }
  for (const w of [limit.week, limit.month]) if (w) left.push(w.limit - w.used);
  return left.length > 0 ? Math.max(0, Math.min(...left)) : null;
}

/** Writes a refusal to the hold event log. A failed write is logged without detail and never blocks the claim. */
function logHold(input: HoldEventInput, db: NonNullable<DbOption["db"]>, now: string): void {
  try {
    recordHoldEvent(input, { db, now });
  } catch {
    console.warn(`apply queue: could not record a ${input.limitType} hold event for ${input.platform ?? "a platform"}`);
  }
}

/**
 * Closes the platform until a valid observed hit's reset, exactly (a
 * longer hold is shortened: the platform's stated reset is when it opens
 * again), and raises one warning issue naming the evidence. A second
 * report of the same hit (same platform and reset) raises no second issue
 * while the first is open. Returns how many items wait behind the hold.
 */
export function closePlatformUntilReset(
  platform: string,
  hit: Pick<PlatformLimitObservation, "id" | "resetAt" | "window" | "value" | "foundAt">,
  opts: DbOption & { now?: string } = {},
): number {
  const db = opts.db ?? getDb();
  const now = iso(opts.now);
  if (!hit.resetAt) throw new Error("closePlatformUntilReset needs a hit with a reset time.");
  return withTransaction(db, () => {
    const waiting = setPlatformHold(platform, hit.resetAt!, { db, now });
    persistIssue({
      severity: "warning",
      source: `platform-limit:${platform}`,
      dedupeKey: `platform-limit-hit:${platform}:${hit.resetAt}`,
      title: `Closed until ${hit.resetAt} by an observed limit`,
      message: `${platform} said its limit was reached (observation ${hit.id}). Nothing is applied there until ${hit.resetAt}. ` +
        `If the notice was misread, clear the observation with clear_platform_limit and lift the hold.`,
      context: { observationId: hit.id, platform, window: hit.window, value: hit.value, foundAt: hit.foundAt, resetAt: hit.resetAt },
      notify: { kind: "problem", title: `${platformLabel(platform)}: its application limit is reached, so applying there waits`, body: "" },
    }, { db, now });
    return waiting;
  });
}

/** The newest valid hit on the platform whose reset is still ahead, if any. */
function openHit(platform: string, now: string, db: NonNullable<DbOption["db"]>): PlatformLimitObservation | undefined {
  return listPlatformLimitObservations({ platform }, { db, now }).find((o) => o.kind === "hit" && o.resetAt !== null && o.resetAt > now);
}

/** Which build answers. Only the answering program is judged: an unrelated old client does not stop a run. */
function answeringCore(db: NonNullable<DbOption["db"]>) {
  const { current, processes } = evaluateCodeFreshness({ db, includeRemote: false });
  const self = processes.find((proc) => proc.self);
  // What runs, not what is on disk now.
  const { version, commit } = self ?? current;
  return { version, commit, configSchema: CONFIG_SCHEMA_VERSION, stale: self?.stale ?? false,
    ...(self?.restartStep && { restartStep: self.restartStep }) };
}

/** The most skipped rows a batch names. `skippedSummary` counts them all. */
const MAX_SKIPPED_ROWS = 50;

/** `skippedSummary`: gigs in a level that wait only because the batch is full. */
const BEHIND_LIMIT = "behind the batch limit";

/** How sure the pay of a batch item is. Never a figure, nor how it compares with the owner's floors. */
function payState(gig: StoredGig | undefined): "posted" | "check-pay" | "not-posted" {
  if (needsPayCheck(gig)) return "check-pay";
  return !gig || isPayUnknown(gig) ? "not-posted" : "posted";
}

export function listApplyBatch(config: ApplyConfigSource, input: { platform?: string; limit?: number } = {}, opts: RankingOptions = {}) {
  const db = opts.db ?? getDb();
  const now = iso(opts.now);
  const core = answeringCore(db);
  // Keep budget, queue and stuck evidence consistent across concurrent lanes.
  if (db.isTransaction) return { core, ...previewBatch(config, input, { db, now }) };
  db.exec("BEGIN");
  try {
    return { core, ...previewBatch(config, input, { db, now }) };
  } finally {
    db.exec("ROLLBACK");
  }
}

function previewBatch(config: ApplyConfigSource, input: { platform?: string; limit?: number },
  { db, now }: { db: NonNullable<DbOption["db"]>; now: string }) {
  const snapshot = { db, now, readOnly: true };
  const queue = listApplyQueue({ platform: input.platform }, { db });
  const plan = config.apply?.pacing?.dailyTarget ? reservationPlan(config, db, now) : null;
  const platforms = new Set(input.platform ? [input.platform] : queue.map(q => q.platform));
  const budgets = Array.from(platforms, platform => {
    const limit = effectivePlatformLimit(platform, config, snapshot);
    const left = remainingForLimit(platform, limit, now, snapshot);
    const running = queue.filter(q => q.platform === platform && q.state === "running" && !plan?.live.has(q.gigKey)).length
      + (plan?.platformLive(platform) ?? 0);
    const holdUntil = [getPlatformHold(platform, snapshot), limit?.closedUntil].filter(Boolean).sort().at(-1) ?? null;
    return { platform, remaining: left === null ? null : Math.max(0, left - running),
      cap: limit?.effectivePerDay ?? null, holdUntil, signedOutSince: signedOutBoard(platform, { db, now })?.since ?? null };
  });
  const byPlatform = new Map(budgets.map(b => [b.platform, b]));
  const { items: candidates, skipped } = peekOrderedApplyItems({
    config, now, platform: input.platform, ...queueRanking(config, snapshot),
    skipReason(item, counted) {
      const budget = byPlatform.get(item.platform)!;
      if (budget.holdUntil) return "platform hold";
      // #670: the owner was asked to sign in once; later slots skip the board instead of asking again.
      if (budget.signedOutSince) return "signed out";
      if (budget.remaining === 0 && (!counted || budget.cap === 0)) return "platform cap reached";
      return null;
    },
  }, { db });

  // Simulate the in-flight counts of successive claims without reserving any slots.
  const taken = new Map<string, number>();
  const employers = new Map<string, number>();
  const selected = new Set<string>();
  const selectedRoles: StoredApplyQueueItem[] = [];
  const items = [];
  const behind = new Set<string>();
  for (const { item, levelId, slot, countedCheck, companyKey, remaining } of candidates) {
    const { gigKey, platform, role: title, company, url } = item;
    if (items.length >= (input.limit ?? 20)) {
      if (levelId) behind.add(gigKey);
      continue;
    }
    const used = taken.get(platform) ?? 0;
    const slots = employers.get(companyKey) ?? 0;
    const left = byPlatform.get(platform)!.remaining;
    const refusal = plan?.refusal(gigKey, left === null ? null : left - used);
    const reason = refusal ? refusal.reason : left !== null && used >= left && !countedCheck ? "platform cap reached"
      : remaining !== null && slots >= remaining ? "company cap reached"
      : selected.has(gigKey) || selectedRoles.some(other => sameCompanyRole(item, other))
        || findDuplicateApplication({ gigKey, company, role: title, queueId: item.id }, snapshot)
        ? "duplicate application" : null;
    if (reason) {
      skipped.push({ gigKey, reason });
      continue;
    }
    const levelLabel = config.apply?.priorityLevels?.find(l => l.id === levelId)?.label ?? null;
    const gig = getGig(gigKey, snapshot);
    const pay = payState(gig);
    // The rank key stays inside: its score and floor step would reveal a private floor.
    items.push({ gigKey, platform, title, company, url, levelId, levelLabel,
      order: { place: items.length + 1, levelId, levelLabel: slot === PAY_NOT_POSTED ? "Pay not posted" : levelLabel, pay },
      ...(slot === PAY_NOT_POSTED && { position: PAY_NOT_POSTED as typeof PAY_NOT_POSTED }),
      // "check-pay" is a posted figure to verify; "unknown" (#657) means the listing posts none.
      ...(pay === "check-pay" && { pay }),
      ...(pay === "not-posted" && { pay: "unknown" as const }),
      ...(gig && isFractionalPitchCandidate(gig) && { fractionalPitch: true as const }),
      ...(item.needsCheck && { check: STARTED_WITHOUT_OUTCOME }) });
    plan?.take(gigKey, platform);
    selected.add(gigKey);
    selectedRoles.push(item);
    taken.set(platform, used + 1);
    employers.set(companyKey, slots + 1);
  }
  const reported = new Set([...selected, ...skipped.map(s => s.gigKey)]);
  const episodes = new Map<string, string>();
  for (const stuck of listStuckApplications(now, config, { db })) {
    episodes.set(stuck.gigKey, stuck.episodeStartedAt);
    if ((!input.platform || input.platform === stuck.platformId) && !reported.has(stuck.gigKey)) {
      skipped.push({ gigKey: stuck.gigKey, reason: stuck.reason });
      reported.add(stuck.gigKey);
    }
  }
  const waiting = [...behind].filter(gigKey => !reported.has(gigKey)).length;
  const skippedSummary: Record<string, number> = {};
  for (const { reason, group = reason } of skipped) skippedSummary[group] = (skippedSummary[group] ?? 0) + 1;
  if (waiting) skippedSummary[BEHIND_LIMIT] = waiting;
  // Rows of closed gigs can be many and never change, so they are the first to be left out.
  // A gig that may have been sent needs the run to act, so it comes first.
  const unsettled = ({ reason }: { reason: string }) => reason === STARTED_WITHOUT_OUTCOME;
  const closed = ({ reason }: { reason: string }) => reason.startsWith("gig is ") || reason === "listing unavailable";
  const named = [...skipped.filter(unsettled), ...skipped.filter(s => !unsettled(s) && !closed(s)), ...skipped.filter(closed)]
    .slice(0, MAX_SKIPPED_ROWS).map(({ gigKey, reason }) => {
      // Missing while another run may still be at work on it: nothing to resume yet.
      const episodeId = reason === STARTED_WITHOUT_OUTCOME ? episodes.get(gigKey) : undefined;
      return { gigKey, reason, ...(episodeId && { episodeId }) };
    });
  return { items, budgets, skipped: named, skippedSummary, target: plan?.summary ?? null };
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

/** Recover abandoned work before a read-only peek can rule out an entire platform. */
export function reconcileApplyQueue(config: ApplyConfigSource, { db, now }: Required<DbOption> & { now: string },
  leaseMs = DEFAULT_APPLY_LEASE_MS) {
  return withTransaction(db, () => {
    const recovered = recoverStaleApplyItems(now, { db, maxAttempts: config.apply?.maxAttempts });
    markInterruptedAttempts(now, 0, { db, queueIds: recovered.map((i) => i.id) });
    markInterruptedAttempts(now, leaseMs, { db, detached: true });
    reconcileSubmittedApplyItems(now, { db });
    reconcileRecordedApplications(now, { db });
    releaseStaleDuplicatePending(now, { db });
    return recovered;
  });
}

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
    if (config.apply?.pacing?.dailyTarget) sweepReservations(db, now);
    const recovered = reconcileApplyQueue(config, { db, now }, input.leaseMs);

    const limit = effectivePlatformLimit(platform, config, { db, now });
    const hold = getPlatformHold(platform, { db, now });
    if (hold || limit?.closedUntil) {
      // An observed hit closes the platform until its reset even when no hold row was written (record_platform_limit).
      const until = hold && (!limit?.closedUntil || hold > limit.closedUntil) ? hold : limit!.closedUntil!;
      const byHit = until === limit?.closedUntil;
      const detail = byHit
        ? `${platform}: closed until ${until} by an observed limit (observation ${limit!.closedByObservationId})`
        : `${platform}: on hold until ${until} after a rate limit`;
      logHold({
        limitType: "platform-hit", clock: byHit ? "platform-reset" : "flat-24h", reasonCode: byHit ? "closed-until-reset" : "rate-limited-hold",
        platform, windowStart: until, detail,
      }, db, now);
      return { item: null, reason: "deferred" as const, detail, availableAt: until, recovered, duplicates: [] };
    }

    let capReached: Extract<NextApplyItemResult, { item: null }> | null = null;
    const reached: { hold: HoldEventInput; detail: string; availableAt: string | null; off: boolean }[] = [];
    if (limit) {
      const inFlight = listApplyQueue({ platform, state: "running" }, { db }).length;
      const nowMs = Date.parse(now);
      const fallbackWindow = now.slice(0, 10);
      if (limit.effectivePerDay !== null) {
        const cap = limit.effectivePerDay;
        const window = platformDayWindow(now, limit);
        const times = platformSubmissionTimes(platform, window.since, { db });
        if (times.length + inFlight >= cap) {
          const freeing = cap > 0 ? times[times.length - cap] : undefined;
          const availableAt = cap <= 0 ? null : window.nextReset ?? (freeing ? new Date(Date.parse(freeing) + DAY_MS).toISOString() : null);
          const windowLabel = limit.resetWindow === "utc-day" ? "today (UTC)"
            : limit.resetWindow === "platform-reset" ? `since the platform's reset at ${window.start}` : "in the last 24 hours";
          const bufferNote = limit.reserveBuffer > 0 ? ` (${limit.reserveBuffer} held in safety reserve out of ${limit.hardPerDay})` : "";
          const sourceNote = limit.source === "learned" ? ` (limit from observation ${limit.observationId})` : "";
          const detail =
            `${platform}: ${times.length} of ${cap} applications submitted (or interrupted and not yet verified) ${windowLabel}${bufferNote}${sourceNote}` +
            (inFlight > 0 ? `, ${inFlight} in progress` : "");
          reached.push({
            detail, availableAt, off: cap <= 0,
            hold: {
              limitType: "platform-day", clock: limit.resetWindow, reasonCode: cap <= 0 ? "automation-off" : "cap-reached", platform,
              windowStart: window.start ?? freeing ?? fallbackWindow, detail,
            },
          });
        }
      }
      for (const name of ["week", "month"] as const) {
        const w = limit[name];
        if (!w) continue;
        const span = WINDOW_DAYS[name] * DAY_MS;
        const times = platformSubmissionTimes(platform, new Date(nowMs - span).toISOString(), { db });
        if (times.length + inFlight < w.limit) continue;
        // The slot frees when enough of the counted submissions age out; in-flight ones have no time yet.
        const freeing = times[Math.max(0, times.length + inFlight - w.limit)];
        const detail = `${platform}: ${times.length} of ${w.limit} applications in the last ${WINDOW_DAYS[name]} days (limit from observation ${w.observationId})` +
          (inFlight > 0 ? `, ${inFlight} in progress` : "");
        reached.push({
          detail, off: false,
          availableAt: freeing ? new Date(Date.parse(freeing) + span).toISOString() : null,
          hold: {
            limitType: name === "week" ? "platform-week" : "platform-month", clock: `rolling-${WINDOW_DAYS[name]}d`, reasonCode: "cap-reached",
            platform, windowStart: freeing ?? fallbackWindow, detail,
          },
        });
      }
      if (reached.length > 0) {
        // Every reached limit has to free up before the next claim.
        const availableAt = reached.some((r) => r.availableAt === null) ? null : reached.map((r) => r.availableAt!).sort().at(-1)!;
        capReached = {
          item: null, reason: "cap-reached" as const, detail: reached.map((r) => r.detail).join("; "), availableAt, recovered, duplicates: [],
        };
        // perDay 0 (or reserveBuffer >= perDay) switches automated applies off altogether.
        if (reached.some((r) => r.off)) {
          for (const r of reached) logHold(r.hold, db, now);
          return capReached;
        }
      }
    }

    const plan = config.apply?.pacing?.dailyTarget ? reservationPlan(config, db, now) : null;
    const left = plan?.budget(platform) ?? null;
    let pacingHold: string | undefined;
    const skipReason = plan ? (item: StoredApplyQueueItem) => {
      const refusal = plan.refusal(item.gigKey, left);
      if (!refusal) return null;
      pacingHold = refusal.reason;
      plan.hold(platform, refusal);
      return refusal.reason;
    } : undefined;
    const ranking = queueRanking(config, { db, now });
    const duplicates: SkippedDuplicate[] = [];
    while (duplicates.length < MAX_DUPLICATES_PER_CALL) {
      // With the cap used up, only an item that may already have been sent is handed out, to be verified.
      const item = claimNextApplyItem({ config, platform, lane: input.lane, leaseMs: input.leaseMs, now, needsCheckOnly: capReached !== null, skipReason, ...ranking }, { db });
      if (!item) break;
      const duplicateOf = findDuplicateApplication({ gigKey: item.gigKey, company: item.company, role: item.role, queueId: item.id }, { db, now });
      if (!duplicateOf) {
        plan?.insert(item.gigKey, platform, input.lane ?? "core");
        return { item, reason: null, recovered, duplicates };
      }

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
    if (capReached) {
      for (const r of reached) logHold(r.hold, db, now);
      return { ...capReached, duplicates };
    }

    if (pacingHold) return { item: null, reason: "cap-reached" as const, detail: pacingHold, availableAt: null, recovered, duplicates };
    const queued = listApplyQueue({ platform, state: ["queued", "deferred"] }, { db });
    // A claim passes these over for good, so they are not waiting for a time or another platform.
    const waiting = queued.filter((i) => {
      const gig = i.needsCheck ? undefined : getGig(i.gigKey, { db });
      return !gig || (gig.status === "new" && gig.unavailableSince === null);
    });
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
    const closed = queued.length > 0 ? ` (${queued.length} passed over: the gig is closed or its listing is gone)` : "";
    return { item: null, reason: "empty" as const, detail: `${platform}: nothing waiting in the apply queue${closed}`, availableAt: null, recovered, duplicates };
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
  /** Set when the result was `rate-limited`: the platform is on hold until then (an observed hit's reset, else a day). */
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
 * On `rate-limited` the platform is put on hold until the reset of the
 * newest valid observed hit still ahead (PANT-3121; see
 * closePlatformUntilReset()), else until the same time next day (24 hours
 * from now). Either stops that platform's drain, including for items
 * enqueued later. Pass `config` so `Config.apply.maxAttempts` is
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
    // A valid observed hit closes the platform until its reset; without one the hold is a flat day.
    const hit = rateLimited ? openHit(before.platform, now, db) : undefined;
    const deferredUntil = rateLimited ? hit?.resetAt ?? new Date(Date.parse(now) + DAY_MS).toISOString() : null;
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
    if (!outcome.ignored || result.status === "submitted") {
      finishReservation(db, before.gigKey, result.status === "submitted" ? "consumed" : "released");
    }
    // A rate limit is a fact about the platform, whoever saw it.
    const deferredCount = !deferredUntil ? 0
      : hit ? closePlatformUntilReset(before.platform, hit, { db, now })
        : deferPlatform(before.platform, deferredUntil, { db, now });
    return { attempt, ...outcome, deferredUntil, deferredCount };
  });
}

export { platformForUrl } from "./platform-url.js";
