// Reads an interview round out of a calendar invite (an iCalendar/.ics
// text) or, when there is none, out of the mail itself (#298). Pure: no
// store, no network. What the invite does not state stays unset: a round
// with no readable time is unscheduled, and a type that cannot be read from
// the words is "other". Nothing here is guessed.
import { isValidTimeZone, zonedTimeToUtc } from "../apply/zoned-time.js";
import type { RoundPerson, RoundType } from "../store/interview-rounds.js";
import { currentMessageBody, currentMessageText, type InboxMessage } from "./classify.js";

export interface ParsedInvite {
  /** The event's UID, or `mail-thread:<threadId>` for a round read from a plain mail. */
  uid: string | null;
  summary: string | null;
  /** UTC instant. Null when the invite gives no time that can be placed in a zone. */
  startsAt: string | null;
  endsAt: string | null;
  timeZone: string | null;
  people: RoundPerson[];
  link: string | null;
  /** LOCATION when it names a place, not only a meeting link (#727). */
  location?: string | null;
  cancelled: boolean;
  type: RoundType;
}

/** Windows zone names (Outlook invites) for the zones interviews are most often booked in. */
const WINDOWS_ZONES: Record<string, string> = {
  "utc": "UTC",
  "pacific standard time": "America/Los_Angeles",
  "mountain standard time": "America/Denver",
  "central standard time": "America/Chicago",
  "eastern standard time": "America/New_York",
  "gmt standard time": "Europe/London",
  "w. europe standard time": "Europe/Berlin",
  "central europe standard time": "Europe/Budapest",
  "central european standard time": "Europe/Warsaw",
  "romance standard time": "Europe/Paris",
  "israel standard time": "Asia/Jerusalem",
  "india standard time": "Asia/Kolkata",
  "singapore standard time": "Asia/Singapore",
  "tokyo standard time": "Asia/Tokyo",
  "aus eastern standard time": "Australia/Sydney",
};

