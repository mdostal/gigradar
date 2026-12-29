// The hold event log (PANT-3121, design-discussion §10.4): every time a
// claim is refused because a limit was reached, one row says which limit,
// on which clock, and why. The daily report reads these rows; "which limit
// stopped the day" is never recomputed after the fact.
//
// Claims retry many times a day, so rows are deduplicated per limit type,
// platform, gig and window start: the first refusal in a window is kept,
// the retries are ignored.
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

export const HOLD_LIMIT_TYPES = [
  "platform-hit",
  "platform-day",
  "platform-week",
  "platform-month",
  "daily-target",
  "employer-cap",
  "employer-open-at-once",
  "employer-sibling",
] as const;
export type HoldLimitType = typeof HOLD_LIMIT_TYPES[number];

export interface HoldEventInput {
  limitType: HoldLimitType;
  /** The clock the limit was counted on, e.g. `utc-day`, `rolling-24h`, `platform-reset`, `rolling-7d`. */
  clock: string;
  /** Short machine-readable reason, e.g. `cap-reached`, `closed-until-reset`. */
  reasonCode: string;
  /** Identifies the window the refusal fell in; the same window never writes a second row. */
  windowStart: string;
  platform?: string | null;
  gigKey?: string | null;
  employerKey?: string | null;
  /** Our own words for the person. Never third-party page text. */
  detail?: string | null;
  /** Default: now. */
  at?: string;
}

export interface StoredHoldEvent {
  id: number;
  at: string;
  gigKey: string | null;
  platform: string | null;
  employerKey: string | null;
  limitType: HoldLimitType;
  clock: string;
  reasonCode: string;
  detail: string | null;
  dedupeKey: string;
}

interface Row {
  id: number;
  at: string;
  gig_key: string | null;
  platform: string | null;
  employer_key: string | null;
  limit_type: HoldLimitType;
  clock: string;
  reason_code: string;
  detail: string | null;
  dedupe_key: string;
}

export function holdEventDedupeKey(input: Pick<HoldEventInput, "limitType" | "platform" | "gigKey" | "windowStart">): string {
  return `${input.limitType}:${input.platform ?? ""}:${input.gigKey ?? ""}:${input.windowStart}`;
}

/**
 * Writes one refusal. Returns true when a row was written, false when the
 * same limit, platform, gig and window already had one.
 */
export function recordHoldEvent(input: HoldEventInput, opts: DbOption & { now?: string } = {}): boolean {
  const db = opts.db ?? getDb();
  if (!HOLD_LIMIT_TYPES.includes(input.limitType)) throw new Error(`limitType must be one of ${HOLD_LIMIT_TYPES.join(", ")}.`);
  const at = input.at ?? opts.now ?? new Date().toISOString();
  const result = db.prepare(`
    INSERT OR IGNORE INTO apply_hold_events
      (at, gig_key, platform, employer_key, limit_type, clock, reason_code, detail, dedupe_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    at, input.gigKey ?? null, input.platform ?? null, input.employerKey ?? null, input.limitType,
    input.clock, input.reasonCode, input.detail ?? null, holdEventDedupeKey(input),
  );
  return Number(result.changes) > 0;
}

function localDayOf(isoTime: string, timezone: string): string {
  const format = (timeZone: string) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(isoTime));
  try {
    return format(timezone);
  } catch {
    return format("UTC");
  }
}

/**
 * Hold events, oldest first. `localDay` (YYYY-MM-DD) keeps the rows whose
 * time falls on that day in `timezone` (default UTC).
 */
export function listHoldEvents(
  filter: { localDay?: string; timezone?: string; platform?: string; limitType?: HoldLimitType } = {},
  opts: DbOption = {},
): StoredHoldEvent[] {
  const db = opts.db ?? getDb();
  const where: string[] = [];
  const params: Record<string, string> = {};
  if (filter.platform) {
    where.push("platform = :platform");
    params.platform = filter.platform;
  }
  if (filter.limitType) {
    where.push("limit_type = :limitType");
    params.limitType = filter.limitType;
  }
  if (filter.localDay) {
    // Any instant of a local day lies within 14 hours of that day in UTC; narrow in SQL, decide exactly below.
    const dayMs = Date.parse(`${filter.localDay}T00:00:00.000Z`);
    if (!Number.isFinite(dayMs)) throw new Error("localDay must be YYYY-MM-DD.");
    where.push("at >= :from AND at < :to");
    params.from = new Date(dayMs - 14 * 3_600_000).toISOString();
    params.to = new Date(dayMs + 38 * 3_600_000).toISOString();
  }
  const rows = db.prepare(`
    SELECT * FROM apply_hold_events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY at, id
  `).all(params) as unknown as Row[];
  return rows
    .filter((row) => !filter.localDay || localDayOf(row.at, filter.timezone ?? "UTC") === filter.localDay)
    .map((row) => ({
      id: row.id,
      at: row.at,
      gigKey: row.gig_key,
      platform: row.platform,
      employerKey: row.employer_key,
      limitType: row.limit_type,
      clock: row.clock,
      reasonCode: row.reason_code,
      detail: row.detail,
      dedupeKey: row.dedupe_key,
    }));
}
