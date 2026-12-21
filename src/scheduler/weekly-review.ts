import { runWeeklyReview } from "../lib/accounts/weekly-review.js";
import type { Config } from "../lib/types.js";

import { reviewSlot } from "../lib/accounts/review-slot.js";

export async function runDueWeeklyReview(
  config: Config,
  now: Date,
  run = runWeeklyReview,
  readRaw?: () => Record<string, unknown>,
) {
  const schedule = config.weeklyReview;
  if (!schedule || !config.accounts?.length) return false;
  const timeZone = config.profile.timezone;
  const { slot, due } = reviewSlot(now, timeZone, schedule);
  if (!due) return false;
  return run({ config, now, slot, ...(readRaw ? { raw: readRaw() } : {}) });
}
