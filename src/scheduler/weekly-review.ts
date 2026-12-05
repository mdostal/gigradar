import { readRawConfig } from "../lib/config/save.js";
import { runWeeklyReview } from "../lib/accounts/weekly-review.js";
import type { Config } from "../lib/types.js";

const weekdays = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

export async function runDueWeeklyReview(
  config: Config,
  now: Date,
  run = runWeeklyReview,
  readRaw = readRawConfig,
) {
  const schedule = config.weeklyReview;
  if (!schedule || !config.accounts?.length) return false;
  const timeZone = config.profile.timezone;
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short" }).format(now);
  const localDate = new Date(`${day}T00:00:00Z`);
  const weekday = (localDate.getUTCDay() + 6) % 7;
  const scheduledDay = weekdays.indexOf(schedule.day);
  const time = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
  if (weekday < scheduledDay || (weekday === scheduledDay && time < schedule.time)) return false;
  localDate.setUTCDate(localDate.getUTCDate() - weekday);
  return run({ config, now, slot: localDate.toISOString().slice(0, 10), raw: readRaw() });
}
