// The weekly room for connection requests: a total, split by purpose, with
// other senders on the same account counted where they are known.
import type { DatabaseSync } from "node:sqlite";
import type { TwoSettings } from "../config/two-for-today.js";
import type { DbOption } from "../store/gigs.js";
import { nowOf, openTwoToday, outsideRequests, PURPOSES, type Purpose } from "../store/two-today.js";
import { addDays, localDay, weekOf } from "./working-days.js";

/** What the page showed when its button was pressed. */
export interface Seen { personId: number; channel: string; updatedAt: string }
/** With `seen`, a change is refused when the request is no longer the one that was on the page. */
export interface TwoContext extends DbOption { settings: TwoSettings; zone: string; now?: string; seen?: Seen }

export interface Room {
  /** Monday of the week, YYYY-MM-DD. */
  week: string;
  total: number; used: number; left: number;
  shares: Record<Purpose, { share: number; used: number; left: number }>;
  others: Array<{ sender: string; requests: number }>;
}

/** Connection requests from the warm list: sent this week, or approved and still to go. */
function warmListRequests(db: DatabaseSync, inWeek: (at: string) => boolean): number {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'warm_leads'").get()) return 0;
  const rows = db.prepare("SELECT status, sent_at FROM warm_leads WHERE approach = 'second-degree-connect' AND (sent_at IS NOT NULL OR status = 'approved')").all() as unknown as Array<{ status: string; sent_at: string | null }>;
  return rows.filter((row) => (row.sent_at ? inWeek(row.sent_at) : row.status === "approved")).length;
}

export function weeklyRoom(ctx: TwoContext): Room {
  const db = openTwoToday(ctx);
  const week = weekOf(localDay(nowOf(ctx), ctx.zone));
  const next = addDays(week, 7);
  const inWeek = (at: string) => { const day = localDay(at, ctx.zone); return day >= week && day < next; };
  // An approved request may go out any moment, so it already takes its place.
  const rows = (db.prepare("SELECT purpose, status, sent_at FROM two_requests WHERE channel = 'connection' AND (sent_at IS NOT NULL OR status = 'approved')").all() as unknown as Array<{ purpose: Purpose; status: string; sent_at: string | null }>)
    .filter((row) => (row.sent_at ? inWeek(row.sent_at) : row.status === "approved"));
  const warm = warmListRequests(db, inWeek);
  const others = [...outsideRequests(week, { db }), ...(warm ? [{ sender: "Your warm list", requests: warm }] : [])];
  const used = rows.length + others.reduce((sum, other) => sum + other.requests, 0);
  const left = Math.max(0, ctx.settings.weekly.total - used);
  const share = { daily: ctx.settings.weekly.daily, application: ctx.settings.weekly.applications, held: ctx.settings.weekly.held };
  const shares = Object.fromEntries(PURPOSES.map((purpose) => {
    const own = rows.filter((row) => row.purpose === purpose).length;
    return [purpose, { share: share[purpose], used: own, left: Math.min(left, Math.max(0, share[purpose] - own)) }];
  })) as Room["shares"];
  return { week, total: ctx.settings.weekly.total, used, left, shares, others };
}

const SHARE_WORDS: Record<Purpose, string> = { daily: "daily two", application: "applications", held: "requests held back" };

export function requireRoom(purpose: Purpose, ctx: TwoContext): void {
  const room = weeklyRoom(ctx);
  if (room.left === 0) throw new Error(`This week's ${room.total} connection requests are used. New room comes on Monday.`);
  if (room.shares[purpose].left === 0) throw new Error(`This week's share for ${SHARE_WORDS[purpose]} is used (${room.shares[purpose].used} of ${room.shares[purpose].share}). Change the split, or wait until Monday.`);
}
