// What the In person tab shows (#727): the store's events sorted into Next
// up, Coming up (with clashes), After, Check this and Elsewhere, plus the
// .ics file behind "Add to calendar". Read only: nothing here writes.
import { listCalendarPlaceholders } from "../scheduling/calendar-placeholders.js";
import { utcToZonedTime } from "../apply/zoned-time.js";
import { ownerTimeZone } from "../config/owner-zone.js";
import type { DbOption } from "../store/gigs.js";
import { listInPersonEvents, type InPersonEvent } from "../store/in-person.js";
import { milesBetween } from "../matching/gate.js";
import { listInterviewRounds } from "../store/interview-rounds.js";
import { foldText } from "../store/text-key.js";

export interface InPersonSettings {
  /** The owner's home area, e.g. a city. Free text. */
  area?: string;
  travelCities?: string[];
  topics?: string[];
  eventsPerMonth?: number;
  /** Where distances are measured from (`profile.homeBase`). */
  home?: { city: string; lat: number; lng: number };
  /** How far an event may be and still come up: `inPerson.radiusMiles`, else the widest group radius. */
  radiusMiles?: number;
  /** Where the radius came from: the tab's own setting or the owner's groups. */
  radiusSource?: "in-person" | "groups";
}

export interface Clash {
  kind: "event" | "interview" | "hold";
  title: string;
  startsAt: string;
  /** The other In person event's id, for kind "event". */
  eventId?: number;
}

export interface ListedEvent extends InPersonEvent {
  clashes: Clash[];
  /** Which of the owner's places it is in: the area, a travel city, or null when no place is set up. */
  placeLabel: string | null;
  /** Miles from the owner's home base, when both have coordinates. */
  distanceMiles: number | null;
  /** The distance against the radius, in words ("38 mi from Springfield, beyond your 25 mi radius"); null without a radius. */
  distanceNote: string | null;
  /** True when the event is measured beyond the radius: it is not listed as coming up. */
  outsideRadius: boolean;
}

export interface InPersonView {
  nextUp: (ListedEvent & { nextAction: string }) | null;
  comingUp: ListedEvent[];
  /** Went events waiting for who was met or a follow-up. */
  after: ListedEvent[];
  /** No date or no place: it may not be an event at all. */
  check: ListedEvent[];
  /** Upcoming events in none of the owner's places, when places are set. */
  elsewhere: ListedEvent[];
  /** Followed up or passed, newest first. */
  past: ListedEvent[];
  /** Going events this calendar month against the owner's goal. */
  thisMonth: { going: number; goal: number | null };
}

const HOUR = 3_600_000;
/** An event with no end time is taken to last this long for clashes. */
const DEFAULT_LENGTH = 2 * HOUR;

const span = (startsAt: string, endsAt: string | null | undefined) => {
  const start = Date.parse(startsAt);
  const end = endsAt ? Date.parse(endsAt) : NaN;
  return [start, Number.isNaN(end) || end <= start ? start + DEFAULT_LENGTH : end] as const;
};

const overlaps = (a: readonly [number, number], b: readonly [number, number]) => a[0] < b[1] && b[0] < a[1];

/** The owner's place the event is in: a word match of the area or a travel city against venue and address. */
export function placeLabel(event: Pick<InPersonEvent, "venue" | "address">, settings: InPersonSettings): string | null {
  const places = [settings.area, ...(settings.travelCities ?? [])].map((place) => place?.trim()).filter(Boolean) as string[];
  if (!places.length) return null;
  const where = ` ${foldText(`${event.venue ?? ""} ${event.address ?? ""}`).replace(/[^\p{L}\p{N}]+/gu, " ")} `;
  return places.find((place) => where.includes(` ${foldText(place).replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `)) ?? "";
}

/** Distance from home against the radius. Only an event it can measure is outside; the rest fall back to the place words. */
export function distanceCheck(event: Pick<InPersonEvent, "lat" | "lng">, settings: InPersonSettings):
  Pick<ListedEvent, "distanceMiles" | "distanceNote" | "outsideRadius"> {
  const { home, radiusMiles } = settings;
  const miles = home && event.lat !== null && event.lng !== null ? milesBetween(home, { lat: event.lat, lng: event.lng }) : null;
  if (radiusMiles === undefined) return { distanceMiles: miles, distanceNote: null, outsideRadius: false };
  if (!home) return { distanceMiles: null, distanceNote: `No home base set: set one in your profile to apply the ${radiusMiles} mi radius.`, outsideRadius: false };
  if (miles === null) return { distanceMiles: null, distanceNote: `No coordinates for this event: distance unknown (limit ${radiusMiles} mi).`, outsideRadius: false };
  const shown = miles < 10 ? miles.toFixed(1) : String(Math.round(miles));
  return miles <= radiusMiles
    ? { distanceMiles: miles, distanceNote: `${shown} mi from ${home.city}, limit ${radiusMiles} mi`, outsideRadius: false }
    : { distanceMiles: miles, distanceNote: `${shown} mi from ${home.city}, beyond your ${radiusMiles} mi radius`, outsideRadius: true };
}

/** What the owner can do now about the next event. */
export function nextAction(event: InPersonEvent, now: number): string {
  if (event.stage === "found" && event.kind === "career-fair") {
    return event.paid ? "Decide if the fair is worth the cost, then register on the site and mark Going."
      : event.signUpUrl ? "Register on the fair's site if you want to go, then mark Going." : "Decide if you are going to the fair.";
  }
  if (event.stage === "going" && event.kind === "career-fair" && (Date.parse(event.startsAt) - now) / HOUR > 24) {
    return "You are going. Look over the employers attending and bring copies of your resume.";
  }
  if (event.stage === "found") {
    return event.paid ? "Decide if it is worth the cost, then sign up on the site and mark Going."
      : event.signUpUrl ? "Sign up on the site if you want to go, then mark Going." : "Decide if you are going.";
  }
  const hours = (Date.parse(event.startsAt) - now) / HOUR;
  if (hours <= 24) return "Leave in time; bring a short intro of what you do.";
  return "You are going. Check the place and time the day before.";
}

