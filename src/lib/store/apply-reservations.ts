import type { DatabaseSync } from "node:sqlite";
import type { Config } from "../types.js";
import { localDay, localDayStartMs, validTimezone } from "../daily/settings.js";
import { remainingToday } from "../apply/queue.js";
import { getPlatformHold } from "./apply-queue.js";
import { recordHoldEvent } from "./apply-hold-events.js";
import { STARTED_WITHOUT_OUTCOME, unsettledStart } from "./apply-started.js";
import { getDb, withTransaction } from "./db.js";
export { finishReservation } from "./reservation-state.js";

export const DEFAULT_RESERVATION_MS = 30 * 60_000;
type Settings = Pick<Config, "apply"> & Partial<Pick<Config, "profile">>;
type Options = { db?: DatabaseSync; now?: string; config: Settings };
type Refusal = { gigKey: string; limitType: "daily-target" | "platform-day" | "level-ceiling" | "gig-closed" | "started-no-outcome"; reason: string };
type Slot = { gigKey: string; reservationId: number; expiresAt: string };

/**
 * Why a stored gig is no longer work, in the words orderedCandidates() uses
 * in apply-queue.ts, or undefined when it is open or not in the store.
 * A queue row that needs a check is exempt; callers test that first.
 */
export function closedGigReason(db: DatabaseSync, gigKey: string): string | undefined {
  const gig = db.prepare("SELECT status, unavailable_since FROM gigs WHERE key=?").get(gigKey);
  if (!gig) return undefined;
  if (gig.status !== "new") return `gig is ${gig.status}`;
  return gig.unavailable_since === null ? undefined : "listing unavailable";
}

