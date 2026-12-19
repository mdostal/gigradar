// Wall-clock time in a named zone <-> a UTC instant (#298). An interview is
// scheduled as "10:00 in Chicago"; the store keeps the instant and the zone
// name, so the round reads the same after a daylight-saving change and can
// be shown in the zone it was booked in. Built on Intl only.

/** True for a zone name this runtime's Intl knows (IANA names, "UTC"). */
export function isValidTimeZone(zone: string): boolean {
  if (!zone.trim()) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The zone's offset from UTC at `instant`, in milliseconds (east of UTC is positive). */
function offsetMs(instant: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(instant / 1000) * 1000;
}

const LOCAL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/;

/**
 * The UTC instant of a wall-clock time ("2026-12-10T09:30") in `zone`.
 * Throws for a malformed time or an unknown zone. A time that does not
 * exist (the hour skipped when clocks go forward) resolves to the instant
 * one hour later, the way calendars show it.
 */
export function zonedTimeToUtc(local: string, zone: string): string {
  const m = LOCAL.exec(local.trim());
  if (!m) throw new Error(`"${local}" is not a local date and time (expected YYYY-MM-DDTHH:mm)`);
  if (!isValidTimeZone(zone)) throw new Error(`Unknown time zone "${zone}"`);
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0));
  if (new Date(wall).getUTCDate() !== Number(m[3])) throw new Error(`"${local}" is not a real date`);
  let instant = wall - offsetMs(wall, zone);
  const corrected = wall - offsetMs(instant, zone);
  if (corrected !== instant) instant = Math.max(instant, corrected);
  return new Date(instant).toISOString();
}

/** The wall-clock time ("2026-12-10T09:30") an instant has in `zone`. */
export function utcToZonedTime(instant: string, zone: string): string {
  const at = new Date(instant).getTime();
  return new Date(at + offsetMs(at, zone)).toISOString().slice(0, 16);
}

/**
 * Reads a time given either with an offset ("...Z", "...-06:00") or as
 * wall-clock time in `zone`, and returns the UTC instant.
 */
export function toInstant(value: string, zone: string): string {
  const text = value.trim();
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const at = new Date(text);
    if (Number.isNaN(at.getTime())) throw new Error(`"${value}" is not a date and time`);
    return at.toISOString();
  }
  return zonedTimeToUtc(text, zone);
}

/** "Thu, Dec 10, 2026, 9:30 AM CST": an instant shown in the zone it was scheduled in. */
export function formatInZone(instant: string, zone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: zone, weekday: "short", year: "numeric", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", timeZoneName: "short",
  }).format(new Date(instant));
}