function resolveZone(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const cleaned = name.trim().replace(/^"|"$/g, "").replace(/^\//, "");
  if (isValidTimeZone(cleaned)) return cleaned;
  return WINDOWS_ZONES[cleaned.toLowerCase()];
}

const ROUND_TYPE_PATTERNS: ReadonlyArray<[RegExp, RoundType]> = [
  [/\b(?:one[- ]way|pre[- ]?recorded|recorded|asynchronous|on[- ]demand)\b.{0,30}\b(?:interview|video|assessment)\b|\bAI[- ](?:led |powered |driven )?(?:interview|interviewer|screen)|\bhirevue\b/i, "ai-recorded"],
  [/\boffer (?:call|discussion)\b|\bcompensation discussion\b/i, "offer"],
  [/\bcoderbyte\b|\bhackerrank\b|\b(?:coding|technical|take[- ]home|online) assessment\b/i, "assessment"],
  [/\bpanel\b|\binterview loop\b|\bon-?site\b/i, "panel"],
  [/\btechnical\b|\bcoding\b|\bsystems? design\b|\bpair(?:ing| programming)\b|\bcode review\b/i, "technical"],
  [/\bhiring manager\b/i, "hiring-manager"],
  [/\brecruiter\b|\bphone screen\b|\bscreening call\b|\bintro(?:ductory)? call\b|\btalent (?:acquisition|partner)\b/i, "recruiter"],
];

/** The round type the text states, or "other" when it states none. */
export function guessRoundType(text: string): RoundType {
  for (const [pattern, type] of ROUND_TYPE_PATTERNS) if (pattern.test(text)) return type;
  return "other";
}

const MEETING_URL = /https?:\/\/[^\s<>"')]*(?:zoom\.us|meet\.google\.com|teams\.microsoft\.com|teams\.live\.com|webex\.com|whereby\.com|meet\.jit\.si|gotomeeting\.com|chime\.aws|bluejeans\.com|hirevue\.com|coderbyte\.com|hackerrank\.com)[^\s<>"')]*/i;
const ANY_URL = /https?:\/\/[^\s<>"')]+/i;

/** The first video-meeting link in the text, if any. */
export function findMeetingLink(text: string): string | null {
  return MEETING_URL.exec(text)?.[0].replace(/[.,;]+$/, "") ?? null;
}

interface IcsProperty {
  name: string;
  params: Record<string, string>;
  value: string;
}

function parseLine(line: string): IcsProperty | undefined {
  let quoted = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') quoted = !quoted;
    else if (line[i] === ":" && !quoted) { colon = i; break; }
  }
  if (colon < 1) return undefined;
  const [name, ...rawParams] = line.slice(0, colon).split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/);
  const params: Record<string, string> = {};
  for (const raw of rawParams) {
    const eq = raw.indexOf("=");
    if (eq > 0) params[raw.slice(0, eq).toUpperCase()] = raw.slice(eq + 1).replace(/^"|"$/g, "");
  }
  return { name: name!.toUpperCase(), params, value: line.slice(colon + 1) };
}

function unescapeText(value: string): string {
  return value.replace(/\\([nN,;\\])/g, (_, c: string) => (c === "n" || c === "N" ? "\n" : c)).trim();
}

/** An iCalendar date-time as a UTC instant and its zone, or nothing when it cannot be placed. */
function readTime(prop: IcsProperty | undefined, calendarZone: string | undefined): { at: string; zone: string } | undefined {
  if (!prop) return undefined;
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/.exec(prop.value.trim());
  if (!m) return undefined; // an all-day date, or not a date-time
  const local = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? "00"}`;
  try {
    if (m[7]) return { at: zonedTimeToUtc(local, "UTC"), zone: calendarZone ?? "UTC" };
    const zone = resolveZone(prop.params.TZID) ?? (prop.params.TZID ? undefined : calendarZone);
    return zone ? { at: zonedTimeToUtc(local, zone), zone } : undefined;
  } catch {
    return undefined;
  }
}

function person(prop: IcsProperty): RoundPerson | undefined {
  if (/^(?:ROOM|RESOURCE)$/i.test(prop.params.CUTYPE ?? "")) return undefined;
  const email = /^mailto:(.+)$/i.exec(prop.value.trim())?.[1]?.trim().toLowerCase();
  const name = prop.params.CN?.trim();
  const result: RoundPerson = {};
  if (name && name.toLowerCase() !== email) result.name = name;
  if (email) result.email = email;
  return result.name || result.email ? result : undefined;
}

/**
 * The first event of an iCalendar text as an interview round, or undefined
 * when the text holds no event. `exclude` lists the applicant's own
 * addresses, so they are not recorded as someone the round is with.
 */
export function parseCalendarInvite(ics: string, opts: { exclude?: readonly string[] } = {}): ParsedInvite | undefined {
  const lines = ics.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  const exclude = new Set((opts.exclude ?? []).map((e) => e.trim().toLowerCase()));
  const calendar = new Map<string, IcsProperty>();
  const event = new Map<string, IcsProperty>();
  const attendees: IcsProperty[] = [];
  const stack: string[] = [];
  let seenEvent = false;
  for (const line of lines) {
    const prop = parseLine(line);
    if (!prop) continue;
    if (prop.name === "BEGIN") {
      const component = prop.value.trim().toUpperCase();
      if (component === "VEVENT" && seenEvent) break;
      stack.push(component);
      continue;
    }
    if (prop.name === "END") {
      if (stack.pop() === "VEVENT") seenEvent = true;
      continue;
    }
    const inside = stack[stack.length - 1];
    if (inside === "VCALENDAR") calendar.set(prop.name, prop);
    else if (inside === "VEVENT") {
      if (prop.name === "ATTENDEE" || prop.name === "ORGANIZER") attendees.push(prop);
      else if (!event.has(prop.name)) event.set(prop.name, prop);
    }
  }
  if (!seenEvent && stack[stack.length - 1] !== "VEVENT") return undefined;

  const calendarZone = resolveZone(calendar.get("X-WR-TIMEZONE")?.value);
  const start = readTime(event.get("DTSTART"), calendarZone);
  const end = start ? readTime(event.get("DTEND"), calendarZone) : undefined;
  const summary = event.has("SUMMARY") ? unescapeText(event.get("SUMMARY")!.value) : "";
  const location = event.has("LOCATION") ? unescapeText(event.get("LOCATION")!.value) : "";
  const description = event.has("DESCRIPTION") ? unescapeText(event.get("DESCRIPTION")!.value) : "";
  const place = location.replace(new RegExp(ANY_URL.source, "gi"), "").replace(/^[\s,;:-]+|[\s,;:-]+$/g, "");

  const people: RoundPerson[] = [];
  for (const prop of attendees) {
    const p = person(prop);
    if (!p || (p.email && exclude.has(p.email))) continue;
    if (people.some((seen) => (p.email ? seen.email === p.email : seen.name === p.name))) continue;
    people.push(p);
  }

  const link = event.get("X-GOOGLE-CONFERENCE")?.value.trim()
    || ANY_URL.exec(location)?.[0]
    || findMeetingLink(description)
    || ANY_URL.exec(event.get("URL")?.value ?? "")?.[0]
    || null;

  return {
    uid: event.get("UID")?.value.trim() || null,
    summary: summary || null,
    startsAt: start?.at ?? null,
    endsAt: end && start && end.at > start.at ? end.at : null,
    timeZone: start?.zone ?? null,
    people,
    link,
    ...(place ? { location: place } : {}),
    cancelled: /^CANCEL$/i.test(calendar.get("METHOD")?.value.trim() ?? "") || /^CANCELLED$/i.test(event.get("STATUS")?.value.trim() ?? ""),
    type: guessRoundType(`${summary}\n${description}`),
  };
}

/**
 * What a plain interview mail (no calendar attachment) says about a round:
 * who wrote, a meeting link when the body has one, and the type when the
 * words state it. No time is read from prose, so the round is unscheduled.
 */
export function inviteFromMail(message: InboxMessage): ParsedInvite {
  const sender = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(message.sender);
  const email = (sender?.[2] ?? message.sender).trim().toLowerCase();
  const who: RoundPerson = {};
  if (sender?.[1]?.trim()) who.name = sender[1].trim();
  if (/^[^\s@]+@[^\s@]+$/.test(email)) who.email = email;
  return {
    uid: `mail-thread:${message.threadId}`,
    summary: message.subject.trim() || null,
    startsAt: null,
    endsAt: null,
    timeZone: null,
    people: who.name || who.email ? [who] : [],
    link: findMeetingLink(currentMessageBody(message)),
    cancelled: false,
    type: guessRoundType(currentMessageText(message)),
  };
}
