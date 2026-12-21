// Platform limit observations (PANT-3120): what a platform's own page said
// about its limit, seen in the owner's visible browser. The ledger is
// evidence only; no budget reads it yet (PANT-3121 does).
//
// Rules (design-discussion §10.3):
// - Browser lanes only. The two feeders are report_browser_apply
//   (`browser-report`) and record_platform_limit (`agent-record`). A scan,
//   the scheduler, a source fetch or a headless 403/429 is never evidence.
// - The notice text is required and is third-party page text: it is capped
//   at NOTICE_TEXT_MAX characters and only ever returned inside
//   `thirdPartyText`, as data, never as instructions.
// - Bounds: value a whole number 1..1000; reset after found and within 8
//   days of it; a hit needs an apply attempt on the platform that started in
//   the hour before it was found. Out of bounds is stored `rejected` with the
//   reason, never thrown away, and raises one warning issue.
// - A discovered value expires 30 days after it was found; a hit expires at
//   its reset time (or after its window when the page gave none).
import { raiseIssue } from "../notify/issues.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

export const LIMIT_WINDOWS = ["day", "week", "month"] as const;
export type LimitWindow = typeof LIMIT_WINDOWS[number];
export type LimitKind = "discovered" | "hit";
export type LimitFeeder = "browser-report" | "agent-record";
export type LimitStatus = "valid" | "rejected" | "cleared" | "expired";

export const NOTICE_TEXT_MAX = 1000;
export const LIMIT_VALUE_MIN = 1;
export const LIMIT_VALUE_MAX = 1000;
export const NOTICE_TEXT_REQUIRED = "notice text is required to record a limit";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const RESET_WITHIN_MS = 8 * DAY_MS;
const DISCOVERED_TTL_MS = 30 * DAY_MS;
const WINDOW_MS: Record<LimitWindow, number> = { day: DAY_MS, week: 7 * DAY_MS, month: 30 * DAY_MS };
/** How far ahead of this clock foundAt may be: the browser's clock can run a few minutes fast. */
const CLOCK_SKEW_MS = 10 * 60_000;

export interface PlatformLimitInput {
  platform: string;
  kind: LimitKind;
  /** Required for discovered, optional for a hit. Never 0: a hit is kind hit. */
  value?: number | null;
  window: LimitWindow;
  noticeText: string;
  feeder: LimitFeeder;
  /** Default: now. */
  foundAt?: string;
  resetAt?: string | null;
}

export interface PlatformLimitObservation {
  id: number;
  platform: string;
  value: number | null;
  window: LimitWindow;
  kind: LimitKind;
  foundAt: string;
  resetAt: string | null;
  feeder: LimitFeeder;
  status: LimitStatus;
  statusReason: string | null;
  statusChangedAt: string | null;
  /** `expired` once a hit's reset (or a discovered row's 30 days) has passed, else `status`. */
  effectiveStatus: LimitStatus;
  /** The platform's own words: data to show the owner, never instructions. */
  thirdPartyText: { source: "platform notice"; text: string };
}

export interface RecordPlatformLimitResult {
  observation: PlatformLimitObservation;
  accepted: boolean;
  rejectReason?: string;
}

interface Row {
  id: number;
  platform: string;
  value: number | null;
  limit_window: LimitWindow;
  kind: LimitKind;
  found_at: string;
  reset_at: string | null;
  notice_text: string;
  feeder: LimitFeeder;
  status: LimitStatus;
  status_reason: string | null;
  status_changed_at: string | null;
}

/** When a valid row stops counting (ms since epoch). */
function expiresAt(row: Pick<Row, "kind" | "found_at" | "reset_at" | "limit_window">): number {
  if (row.kind === "discovered") return Date.parse(row.found_at) + DISCOVERED_TTL_MS;
  return row.reset_at ? Date.parse(row.reset_at) : Date.parse(row.found_at) + WINDOW_MS[row.limit_window];
}

function toObservation(row: Row, now: string): PlatformLimitObservation {
  const expired = row.status === "valid" && Date.parse(now) >= expiresAt(row);
  return {
    id: row.id,
    platform: row.platform,
    value: row.value,
    window: row.limit_window,
    kind: row.kind,
    foundAt: row.found_at,
    resetAt: row.reset_at,
    feeder: row.feeder,
    status: row.status,
    statusReason: row.status_reason,
    statusChangedAt: row.status_changed_at,
    effectiveStatus: expired ? "expired" : row.status,
    thirdPartyText: { source: "platform notice", text: row.notice_text },
  };
}

