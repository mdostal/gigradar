// Board care rota (#661): every account in the registry gets one weekday,
// spread evenly under a daily maximum, so each site is checked once a week
// a few at a time instead of all on one day. Pure: the caller passes the
// stored assignments, the last check per account and the clock.

export const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;
export type Weekday = typeof WEEKDAYS[number];

export const DEFAULT_CARE_DAYS: readonly Weekday[] = ["monday", "tuesday", "wednesday", "thursday", "friday"];
export const DEFAULT_DAILY_MAX = 3;

export interface CareSiteSetting {
  /** The owner's choice of day; wins over the planned day. */
  day?: Weekday;
  /** A paused site is left out of the rota and of the brief's unchecked list. */
  paused?: boolean;
  /** Local dates (YYYY-MM-DD) on which this site is skipped. */
  skip?: string[];
}

export interface CareSettings {
  enabled: boolean;
  days: Weekday[];
  dailyMax: number;
  sites: Record<string, CareSiteSetting>;
}

export interface StoredAssignment {
  day: Weekday;
  /** When the rota first placed the account (ISO). */
  assignedAt: string;
}

export interface RotaAssignment {
  accountId: string;
  day: Weekday;
  /** owner: the owner's day; stored: kept from an earlier plan; new: placed now on the lightest day. */
  source: "owner" | "stored" | "new";
  assignedAt: string;
}

export interface Rota {
  assignments: RotaAssignment[];
  paused: string[];
  load: Record<Weekday, number>;
  /** True when the accounts do not fit in the days at the daily maximum, so not every site gets its week. */
  overCapacity: boolean;
}

/** `Config.boardCare` with defaults filled in. On unless `enabled: false`. */
export function careSettings(raw: unknown): CareSettings {
  const c = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {};
  const days = Array.isArray(c.days) ? WEEKDAYS.filter((d) => (c.days as unknown[]).includes(d)) : [];
  const max = typeof c.dailyMax === "number" && Number.isInteger(c.dailyMax) && c.dailyMax > 0 ? c.dailyMax : DEFAULT_DAILY_MAX;
  const sites = typeof c.sites === "object" && c.sites !== null ? c.sites as Record<string, CareSiteSetting> : {};
  return { enabled: c.enabled !== false, days: days.length ? days : [...DEFAULT_CARE_DAYS], dailyMax: max, sites };
}

/**
 * Places every account. Owner days count first, then days kept from the
 * stored plan (when still a care day), then each remaining account, in
 * registry order, goes on the lightest day (the earlier day on a tie).
 * Paused accounts get no day and add no load.
 */
export function planRota(input: {
  accountIds: readonly string[];
  settings: CareSettings;
  stored: ReadonlyMap<string, StoredAssignment>;
  now: Date;
}): Rota {
  const { settings, stored } = input;
  const load = Object.fromEntries(WEEKDAYS.map((d) => [d, 0])) as Record<Weekday, number>;
  const placed = new Map<string, RotaAssignment>();
  const paused: string[] = [];
  const active = input.accountIds.filter((id) => {
    if (settings.sites[id]?.paused) paused.push(id);
    return !settings.sites[id]?.paused;
  });
  const assignedAt = (id: string) => stored.get(id)?.assignedAt ?? input.now.toISOString();

  for (const id of active) {
    const day = settings.sites[id]?.day;
    if (!day || !WEEKDAYS.includes(day)) continue;
    placed.set(id, { accountId: id, day, source: "owner", assignedAt: assignedAt(id) });
    load[day]++;
  }
  for (const id of active) {
    const kept = stored.get(id);
    if (placed.has(id) || !kept || !settings.days.includes(kept.day)) continue;
    placed.set(id, { accountId: id, day: kept.day, source: "stored", assignedAt: kept.assignedAt });
    load[kept.day]++;
  }
  for (const id of active) {
    if (placed.has(id)) continue;
    const day = settings.days.reduce((best, d) => load[d] < load[best] ? d : best, settings.days[0]!);
    placed.set(id, { accountId: id, day, source: "new", assignedAt: input.now.toISOString() });
    load[day]++;
  }

  return {
    assignments: active.map((id) => placed.get(id)!),
    paused,
    load,
    overCapacity: WEEKDAYS.some((d) => load[d] > settings.dailyMax),
  };
}

