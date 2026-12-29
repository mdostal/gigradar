// Event sources for the In person tab (#727). Pure parsers plus one import:
// gigradar fetches nothing here. A community calendar feed (.ics) is text the
// owner or an agent passes in; an event page is HTML the owner's own signed-in
// tab already shows (see docs/in-person-sources.md for each site's terms).
// What a source does not state stays unset; nothing is signed up for.
import { isValidTimeZone, zonedTimeToUtc } from "../apply/zoned-time.js";
import { ownerTimeZone } from "../config/owner-zone.js";
import { parseCalendarInvite } from "../inbox/interview-invite.js";
import type { DbOption } from "../store/gigs.js";
import { addInPersonEvent, type AddEventInput } from "../store/in-person.js";
import { canonicalEventUrl } from "../store/event-match.js";

/** One event read from a source, ready for addInPersonEvent. */
export interface SourcedEvent extends AddEventInput {
  sourceRef: string;
  platform: string;
}

const clip = (value: string | null | undefined, max = 500) => value?.trim() ? value.trim().slice(0, max) : null;

function hostOf(url: string | null | undefined): string | null {
  const canonical = canonicalEventUrl(url ?? null);
  return canonical ? new URL(canonical).hostname : null;
}

/**
 * Every dated, not cancelled VEVENT of an iCalendar feed. `feedRef` names the
 * feed (its URL, or any stable label) so an event re-read from it keeps its row.
 * A recurring event is read at its first date only.
 */
export function parseCalendarFeed(ics: string, feedRef: string): SourcedEvent[] {
  const unfolded = ics.replace(/\r?\n[ \t]/g, "");
  const lines = unfolded.split(/\r?\n/);
  const header: string[] = [];
  const blocks: string[][] = [];
  let depth = 0;
  let current: string[] | null = null;
  for (const line of lines) {
    const upper = line.trim().toUpperCase();
    if (upper === "BEGIN:VCALENDAR") continue;
    if (upper === "END:VCALENDAR") break;
    if (upper.startsWith("BEGIN:")) {
      depth++;
      if (upper === "BEGIN:VEVENT" && depth === 1) current = [];
    }
    if (current) current.push(line);
    else if (depth === 0 && line.trim()) header.push(line);
    if (upper.startsWith("END:")) {
      depth = Math.max(0, depth - 1);
      if (upper === "END:VEVENT" && depth === 0 && current) {
        blocks.push(current);
        current = null;
      }
    }
  }
  const platform = hostOf(feedRef) ?? "calendar-feed";
  const events: SourcedEvent[] = [];
  for (const block of blocks) {
    const invite = parseCalendarInvite(["BEGIN:VCALENDAR", ...header, ...block, "END:VCALENDAR"].join("\r\n"));
    if (!invite?.startsAt || !invite.summary || invite.cancelled) continue;
    const prop = (name: string) => block.find((line) => new RegExp(`^${name}[;:]`, "i").test(line))?.replace(/^[^:]*:/, "").trim();
    const url = /^https?:\/\//i.test(prop("URL") ?? "") ? prop("URL")! : null;
    const organizer = /CN="?([^";:]+)/i.exec(block.find((line) => /^ORGANIZER[;:]/i.test(line)) ?? "")?.[1]?.trim();
    const ref = invite.uid ?? `${invite.summary}|${invite.startsAt}`;
    events.push({
      title: invite.summary.slice(0, 250), startsAt: invite.startsAt, endsAt: invite.endsAt, timeZone: invite.timeZone,
      url, venue: clip(invite.location), organizer: clip(organizer ?? null),
      sourceRef: `feed:${feedRef}#${ref}`.slice(0, 500), platform,
    });
  }
  return events;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const isObject = (value: Json | undefined): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value);
const str = (value: Json | undefined): string | null => typeof value === "string" ? value.trim() || null : typeof value === "number" ? String(value) : null;
const first = (value: Json | undefined): Json | undefined => Array.isArray(value) ? value[0] : value;
const types = (node: JsonObject): string[] => (Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]]).map((t) => String(t ?? ""));

function* walk(node: Json | undefined): Generator<JsonObject> {
  if (Array.isArray(node)) for (const item of node) yield* walk(item);
  else if (isObject(node)) {
    yield node;
    if (node["@graph"]) yield* walk(node["@graph"]);
  }
}

const decodeEntities = (text: string) => text
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** A schema.org date: with an offset it is an instant; without one it is read in `zone`. Date-only is not placed. */
function readDate(value: string | null, zone: string): string | null {
  if (!value) return null;
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(value);
  if (!m) return null;
  try {
    if (m[4]) return new Date(value).toISOString();
    return zonedTimeToUtc(`${m[1]}T${m[2]}`, zone);
  } catch {
    return null;
  }
}