export function sweepReservations(db: DatabaseSync, now: string) {
  db.prepare("UPDATE apply_reservations SET state='expired' WHERE state='live' AND expires_at<=?").run(now);
  // The work-together migration can land independently. Install the release
  // hook only once its table exists, before granting any new slots.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='stuck_work'").get()) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS release_abandoned_slot AFTER UPDATE OF state ON stuck_work
      WHEN NEW.state='abandoned' BEGIN
        UPDATE apply_reservations SET state='released' WHERE gig_key=NEW.gig_key AND state='live';
      END`);
  }
}

// One snapshot per claim/preview/batch. Preview advances the same counters in
// memory as a real reservation, leaving the reported opening balance intact.
export function reservationPlan(config: Settings, db: DatabaseSync, now: string) {
  const pacing = config.apply?.pacing;
  const target = pacing?.dailyTarget;
  const zone = validTimezone(config.profile?.timezone);
  const day = localDay(new Date(now), zone);
  const tomorrow = new Date(Date.parse(day) + 86400000).toISOString().slice(0, 10);
  const start = new Date(localDayStartMs(day, zone)).toISOString();
  const end = new Date(localDayStartMs(tomorrow, zone)).toISOString();
  const levels = new Map<string, number>();
  for (const l of config.apply?.priorityLevels ?? []) levels.set(l.id, 0);
  for (const id of Object.keys(pacing?.levelCeilings ?? {})) levels.set(id, 0);
  let used = 0;
  function count(level: string | null) {
    used++;
    if (level) levels.set(level, (levels.get(level) ?? 0) + 1);
  }
  // An attempt and its ledger entry are one submission.
  const sent = db.prepare(`SELECT g.priority_level FROM (
    SELECT gig_key FROM applications WHERE date_known=1 AND submitted_at>=? AND submitted_at<?
    UNION SELECT gig_key FROM apply_attempts WHERE status='submitted' AND finished_at>=? AND finished_at<?
  ) s LEFT JOIN gigs g ON g.key=s.gig_key`).all(start, end, start, end);
  for (const row of sent) count(row.priority_level as string | null);
  const live = new Map<string, string>();
  let reserved = 0;
  for (const row of db.prepare("SELECT gig_key, platform, local_day, level_id FROM apply_reservations WHERE state='live' AND expires_at>?").all(now)) {
    live.set(String(row.gig_key), String(row.platform));
    if (row.local_day === day) {
      reserved++;
      count(row.level_id as string | null);
    }
  }
  const summary = target === undefined ? null : {
    target, used, reserved, remaining: Math.max(0, target - used),
    byLevel: Array.from(levels, ([levelId, used]) => ({ levelId, used, ceiling: pacing?.levelCeilings?.[levelId] })),
  };
  const lookup = db.prepare("SELECT priority_level FROM gigs WHERE key=?");
  const cache = new Map<string, string | null | undefined>();
  function levelOf(key: string) {
    if (!cache.has(key)) cache.set(key, lookup.get(key)?.priority_level as string | null | undefined);
    return cache.get(key);
  }
  function refusal(gigKey: string, remaining: number | null): Refusal | null {
    const level = levelOf(gigKey);
    if (live.has(gigKey)) return { gigKey, limitType: "daily-target", reason: "already reserved" };
    if (target !== undefined) {
      if (used >= target) return { gigKey, limitType: "daily-target", reason: "daily target reached" };
      const ceiling = level ? pacing?.levelCeilings?.[level] : undefined;
      if (level && ceiling !== undefined && (levels.get(level) ?? 0) >= ceiling)
        return { gigKey, limitType: "level-ceiling", reason: "level ceiling reached" };
    }
    return remaining !== null && remaining <= 0 ? { gigKey, limitType: "platform-day", reason: "platform cap reached" } : null;
  }
  function take(gigKey: string, platform: string) {
    live.set(gigKey, platform);
    count(levelOf(gigKey) ?? null);
  }
  function insert(gigKey: string, platform: string, lane: string): Slot {
    const expiresAt = new Date(Date.parse(now) + DEFAULT_RESERVATION_MS).toISOString();
    const result = db.prepare(`INSERT INTO apply_reservations
      (gig_key,platform,level_id,local_day,lane,created_at,expires_at,state) VALUES (?,?,?,?,?,?,?,'live')`)
      .run(gigKey, platform, levelOf(gigKey) ?? null, day, lane, now, expiresAt);
    take(gigKey, platform);
    return { gigKey, reservationId: Number(result.lastInsertRowid), expiresAt };
  }
  function hold(platform: string, r: Refusal) {
    recordHoldEvent({ platform, gigKey: r.gigKey, limitType: "daily-target", clock: "local-day",
      windowStart: start, detail: r.reason, reasonCode: r.limitType }, { db, now });
  }
  function platformLive(platform: string) {
    return [...live.values()].filter(p => p === platform).length;
  }
  function budget(platform: string) {
    if (getPlatformHold(platform, { db, now })) return 0;
    const left = remainingToday(platform, config, { db, now, readOnly: true });
    return left === null ? null : Math.max(0, left - platformLive(platform));
  }
  return { summary, live, refusal, take, insert, hold, budget, platformLive, levelOf };
}

export function reserveApplySlots(input: { platform: string; gigKeys: string[]; lane: string }, opts: Options) {
  const db = opts.db ?? getDb();
  const { platform, lane } = input;
  const reserved: Slot[] = [];
  const refused: Refusal[] = [];
  if (!opts.config.apply?.pacing?.dailyTarget) return { reserved, refused };
  return withTransaction(db, () => {
    const now = new Date(opts.now ?? Date.now()).toISOString();
    sweepReservations(db, now);
    const plan = reservationPlan(opts.config, db, now);
    const left = plan.budget(platform);
    const needsCheck = db.prepare("SELECT 1 FROM apply_queue WHERE gig_key=? AND platform=? AND needs_check=1");
    for (const gigKey of input.gigKeys) {
      if (plan.levelOf(gigKey) === undefined) {
        refused.push({ gigKey, limitType: "daily-target", reason: "unknown gig" });
        continue;
      }
      const closed = needsCheck.get(gigKey, platform) ? undefined : closedGigReason(db, gigKey);
      if (closed) {
        refused.push({ gigKey, limitType: "gig-closed", reason: closed });
        continue;
      }
      if (!plan.live.has(gigKey) && unsettledStart(db, gigKey, now)) {
        refused.push({ gigKey, limitType: "started-no-outcome", reason: STARTED_WITHOUT_OUTCOME });
        continue;
      }
      const r = plan.refusal(gigKey, left === null ? null : left - reserved.length);
      if (r) {
        refused.push(r);
        plan.hold(platform, r);
      } else reserved.push(plan.insert(gigKey, platform, lane));
    }
    return { reserved, refused };
  });
}
