/**
 * The owner's settings for urgent texts (PANT-4904): on or off, which kinds,
 * the hours a text may go out, and the address Cardea takes alerts on. All
 * of it lives in the owner's config (`urgentAlerts`), none in this repo.
 * Read from the raw config: the token stays an "env:VAR" reference here and
 * is resolved only by the sender, at the moment it sends.
 */
import { isValidTimeZone } from "../apply/zoned-time.js";

export const URGENT_KINDS = ["offer", "booking-soon", "due-soon", "work-ready", "account-problem", "blocked-run"] as const;
export type UrgentKind = (typeof URGENT_KINDS)[number];

export interface UrgentSettings {
  enabled: boolean;
  kinds: readonly UrgentKind[];
  /** Local "HH:MM" window a text may go out in; outside it, the alert waits for the next opening. Omitted => any time. */
  hours?: { from: string; to: string };
  timeZone: string;
  /** Where Cardea takes alerts. Omitted => alerts wait, pending, until it is set. */
  send?: { url: string; token?: string };
  /** How long a run waits on the owner before he is told. */
  blockedRunMinutes: number;
}

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function urgentSettingsFrom(raw: Record<string, unknown>): UrgentSettings {
  const own = record(raw.urgentAlerts);
  const profileZone = record(raw.profile).timezone;
  const zone = [own.timeZone, profileZone].find((z): z is string => typeof z === "string" && isValidTimeZone(z)) ?? "UTC";
  const kinds = Array.isArray(own.kinds) ? URGENT_KINDS.filter((k) => (own.kinds as unknown[]).includes(k)) : URGENT_KINDS;
  const hours = record(own.hours);
  const send = record(own.send);
  const minutes = typeof own.blockedRunMinutes === "number" && own.blockedRunMinutes > 0 ? own.blockedRunMinutes : 60;
  return {
    enabled: own.enabled === true,
    kinds,
    ...(typeof hours.from === "string" && typeof hours.to === "string" && HHMM.test(hours.from) && HHMM.test(hours.to) ? { hours: { from: hours.from, to: hours.to } } : {}),
    timeZone: zone,
    ...(typeof send.url === "string" && /^https?:\/\//i.test(send.url) ? { send: { url: send.url, ...(typeof send.token === "string" ? { token: send.token } : {}) } } : {}),
    blockedRunMinutes: minutes,
  };
}