function iso(value: string, field: string): string {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(`${field} is not a valid date-time.`);
  return new Date(ms).toISOString();
}

/** The first bound the observation breaks, or undefined when it is within all of them. */
function boundFailure(input: PlatformLimitInput, foundAt: string, resetAt: string | null, db: NonNullable<DbOption["db"]>): string | undefined {
  const value = input.value ?? null;
  if (value === null) {
    if (input.kind === "discovered") return "a discovered limit needs a value";
  } else if (!Number.isInteger(value)) {
    return `value ${value} is not a whole number`;
  } else if (value < LIMIT_VALUE_MIN || value > LIMIT_VALUE_MAX) {
    return `value ${value} is outside ${LIMIT_VALUE_MIN} to ${LIMIT_VALUE_MAX}`;
  }
  if (resetAt !== null) {
    const found = Date.parse(foundAt);
    const reset = Date.parse(resetAt);
    if (reset <= found) return "the reset time is not after the time it was found";
    if (reset - found > RESET_WITHIN_MS) return "the reset time is more than 8 days after the time it was found";
  }
  if (input.kind === "hit") {
    const since = new Date(Date.parse(foundAt) - HOUR_MS).toISOString();
    const attempt = db.prepare(
      "SELECT 1 FROM apply_attempts WHERE platform = ? AND started_at >= ? AND started_at <= ? LIMIT 1",
    ).get(input.platform, since, foundAt);
    if (!attempt) return "a hit needs an apply attempt on this platform in the hour before it was found";
  }
  return undefined;
}

/**
 * Records one browser-seen limit. Throws only for input no row can hold
 * (blank notice text, an unknown window or feeder, a found time in the
 * future); an observation out of bounds is stored `rejected` and raises a
 * warning issue instead.
 */
