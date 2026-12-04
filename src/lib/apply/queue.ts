import {
  claimApply, finishApply, hasRecordedApplication, recordApplication,
  type ApplyQueueItem, type ApplyQueueResult, type DbOption,
} from "../store/index.js";
import type { Config } from "../types.js";

export const DEFAULT_LINKEDIN_EASY_APPLY_CAP = 40;

type AttemptResult = {
  status: Exclude<ApplyQueueResult, "interrupted">;
  confirmation?: string;
  resumeUsed?: string;
  submitAttempted: boolean;
};

interface DrainOptions extends DbOption {
  config: Pick<Config, "apply">;
  now?: () => Date;
  /** Run the configured, policy-aware apply engine for this item. */
  attempt(item: ApplyQueueItem): Promise<AttemptResult>;
  /** Confirm whether the platform already received an interrupted attempt, or return "unknown". */
  reconcile(item: ApplyQueueItem): Promise<"absent" | "unknown" | { confirmation: string; submittedAt: string }>;
}

export function applyRateLimit(config: Pick<Config, "apply">, channel: string): number | undefined {
  const limits = config.apply?.rateLimits;
  if (limits && Object.hasOwn(limits, channel)) return limits[channel];
  return channel === "linkedin-easy-apply" ? DEFAULT_LINKEDIN_EASY_APPLY_CAP : undefined;
}

async function runClaim(item: ApplyQueueItem, opts: DrainOptions, now: () => Date):
  Promise<{ result: ApplyQueueResult; needsCheck: boolean }> {
  if (hasRecordedApplication(item.gigKey, opts)) return { result: "duplicate", needsCheck: false };
  try {
    if (item.needsCheck) {
      const prior = await opts.reconcile(item);
      if (typeof prior === "object" && prior.confirmation.trim()) {
        recordApplication({
          gigKey: item.gigKey, channel: item.channel, confirmation: prior.confirmation,
          resumeUsed: null, answersUsed: null, submittedAt: prior.submittedAt,
        }, opts);
        return { result: "submitted", needsCheck: false };
      }
      if (prior !== "absent") return { result: "needs-human", needsCheck: true };
    }

    const attempt = await opts.attempt(item);
    if (attempt.status === "submitted") {
      if (!attempt.confirmation?.trim()) return { result: "needs-human", needsCheck: true };
      recordApplication({
        gigKey: item.gigKey,
        channel: item.channel,
        confirmation: attempt.confirmation,
        resumeUsed: attempt.resumeUsed ?? null,
        answersUsed: null,
        submittedAt: now().toISOString(),
      }, opts);
      return { result: "submitted", needsCheck: false };
    }

    return {
      result: attempt.status,
      needsCheck: attempt.submitAttempted && attempt.status !== "duplicate",
    };
  } catch {
    // The callback may have thrown after sending. Park until the caller has
    // checked the platform, just as for a lost worker with an unknown outcome.
    return { result: "interrupted", needsCheck: true };
  }
}

export async function drainApplyQueue(channel: string, opts: DrainOptions) {
  const now = opts.now ?? (() => new Date());
  const cap = applyRateLimit(opts.config, channel);
  let processed = 0;

  for (;;) {
    const claim = claimApply(channel, cap, now(), opts);
    if ("stop" in claim) return { processed, stopped: claim.stop };

    const { result, needsCheck } = await runClaim(claim.item, opts, now);
    finishApply(claim.item, result, needsCheck, now(), opts);
    processed += 1;
    if (result === "rate-limited") return { processed, stopped: "deferred" as const };
  }
}
