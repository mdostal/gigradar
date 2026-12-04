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
  claimNextApplyItem,
  completeApplyItem,
  countAttemptsSince,
  deferPlatform,
  finishApplyAttempt,
  getApplyAttempt,
  getDb,
  listApplyAttempts,
  listApplyQueue,
  markInterruptedAttempts,
  recoverStaleApplyItems,
  startApplyAttempt,
  withTransaction,
  type ApplyAnswerUsed,
  type ApplyAttemptStatus,
  type DbOption,
  type StoredApplyAttempt,
  type StoredApplyQueueItem,
} from "../store/index.js";
import type { Config, PlatformRateLimit } from "../types.js";

import { findDuplicateApplication } from "./dedupe.js";

const DAY_MS = 86_400_000;

/**
 * Daily caps that apply when the config sets none for a platform. A
 * `Config.apply.rateLimits` entry replaces the default for its platform; a
 * platform with neither is uncapped.
 */
export const DEFAULT_PLATFORM_RATE_LIMITS: Readonly<Record<string, PlatformRateLimit>> = {
  "linkedin-easy-apply": { perDay: 40 },
};

type ApplyConfigSource = Pick<Config, "apply">;

function iso(value: string | undefined): string {
  return (value === undefined ? new Date() : new Date(value)).toISOString();
}

function minus24h(nowIso: string): string {
  return new Date(Date.parse(nowIso) - DAY_MS).toISOString();
}

/** The platform's cap per rolling 24 hours: the config's, else the built-in default, else null (uncapped). */
export function platformDailyCap(platform: string, config: ApplyConfigSource): number | null {
  const limits = config.apply?.rateLimits;
  if (limits && Object.hasOwn(limits, platform)) return limits[platform]!.perDay;
  return Object.hasOwn(DEFAULT_PLATFORM_RATE_LIMITS, platform) ? DEFAULT_PLATFORM_RATE_LIMITS[platform]!.perDay : null;
}

/**
 * How many more applications the platform's cap allows right now: the cap
 * minus the attempts that ended `submitted` in the last 24 hours, counted
 * from the result log (there is no separate counter). Never below 0; null
 * for an uncapped platform.
 */
export function remainingToday(platform: string, config: ApplyConfigSource, opts: DbOption & { now?: string } = {}): number | null {
  const cap = platformDailyCap(platform, config);
  if (cap === null) return null;
  const used = countAttemptsSince(platform, minus24h(iso(opts.now)), ["submitted"], opts);
  return Math.max(0, cap - used);
}

export interface NextApplyItemInput {
  platform: string;
  /** Who is asking; becomes the lease owner. */
  lane?: string;
  config: ApplyConfigSource;
  now?: string;
  /** How long the claim is held before it counts as abandoned. Default 15 minutes. */
  leaseMs?: number;
}

export type NextApplyItemResult =
  | {
      /** The claimed item, now `running` under the caller's lease. */
      item: StoredApplyQueueItem;
      reason: null;
      /** Items of any platform whose lane had died, recovered by this call (the claimed item may be one of them). */
      recovered: StoredApplyQueueItem[];
    }
  | {
      item: null;
      /**
       * - `cap-reached`: the platform's daily cap is used up, by submissions or by items other lanes hold.
       * - `deferred`: items are waiting but all are held back (a rate limit).
       * - `empty`: nothing is waiting on this platform.
       */
      reason: "cap-reached" | "deferred" | "empty";
      /** The reason in words, for a log line or the person. */
      detail: string;
      /** When to try again, when that is known. */
      availableAt: string | null;
      recovered: StoredApplyQueueItem[];
    };

/**
 * The next item a lane should apply to on a platform, or why there is
 * none. In one transaction: takes back items whose lease expired (and marks
 * their attempts `interrupted`), checks the platform's cap, then claims in
 * drain order. Duplicate claims are logged and skipped before any item is returned. Items other lanes are working on count against the cap, so
 * lanes running in parallel cannot overshoot it.
 *
 * Reconcile expired claims against recorded applications before claiming again.
 * If an attempt started and its outcome is unknown, park it for verification.
 */