function placeOf(location: Json | undefined): { venue: string | null; address: string | null; online: boolean } {
  const places = (Array.isArray(location) ? location : [location]).filter((l): l is JsonObject | string => typeof l === "string" || isObject(l));
  let online = false;
  for (const place of places) {
    if (typeof place === "string") return { venue: clip(place), address: null, online };
    if (types(place).includes("VirtualLocation")) { online = true; continue; }
    const address = first(place.address);
    const line = typeof address === "string" ? address : isObject(address)
      ? ["streetAddress", "addressLocality", "addressRegion", "postalCode", "addressCountry"]
        .map((key) => str(isObject(first(address[key])) ? (first(address[key]) as JsonObject).name : address[key])).filter(Boolean).join(", ")
      : "";
    return { venue: clip(str(place.name)), address: clip(line || null), online };
  }
  return { venue: null, address: null, online };
}

function costOf(offers: Json | undefined): { cost: string | null; paid: boolean | null } {
  const list = (Array.isArray(offers) ? offers : [offers]).filter(isObject);
  if (!list.length) return { cost: null, paid: null };
  const prices = list.map((offer) => ({ price: Number(str(offer.price) ?? str(offer.lowPrice) ?? NaN), currency: str(offer.priceCurrency) ?? "" }))
    .filter((offer) => Number.isFinite(offer.price));
  if (!prices.length) return { cost: null, paid: null };
  const top = prices.reduce((a, b) => (b.price > a.price ? b : a));
  if (top.price === 0) return { cost: "Free", paid: false };
  return { cost: `${top.currency} ${top.price}`.trim(), paid: true };
}

/**
 * The schema.org Event(s) an event page states in its JSON-LD, read from HTML
 * the owner's tab already loaded. A start without an offset is read in
 * `timeZone` (default: the owner's zone). Pages with no Event give [].
 */
export function parseEventPage(html: string, pageUrl: string, opts: { timeZone?: string } = {}): SourcedEvent[] {
  const zone = opts.timeZone && isValidTimeZone(opts.timeZone) ? opts.timeZone : ownerTimeZone();
  const platform = hostOf(pageUrl) ?? "event-page";
  const events: SourcedEvent[] = [];
  for (const match of html.matchAll(/<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)) {
    let data: Json;
    try {
      data = JSON.parse(match[1]!.trim()) as Json;
    } catch {
      try { data = JSON.parse(decodeEntities(match[1]!.trim())) as Json; } catch { continue; }
    }
    for (const node of walk(data)) {
      if (!types(node).some((t) => /Event$/.test(t))) continue;
      const title = str(node.name);
      const startsAt = readDate(str(node.startDate), zone);
      if (!title || !startsAt) continue;
      if (/EventCancelled$/.test(str(node.eventStatus) ?? "")) continue;
      const endsAt = readDate(str(node.endDate), zone);
      const place = placeOf(node.location);
      const online = place.online || /OnlineEventAttendanceMode$/.test(str(node.eventAttendanceMode) ?? "");
      const organizer = first(node.organizer);
      const ownUrl = str(node.url) && /^https?:\/\//i.test(str(node.url)!) ? str(node.url)! : null;
      const url = ownUrl ?? pageUrl;
      events.push({
        title: decodeEntities(title).slice(0, 250), startsAt, endsAt: endsAt && endsAt > startsAt ? endsAt : null,
        timeZone: zone, url, venue: place.venue, address: place.address,
        organizer: clip(isObject(organizer) ? str(organizer.name) : str(organizer)),
        ...costOf(node.offers),
        ...(online && !place.venue && !place.address ? { notes: "Online event: no place to go." } : {}),
        // An event's own link names it (and keeps it when rescheduled); a venue
        // page lists several events, and dates, under its own address.
        sourceRef: (ownUrl ? `page:${canonicalEventUrl(ownUrl) ?? ownUrl}` : `page:${canonicalEventUrl(url) ?? url}|${startsAt}|${title}`).slice(0, 500), platform,
      });
    }
  }
  return events;
}

export interface ImportResult {
  added: number;
  merged: number;
  skippedPast: number;
  /** Events that could not be saved, with why. The others are saved. */
  failed: Array<{ title: string; error: string }>;
  ids: number[];
}

/**
 * Add sourced events to the tab. Events that ended more than a day ago are
 * skipped; one already known (same source, link, or date and title) stays one
 * row and only gets its empty details filled in.
 */
export function importEvents(events: readonly SourcedEvent[], opts: DbOption & { now?: number } = {}): ImportResult {
  const now = opts.now ?? Date.now();
  const result: ImportResult = { added: 0, merged: 0, skippedPast: 0, failed: [], ids: [] };
  for (const event of events) {
    if (Date.parse(event.endsAt ?? event.startsAt) < now - 24 * 3600_000) { result.skippedPast++; continue; }
    try {
      const { event: saved, merged } = addInPersonEvent(event, { ...opts, by: "source" });
      if (merged) result.merged++;
      else result.added++;
      if (!result.ids.includes(saved.id)) result.ids.push(saved.id);
    } catch (error) {
      result.failed.push({ title: event.title, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}
