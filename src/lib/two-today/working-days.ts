// Calendar days in the owner's zone: which are working days, and which week a moment is in.
import { utcToZonedTime, zonedTimeToUtc } from "../apply/zoned-time.js";

export const localDay = (instant: string, zone: string) => utcToZonedTime(instant, zone).slice(0, 10);

export function addDays(day: string, days: number): string {
  const at = new Date(`${day}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

export const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

export function isWorkingDay(day: string, holidays: readonly string[]): boolean {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return weekday !== 0 && weekday !== 6 && !holidays.includes(day);
}

/** The working day that is `count` working days after `day`. With 0: `day` itself, or the next working day. */
export function addWorkingDays(day: string, count: number, holidays: readonly string[]): string {
  let at = day;
  for (let left = count; left > 0; ) {
    at = addDays(at, 1);
    if (isWorkingDay(at, holidays)) left -= 1;
  }
  while (!isWorkingDay(at, holidays)) at = addDays(at, 1);
  return at;
}

/** 09:00 in the owner's zone on that day. */
export const morningOf = (day: string, zone: string) => zonedTimeToUtc(`${day}T09:00`, zone);

/** When the welcome may be drafted: 09:00 in the owner's zone on that working day. */
export function welcomeDueAt(acceptedAt: string, workingDays: number, holidays: readonly string[], zone: string): string {
  return morningOf(addWorkingDays(localDay(acceptedAt, zone), workingDays, holidays), zone);
}

/** The Monday of the week a day is in. */
export function weekOf(day: string): string {
  return addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));
}