export function nextApplyItem(input: NextApplyItemInput, opts: DbOption = {}): NextApplyItemResult {
  const db = opts.db ?? getDb();
  const now = iso(input.now);
  const { platform, config } = input;
  return withTransaction(db, () => {
    const expired = recoverStaleApplyItems(now, { db, maxAttempts: config.apply?.maxAttempts });
    const interrupted = markInterruptedAttempts(now, 0, { db, queueIds: expired.map((item) => item.id) });
    const interruptedIds = new Set(interrupted.map((attempt) => attempt.queueId));
    const recordedApplication = db.prepare("SELECT channel FROM applications WHERE gig_key = ?");
    const recovered = expired.map((item) => {
      const recorded = recordedApplication.get(item.gigKey) as { channel: string } | undefined;
      const logged = listApplyAttempts({ gigKey: item.gigKey, status: "submitted", limit: 1 }, { db })[0];
      const duplicate = findDuplicateApplication({ gigKey: item.gigKey, company: item.company, role: item.role }, { db });
      const channel = recorded?.channel ?? logged?.platform ?? (duplicate?.inFlight ? undefined : duplicate?.channel);
      if (channel !== undefined) {
        return completeApplyItem(item.id, {
          status: "duplicate",
          note: `An application was already recorded through ${channel}.`,
        }, { db, now });
      }
      if (interruptedIds.has(item.id)) {
        return completeApplyItem(item.id, {
          status: "interrupted",
          note: "The submission outcome is unknown. Verify it before requeueing.",
          maxAttempts: item.attempts,
        }, { db, now });
      }
      return item;
    });

    const cap = platformDailyCap(platform, config);
    if (cap !== null) {
      const submitted = listApplyAttempts({ platform, status: "submitted", sinceIso: minus24h(now) }, { db });
      const inFlight = listApplyQueue({ platform, state: "running" }, { db }).length;
      if (submitted.length + inFlight >= cap) {
        // A slot frees when enough of the oldest submissions have aged out of the window.
        const times = submitted.map((a) => a.finishedAt ?? a.startedAt).sort();
        const freeing = cap > 0 ? times[submitted.length - cap] : undefined;
        return {
          item: null,
          reason: "cap-reached" as const,
          detail:
            `${platform}: ${submitted.length} of ${cap} applications submitted in the last 24 hours` +
            (inFlight > 0 ? `, ${inFlight} in progress` : ""),
          availableAt: freeing ? new Date(Date.parse(freeing) + DAY_MS).toISOString() : null,
          recovered,
        };
      }
    }

    while (true) {
      const item = claimNextApplyItem({ platform, lane: input.lane, leaseMs: input.leaseMs, now }, { db });
      if (!item) break;
      const duplicate = findDuplicateApplication(
        { gigKey: item.gigKey, company: item.company, role: item.role, queueId: item.id },
        { db },
      );
      if (!duplicate) return { item, reason: null, recovered };

      const attemptId = startApplyAttempt(
        { queueId: item.id, gigKey: item.gigKey, platform, lane: input.lane },
        { db, now },
      );
      const activity = duplicate.inFlight ? "An application is in progress" : "An application was already recorded";
      const company = duplicate.company ? ` at ${duplicate.company}` : "";
      recordApplyResult(item.id, attemptId, {
        status: "duplicate",
        note: `${activity} for ${duplicate.title}${company} (${duplicate.gigKey}) through ${duplicate.channel}.`,
      }, { db, now, config });
    }

    const held = listApplyQueue({ platform, state: ["queued", "deferred"] }, { db })
      .map((i) => i.notBefore)
      .filter((t): t is string => t !== null)
      .sort();
    if (held.length > 0) {
      return {
        item: null,
        reason: "deferred" as const,
        detail: `${platform}: ${held.length} item(s) held back until ${held[0]}`,
        availableAt: held[0]!,
        recovered,
      };
    }
    return { item: null, reason: "empty" as const, detail: `${platform}: nothing waiting in the apply queue`, availableAt: null, recovered };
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
}

export interface RecordApplyResultOutcome {
  attempt: StoredApplyAttempt;
  item: StoredApplyQueueItem;
  /** Set when the result was `rate-limited`: the platform's waiting items are held until then. */
  deferredUntil: string | null;
  /** How many other items of the platform were held back with it. */
  deferredCount: number;
}

/**
 * Records how an attempt on a queue item ended: finishes the attempt and
 * moves the queue item to the matching state in ONE transaction, so the
 * log and the queue cannot disagree after a crash. On `rate-limited` the
 * item and every other waiting item of the platform are held until the
 * same time next day (24 hours from now), which stops that platform's
 * drain. Pass `config` so `Config.apply.maxAttempts` is honoured.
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
    if (started.status === "interrupted" && result.status !== "submitted") {
      throw new Error(`apply queue: interrupted attempt ${attemptId} requires an observed submission to update its result`);
    }
    const rateLimited = result.status === "rate-limited";
    const deferredUntil = rateLimited ? new Date(Date.parse(now) + DAY_MS).toISOString() : null;
    const item = completeApplyItem(
      queueId,
      {
        status: result.status,
        note: result.note ?? (result.reasons?.length ? result.reasons.join("; ") : null),
        notBefore: deferredUntil ?? undefined,
        maxAttempts: opts.config?.apply?.maxAttempts,
      },
      { db, now },
    );
    const attempt = finishApplyAttempt(
      attemptId,
      {
        status: result.status,
        confirmation: result.confirmation,
        reasons: result.note ? [...new Set([result.note, ...(result.reasons ?? [])])] : result.reasons,
        answersUsed: result.answersUsed,
        resumeUsed: result.resumeUsed,
      },
      { db, now },
    );
    const deferredCount = deferredUntil ? deferPlatform(item.platform, deferredUntil, { db, now }) : 0;
    return { attempt, item, deferredUntil, deferredCount };
  });
}

/** Hosts whose every posting goes through one known application flow. */
const PLATFORM_HOSTS: [suffix: string, platform: string][] = [
  ["greenhouse.io", "greenhouse"],
  ["lever.co", "lever"],
  ["ashbyhq.com", "ashby"],
  ["apply.workable.com", "workable"],
  ["smartrecruiters.com", "smartrecruiters"],
];

/**
 * The platform id an application url belongs to, used as the queue's
 * `platform` and the rate-limit key: the known applicant-tracking hosts
 * (boards.greenhouse.io and job-boards.greenhouse.io -> "greenhouse",
 * jobs.lever.co -> "lever", jobs.ashbyhq.com -> "ashby",
 * apply.workable.com -> "workable", jobs.smartrecruiters.com ->
 * "smartrecruiters"), linkedin.com/jobs -> "linkedin-easy-apply", and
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