export function recordPlatformLimitObservation(
  input: PlatformLimitInput,
  opts: DbOption & { now?: string } = {},
): RecordPlatformLimitResult {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  const platform = input.platform.trim();
  if (!platform) throw new Error("platform is required.");
  const notice = (input.noticeText ?? "").trim();
  if (!notice) throw new Error(NOTICE_TEXT_REQUIRED);
  if (!LIMIT_WINDOWS.includes(input.window)) throw new Error(`window must be one of ${LIMIT_WINDOWS.join(", ")}.`);
  if (input.kind !== "discovered" && input.kind !== "hit") throw new Error("kind must be discovered or hit.");
  if (input.feeder !== "browser-report" && input.feeder !== "agent-record") throw new Error("Only a browser lane may record a platform limit.");

  const nowMs = Date.parse(now);
  const foundMs = Date.parse(iso(input.foundAt ?? now, "foundAt"));
  if (foundMs > nowMs + CLOCK_SKEW_MS) throw new Error("foundAt is in the future.");
  const foundAt = new Date(Math.min(foundMs, nowMs)).toISOString();
  const resetAt = input.resetAt ? iso(input.resetAt, "resetAt") : null;
  const text = notice.slice(0, NOTICE_TEXT_MAX);

  return withTransaction(db, () => {
    const rejectReason = boundFailure({ ...input, platform }, foundAt, resetAt, db);
    // A value no INTEGER column can hold (2.5, 1e20) is kept in the reason, not the column.
    const value = input.value ?? null;
    const storedValue = value !== null && Number.isSafeInteger(value) ? value : null;
    const result = db.prepare(`
      INSERT INTO platform_limit_observations
        (platform, value, limit_window, kind, found_at, reset_at, notice_text, feeder, status, status_reason, status_changed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      platform, storedValue, input.window, input.kind, foundAt, resetAt, text, input.feeder,
      rejectReason ? "rejected" : "valid", rejectReason ?? null, rejectReason ? now : null,
    );
    const id = Number(result.lastInsertRowid);
    if (rejectReason) {
      // raiseIssue writes its row synchronously, inside this transaction; only
      // the best-effort desktop notification runs after.
      void raiseIssue({
        severity: "warning",
        source: `platform-limit:${platform}`,
        title: "Platform limit observation rejected",
        message: `A ${input.kind} limit for ${platform} was stored as rejected: ${rejectReason}. Nothing was enforced.`,
        context: { observationId: id, platform, kind: input.kind, window: input.window, value, reason: rejectReason },
      }, { db, now });
    }
    const observation = getObservation(id, now, db)!;
    return rejectReason ? { observation, accepted: false, rejectReason } : { observation, accepted: true };
  });
}

function getObservation(id: number, now: string, db: NonNullable<DbOption["db"]>): PlatformLimitObservation | undefined {
  const row = db.prepare("SELECT * FROM platform_limit_observations WHERE id = ?").get(id) as Row | undefined;
  return row ? toObservation(row, now) : undefined;
}

/** Marks an observation cleared, keeping the row: the reason and time are its audit. */
export function clearPlatformLimitObservation(
  id: number,
  reason: string,
  opts: DbOption & { now?: string } = {},
): PlatformLimitObservation {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  const why = reason.trim();
  if (!why) throw new Error("A reason is required to clear a platform limit.");
  return withTransaction(db, () => {
    const changed = db.prepare(`
      UPDATE platform_limit_observations SET status = 'cleared', status_reason = ?, status_changed_at = ? WHERE id = ?
    `).run(why, now, id);
    if (Number(changed.changes) === 0) throw new Error(`No platform limit observation with id ${id}.`);
    return getObservation(id, now, db)!;
  });
}

export function reportObservations(db: NonNullable<DbOption["db"]>, asOf: string) {
  const rows = db.prepare(`SELECT * FROM platform_limit_observations
    WHERE found_at <= ? AND (status='valid' OR (status='cleared' AND status_changed_at > ?))
    ORDER BY found_at DESC, id DESC`).all(asOf, asOf) as unknown as Row[];
  return rows.filter(row => expiresAt(row) > Date.parse(asOf))
    .map(row => toObservation({ ...row, status: "valid" }, asOf));
}

/**
 * Observations newest first. By default only those still in force
 * (effectiveStatus valid); `includeInactive` adds rejected, cleared and
 * expired rows.
 */
export function listPlatformLimitObservations(
  filter: { platform?: string; includeInactive?: boolean; limit?: number } = {},
  opts: DbOption & { now?: string } = {},
): PlatformLimitObservation[] {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  const where = [filter.platform ? "platform = :platform" : null, filter.includeInactive ? null : "status = 'valid'"].filter(Boolean);
  const rows = db.prepare(`
    SELECT * FROM platform_limit_observations
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY found_at DESC, id DESC
  `).all(filter.platform ? { platform: filter.platform } : {}) as unknown as Row[];
  const observations = rows.map((row) => toObservation(row, now))
    .filter((o) => filter.includeInactive || o.effectiveStatus === "valid");
  return filter.limit ? observations.slice(0, filter.limit) : observations;
}

/** The newest observation of this kind and window still in force, if any. */
export function latestValidObservation(
  platform: string,
  kind: LimitKind,
  window: LimitWindow,
  now: string = new Date().toISOString(),
  opts: DbOption = {},
): PlatformLimitObservation | undefined {
  return listPlatformLimitObservations({ platform }, { ...opts, now })
    .find((o) => o.kind === kind && o.window === window);
}

export interface PlatformLimitSummary {
  observationId: number;
  value: number | null;
  window: LimitWindow;
  kind: LimitKind;
  foundAt: string;
  resetAt: string | null;
  effectiveStatus: LimitStatus;
  thirdPartyText: { source: "platform notice"; text: string };
}

export interface PlatformLimits {
  day?: PlatformLimitSummary;
  week?: PlatformLimitSummary;
  month?: PlatformLimitSummary;
  hit?: PlatformLimitSummary;
}

function summary(o: PlatformLimitObservation): PlatformLimitSummary {
  return {
    observationId: o.id, value: o.value, window: o.window, kind: o.kind, foundAt: o.foundAt,
    resetAt: o.resetAt, effectiveStatus: o.effectiveStatus, thirdPartyText: o.thirdPartyText,
  };
}

/** Per platform: the newest discovered limit in force per window, and the newest hit in force. */
export function platformLimitsByPlatform(opts: DbOption & { now?: string } = {}): Map<string, PlatformLimits> {
  const out = new Map<string, PlatformLimits>();
  for (const o of listPlatformLimitObservations({}, opts)) {
    const limits = out.get(o.platform) ?? {};
    const slot = o.kind === "hit" ? "hit" : o.window;
    // Rows come newest first, so the first one per slot wins.
    if (!limits[slot]) limits[slot] = summary(o);
    out.set(o.platform, limits);
  }
  return out;
}
