// Daily brief settings and the clock it runs on (PANT-1910). Every number
// here is a default the owner can change under `dailyBrief` in config.json.
import { ApplicationDueConfigSchema, AssessmentPolicySchema, DailyBriefConfigSchema, ProfileSchema } from "../config/schema.js";
import type { Config } from "../types.js";

export interface DailyBriefSettings {
  size: number;
  refreshesPerDay: number;
  weights: { pay: number; fit: number; closing: number };
  closingWindowDays: number;
  carryOverDays: number;
}

export const DEFAULT_DAILY_BRIEF_SETTINGS: DailyBriefSettings = {
  size: 10,
  refreshesPerDay: 4,
  weights: { pay: 0.4, fit: 0.4, closing: 0.2 },
  closingWindowDays: 14,
  carryOverDays: 7,
};

export function resolveDailyBriefSettings(configured: Config["dailyBrief"] | undefined): DailyBriefSettings {
  const d = DEFAULT_DAILY_BRIEF_SETTINGS;
  const weights = {
    pay: configured?.weights?.pay ?? d.weights.pay,
    fit: configured?.weights?.fit ?? d.weights.fit,
    closing: configured?.weights?.closing ?? d.weights.closing,
  };
  return {
    size: configured?.size ?? d.size,
    refreshesPerDay: Math.min(4, Math.max(1, configured?.refreshesPerDay ?? d.refreshesPerDay)),
    // All three at zero would rank nothing: fall back to the defaults.
    weights: weights.pay + weights.fit + weights.closing > 0 ? weights : d.weights,
    closingWindowDays: configured?.closingWindowDays ?? d.closingWindowDays,
    carryOverDays: configured?.carryOverDays ?? d.carryOverDays,
  };
}

/** One line of work: a config group. */
export interface WorkLine {
  id: string;
  label: string;
}

/**
 * What the daily brief reads from the config document. Works on the raw,
 * unresolved document (`readRawConfig()`) as well as a loaded `Config`: it
 * touches no secret-bearing field.
 */
export function readDailyConfig(config: unknown): {
  lines: WorkLine[];
  timezone: string;
  settings: DailyBriefSettings;
  dueRules: NonNullable<Config["applicationDue"]>;
  assessmentPolicy: Config["assessmentPolicy"];
} {
  const doc = (typeof config === "object" && config !== null ? config : {}) as Record<string, unknown>;
  const lines: WorkLine[] = [];
  if (Array.isArray(doc.groups)) {
    for (const g of doc.groups) {
      if (typeof g !== "object" || g === null) continue;
      const { id, label } = g as Record<string, unknown>;
      if (typeof id === "string" && id.length > 0) lines.push({ id, label: typeof label === "string" && label.length > 0 ? label : id });
    }
  }
  const timezone = validTimezone(ProfileSchema.safeParse(doc.profile).data?.timezone ?? (doc.profile as { timezone?: unknown } | undefined)?.timezone);
  return {
    lines,
    timezone,
    settings: resolveDailyBriefSettings(DailyBriefConfigSchema.safeParse(doc.dailyBrief).data),
    dueRules: ApplicationDueConfigSchema.safeParse(doc.applicationDue).data ?? {},
    assessmentPolicy: AssessmentPolicySchema.safeParse(doc.assessmentPolicy).data,
  };
}

export function validTimezone(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) return "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return value;
  } catch {
    return "UTC";
  }
}

function wallClock(ms: number, timeZone: string): { day: string; hour: number; minute: number; asUtcMs: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const [y, mo, d, h, mi, s] = [get("year"), get("month"), get("day"), get("hour"), get("minute"), get("second")];
  const pad = (n: number) => String(n).padStart(2, "0");
  return { day: `${y}-${pad(mo)}-${pad(d)}`, hour: h, minute: mi, asUtcMs: Date.UTC(y, mo - 1, d, h, mi, s) };
}

/** The calendar day (`YYYY-MM-DD`) at `now` in `timeZone`. */
export function localDay(now: Date, timeZone: string): string {
  return wallClock(now.getTime(), timeZone).day;
}

/** The instant a local calendar day starts in `timeZone`, in ms. */
export function localDayStartMs(day: string, timeZone: string): number {
  const target = Date.parse(`${day}T00:00:00Z`);
  let guess = target;
  // Two passes settle the offset on a day the clocks change.
  for (let i = 0; i < 2; i++) {
    const offset = wallClock(guess, timeZone).asUtcMs - guess;
    guess = target - offset;
  }
  return guess;
}

/** The calendar day before `day`. */
export function previousDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

/**
 * Which refresh of the local day `now` falls in (0-based). The day is cut
 * into `refreshesPerDay` equal parts starting at midnight: with four, the
 * brief is built overnight and again at 06:00, 12:00 and 18:00.
 */
export function refreshSlot(now: Date, timeZone: string, refreshesPerDay: number): number {
  const { hour } = wallClock(now.getTime(), timeZone);
  const n = Math.min(4, Math.max(1, Math.floor(refreshesPerDay)));
  return Math.floor(hour / (24 / n));
}