/** The local calendar date (YYYY-MM-DD) of `at` in `timeZone`. */
export function localDate(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short" }).format(at);
}

function weekdayOf(date: string): Weekday {
  return WEEKDAYS[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7]!;
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The latest date on or before `today` that falls on `day`. */
export function lastOccurrence(day: Weekday, today: string): string {
  const back = (WEEKDAYS.indexOf(weekdayOf(today)) - WEEKDAYS.indexOf(day) + 7) % 7;
  return addDays(today, -back);
}

export interface DueCheck {
  accountId: string;
  /** The rota date this check belongs to. */
  dueDate: string;
  /** True when the rota date has passed: a catch-up. */
  missed: boolean;
}

export interface DueToday {
  today: string;
  weekday: Weekday;
  /** False on a day that is neither a care day nor a site's own day: nothing runs. */
  careDay: boolean;
  /** Sites already checked today; they count against `dailyMax`. */
  checkedToday: number;
  /** At most `dailyMax` less the checks already done today, oldest rota date first. */
  due: DueCheck[];
  /** Outstanding but over today's maximum; first in line on the next care day. */
  deferred: DueCheck[];
}

/**
 * What to check today. Each active site owes one check per week, dated on
 * its rota day; a check on or after that date settles it. Outstanding
 * checks run oldest date first (a never-checked site before a checked one
 * on the same date) and never more than `dailyMax` in a day, so a missed
 * day is caught up without doubling the load. A week missed entirely still
 * owes only one check. A site placed after its rota day this week waits
 * for next week, and a date the owner skipped owes nothing. Checks already
 * made today count against the maximum, so asking again after checking
 * does not open the next batch. On a day outside the care days, only the
 * sites the owner put on that day run.
 */
export function dueToday(input: {
  now: Date;
  timeZone: string;
  settings: CareSettings;
  assignments: readonly RotaAssignment[];
  /** Account id -> last check (ISO). */
  lastChecked: ReadonlyMap<string, string>;
}): DueToday {
  const { settings, timeZone } = input;
  const today = localDate(input.now, timeZone);
  const weekday = weekdayOf(today);
  const ownDayOnly = !settings.days.includes(weekday);
  const assignments = ownDayOnly ? input.assignments.filter((a) => a.day === weekday) : input.assignments;
  const careDay = assignments.length > 0;
  const checkedToday = [...input.lastChecked.values()].filter((at) => localDate(new Date(at), timeZone) === today).length;
  if (!careDay) return { today, weekday, careDay, checkedToday, due: [], deferred: [] };

  const outstanding: (DueCheck & { last: string })[] = [];
  for (const a of assignments) {
    const dueDate = lastOccurrence(a.day, today);
    if (dueDate < localDate(new Date(a.assignedAt), timeZone)) continue;
    if (settings.sites[a.accountId]?.skip?.includes(dueDate)) continue;
    const last = input.lastChecked.get(a.accountId);
    if (last && localDate(new Date(last), timeZone) >= dueDate) continue;
    outstanding.push({ accountId: a.accountId, dueDate, missed: dueDate < today, last: last ?? "" });
  }
  outstanding.sort((x, y) => x.dueDate.localeCompare(y.dueDate) || x.last.localeCompare(y.last) || x.accountId.localeCompare(y.accountId));
  const strip = ({ last: _, ...check }: DueCheck & { last: string }): DueCheck => check;
  const room = Math.max(0, settings.dailyMax - checkedToday);
  return {
    today, weekday, careDay, checkedToday,
    due: outstanding.slice(0, room).map(strip),
    deferred: outstanding.slice(room).map(strip),
  };
}