export function inPersonView(opts: DbOption & { now?: number; settings?: InPersonSettings } = {}): InPersonView {
  const now = opts.now ?? Date.now();
  const settings = opts.settings ?? {};
  const events = listInPersonEvents(opts);
  const others: Array<Clash & { span: readonly [number, number] }> = [
    ...listInterviewRounds({}, opts).filter((round) => round.startsAt).map((round) => ({
      kind: "interview" as const, title: `Interview (${round.type})`, startsAt: round.startsAt!, span: span(round.startsAt!, round.endsAt),
    })),
    ...listCalendarPlaceholders({ ...opts, activeOnly: true, now: new Date(now).toISOString() }).map((hold) => ({
      kind: "hold" as const, title: `Hold: ${hold.windowLabel || hold.contactName}`, startsAt: hold.startsAt, span: span(hold.startsAt, hold.endsAt),
    })),
  ];
  const going = events.filter((event) => event.stage === "going" && event.dateKnown);
  const listed = (event: InPersonEvent): ListedEvent => {
    const mine = span(event.startsAt, event.endsAt);
    const clashes: Clash[] = !event.dateKnown || event.stage === "passed" ? [] : [
      ...going.filter((other) => other.id !== event.id && overlaps(mine, span(other.startsAt, other.endsAt)))
        .map((other) => ({ kind: "event" as const, title: other.title, startsAt: other.startsAt, eventId: other.id })),
      ...others.filter((other) => overlaps(mine, other.span)).map(({ span: _span, ...clash }) => clash),
    ];
    return { ...event, clashes, placeLabel: placeLabel(event, settings), ...distanceCheck(event, settings) };
  };

  const upcoming = (event: InPersonEvent) => span(event.startsAt, event.endsAt)[1] > now;
  const comingUp: ListedEvent[] = [];
  const elsewhere: ListedEvent[] = [];
  const check: ListedEvent[] = [];
  const after: ListedEvent[] = [];
  const past: ListedEvent[] = [];
  for (const event of events.map(listed)) {
    if (event.stage === "passed" || event.stage === "followed-up") past.push(event);
    else if (event.stage === "went") after.push(event);
    else if (event.checkReason) check.push(event);
    else if (!upcoming(event)) after.push(event);
    // A measured distance wins over the place words: inside the radius comes up, beyond it is elsewhere.
    else if (event.outsideRadius) elsewhere.push(event);
    else if (event.placeLabel === "" && event.distanceMiles === null) elsewhere.push(event);
    else if (event.placeLabel === "" && settings.radiusMiles === undefined) elsewhere.push(event);
    else comingUp.push(event);
  }
  past.sort((a, b) => b.startsAt.localeCompare(a.startsAt));
  const next = comingUp.find((event) => event.stage === "going") ?? comingUp[0] ?? null;
  const zone = ownerTimeZone();
  const month = utcToZonedTime(new Date(now).toISOString(), zone).slice(0, 7);
  return {
    nextUp: next && { ...next, nextAction: nextAction(next, now) },
    comingUp,
    after,
    check,
    elsewhere,
    past,
    thisMonth: {
      going: events.filter((event) => event.dateKnown && utcToZonedTime(event.startsAt, zone).startsWith(month)
        && ["going", "went", "followed-up"].includes(event.stage)).length,
      goal: settings.eventsPerMonth ?? null,
    },
  };
}

// iCalendar (RFC 5545) for "Add to calendar".

const icsText = (value: string) => value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const icsTime = (instant: number) => new Date(instant).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/** Lines longer than 75 octets are folded with CRLF and a space. */
function fold(line: string): string {
  const out: string[] = [];
  let rest = line;
  while (Buffer.byteLength(rest) > 75) {
    let cut = 75;
    while (Buffer.byteLength(rest.slice(0, cut)) > 75) cut--;
    out.push(rest.slice(0, cut));
    rest = ` ${rest.slice(cut)}`;
  }
  out.push(rest);
  return out.join("\r\n");
}

/** One VEVENT in a VCALENDAR, times in UTC. The UID is stable, so adding it twice updates the one entry. */
export function eventIcs(event: InPersonEvent, now = Date.now()): string {
  const [start, end] = span(event.startsAt, event.endsAt);
  const description = [
    event.organizer && `Organizer: ${event.organizer}`,
    event.cost && `Cost: ${event.cost}`,
    event.paid && "Paid event: not booked by GigRadar.",
    event.signUpUrl && `Sign up: ${event.signUpUrl}`,
    event.employers.length > 0 && `Employers: ${event.employers.join(", ")}`,
  ].filter(Boolean).join("\n");
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//gigradar//In person//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:in-person-${event.id}@gigradar`,
    `DTSTAMP:${icsTime(now)}`,
    `DTSTART:${icsTime(start)}`,
    `DTEND:${icsTime(end)}`,
    `SUMMARY:${icsText(event.title)}`,
    ...(event.venue || event.address ? [`LOCATION:${icsText([event.venue, event.address].filter(Boolean).join(", "))}`] : []),
    ...(description ? [`DESCRIPTION:${icsText(description)}`] : []),
    ...(event.signUpUrl ? [`URL:${event.signUpUrl}`] : []),
    "END:VEVENT", "END:VCALENDAR",
  ];
  return `${lines.map(fold).join("\r\n")}\r\n`;
}
