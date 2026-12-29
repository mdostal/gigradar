// Read local openings from an employer's own careers page (PANT-3982).
//
// Pure: takes HTML something else loaded (the `employer-page` adapter after
// its robots.txt check, or the owner's own tab) and reads the schema.org
// JobPosting JSON-LD the page states. Nothing is guessed:
//
// - a posting becomes a Gig only with a real per-listing URL: its own
//   `url`, or the page itself when the page states exactly one posting;
//   otherwise it is a lead for the owner's "check this" list;
// - coordinates come only from a stated `jobLocation.geo`;
// - pay only from a stated `baseSalary`;
// - contacts only from what the page publishes (`applicationContact`, or the
//   employer's Organization/LocalBusiness email, telephone or contactPoint);
// - how to apply is built by `buildHowToApply()`, which drops any action
//   whose evidence is missing.
import { createHash } from "node:crypto";
import type { Gig, Rate } from "../types.js";
import { buildHowToApply, type LocalCategory, type PublishedContact } from "./how-to-apply.js";

export const LOCAL_OPENINGS_SOURCE_ID = "local-openings";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const isObject = (value: Json | undefined): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value);
const str = (value: Json | undefined): string | null => typeof value === "string" ? value.trim() || null : typeof value === "number" ? String(value) : null;
const first = (value: Json | undefined): Json | undefined => Array.isArray(value) ? value[0] : value;
const list = (value: Json | undefined): Json[] => value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
const types = (node: JsonObject): string[] => list(node["@type"]).map((t) => String(t ?? ""));

function* walk(node: Json | undefined): Generator<JsonObject> {
  if (Array.isArray(node)) for (const item of node) yield* walk(item);
  else if (isObject(node)) {
    yield node;
    if (node["@graph"]) yield* walk(node["@graph"]);
  }
}

const decodeEntities = (text: string) => text
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");

const stripTags = (html: string) => decodeEntities(html.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(?:p|li|div|h\d)>/gi, "\n").replace(/<[^>]+>/g, " "))
  .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n\n").trim();

const LD_JSON = /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;

/** Every JSON-LD node on the page, `@graph` members included. Blocks that are not JSON are skipped. */
export function jsonLdNodes(html: string): JsonObject[] {
  const nodes: JsonObject[] = [];
  for (const match of html.matchAll(LD_JSON)) {
    let parsed: Json;
    try {
      parsed = JSON.parse((match[1] ?? "").trim()) as Json;
    } catch {
      try {
        parsed = JSON.parse(decodeEntities((match[1] ?? "").trim())) as Json;
      } catch {
        continue;
      }
    }
    nodes.push(...walk(parsed));
  }
  return nodes;
}

function absoluteUrl(value: string | null, base: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(value, base);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

function addressLine(address: Json | undefined): string | null {
  const a = first(address);
  if (typeof a === "string") return a.trim() || null;
  if (!isObject(a)) return null;
  const part = (key: string) => {
    const v = first(a[key]);
    return str(isObject(v) ? v.name : v);
  };
  const line = ["streetAddress", "addressLocality", "addressRegion", "postalCode"].map(part).filter(Boolean).join(", ");
  return line || null;
}

/** "Town, ST" for the gig's location line (what the gate's location rule reads). */
function localityOf(address: Json | undefined): string | null {
  const a = first(address);
  if (!isObject(a)) return null;
  const town = str(a.addressLocality);
  const region = str(a.addressRegion);
  return [town, region].filter(Boolean).join(", ") || null;
}

function geoOf(place: JsonObject): { lat: number; lng: number } | undefined {
  const g = first(place.geo);
  if (!isObject(g)) return undefined;
  const lat = Number(str(g.latitude));
  const lng = Number(str(g.longitude));
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return undefined;
  return { lat, lng };
}

const UNIT: Record<string, Rate["unit"]> = { HOUR: "hour", MONTH: "month", YEAR: "year" };

function rateOf(baseSalary: Json | undefined): Rate | undefined {
  const s = first(baseSalary);
  if (!isObject(s)) return undefined;
  const value = first(s.value);
  const unitText = (str(isObject(value) ? value.unitText : undefined) ?? str(s.unitText) ?? "").toUpperCase();
  const unit = UNIT[unitText];
  if (!unit) return undefined;
  const num = (v: Json | undefined) => {
    const n = Number(str(v));
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const min = isObject(value) ? num(value.minValue) ?? num(value.value) : num(value);
  const max = isObject(value) ? num(value.maxValue) ?? num(value.value) : num(value);
  if (min === undefined && max === undefined) return undefined;
  return { ...(min !== undefined && { min }), ...(max !== undefined && { max }), unit };
}

function employmentTypeOf(value: Json | undefined): Gig["employmentType"] {
  const kinds = list(value).map((v) => String(v).toUpperCase().replace(/[\s-]/g, "_"));
  if (kinds.includes("CONTRACTOR") || kinds.includes("TEMPORARY")) return "contract";
  if (kinds.includes("FULL_TIME")) return "full-time";
  return undefined;
}

function isoDate(value: string | null): string | undefined {
  if (!value) return undefined;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
}

function contactsOf(node: JsonObject | undefined, publishedOn: string): PublishedContact[] {
  if (!node) return [];
  const contacts: PublishedContact[] = [];
  const email = str(node.email);
  const telephone = str(node.telephone);
  if (email || telephone) contacts.push({ email, telephone, role: str(node.contactType), publishedOn });
  for (const point of list(node.contactPoint)) {
    if (!isObject(point)) continue;
    const e = str(point.email);
    const t = str(point.telephone);
    if (e || t) contacts.push({ email: e, telephone: t, role: str(point.contactType), publishedOn });
  }
  return contacts;
}

/** A stated ApplyAction's target (a URL, or an EntryPoint's urlTemplate). */
function applyActionUrl(actions: Json | undefined, base: string): string | null {
  for (const action of list(actions)) {
    if (!isObject(action) || !types(action).includes("ApplyAction")) continue;
    for (const target of list(action.target)) {
      const url = absoluteUrl(typeof target === "string" ? target : isObject(target) ? str(target.urlTemplate) ?? str(target.url) : null, base);
      if (url) return url;
    }
  }
  return null;
}

const EMPLOYER_TYPES = /(?:Organization|LocalBusiness|Restaurant|Store|FoodEstablishment|School|MedicalClinic|MedicalBusiness|Dentist|HomeAndConstructionBusiness|Plumber|Electrician|HVACBusiness|AutoRepair|CafeOrCoffeeShop|Bakery|BarOrPub|Hotel|LodgingBusiness|EducationalOrganization|CollegeOrUniversity)$/;

export interface LocalJobPageOptions {
  /** The kind of workplace, as the owner tagged this employer page. */
  category?: LocalCategory | null;
  /** The role to ask for when walking in, as the owner set it for this employer. */
  askFor?: string | null;
  /** Which adapter read the page, recorded on each gig's `raw`. */
  adapter: string;
  /** What the adapter's terms check said, recorded on each gig's `raw`. */
  terms: string;
  now?: Date;
}

/** Something on a local page that is not a usable opening: the owner checks it by hand. */
export interface LocalLead {
  /** Stable dedupe key: page URL plus the posting's title. */
  key: string;
  title: string;
  company: string | null;
  pageUrl: string;
  reason: string;
  adapter: string;
  category: LocalCategory | null;
  address: string | null;
}

export interface LocalJobPageResult {
  openings: Gig[];
  leads: LocalLead[];
}

const externalIdOf = (url: string) => createHash("sha256").update(url).digest("hex").slice(0, 24);

export function leadKey(pageUrl: string, title: string): string {
  return createHash("sha256").update(`${pageUrl}\n${title.trim().toLowerCase()}`).digest("hex").slice(0, 24);
}

/**
 * The openings a local employer page states as schema.org JobPosting
 * JSON-LD. Postings with no listing URL of their own come back as leads.
 * A page with no JobPosting at all gives no openings and no leads; the
 * caller decides whether that is a lead (it is, for an owner-listed page).
 */
export function parseLocalJobPage(html: string, pageUrl: string, opts: LocalJobPageOptions): LocalJobPageResult {
  const nodes = jsonLdNodes(html);
  const postings = nodes.filter((n) => types(n).includes("JobPosting"));
  const employer = nodes.find((n) => !types(n).includes("JobPosting") && types(n).some((t) => EMPLOYER_TYPES.test(t)));
  const category = opts.category ?? null;
  const openings: Gig[] = [];
  const leads: LocalLead[] = [];
  const seen = new Set<string>();

  for (const posting of postings) {
    const title = str(posting.title) ?? str(posting.name);
    if (!title) continue;
    const org = first(posting.hiringOrganization);
    const orgNode = isObject(org) ? org : undefined;
    const company = str(orgNode?.name) ?? (typeof org === "string" ? org.trim() || null : null) ?? str(employer?.name);

    const place = list(posting.jobLocation).find(isObject) as JsonObject | undefined;
    const address = place ? addressLine(place.address) : null;
    const remote = list(posting.jobLocationType).some((t) => String(t).toUpperCase() === "TELECOMMUTE");

    const ownUrl = absoluteUrl(str(posting.url), pageUrl);
    const listingUrl = ownUrl ?? (postings.length === 1 ? absoluteUrl(pageUrl, pageUrl) : null);
    if (!listingUrl) {
      leads.push({
        key: leadKey(pageUrl, title),
        title,
        company,
        pageUrl,
        reason: "The page lists this opening but gives it no page of its own; open the careers page and look for it.",
        adapter: opts.adapter,
        category,
        address,
      });
      continue;
    }
    if (seen.has(listingUrl)) continue;
    seen.add(listingUrl);

    const description = str(posting.description) ? stripTags(str(posting.description)!) : undefined;
    const applyUrl = applyActionUrl(posting.potentialAction, pageUrl);
    const contacts = [
      ...contactsOf(isObject(first(posting.applicationContact)) ? first(posting.applicationContact) as JsonObject : undefined, pageUrl),
      ...contactsOf(orgNode, pageUrl),
      ...contactsOf(employer, pageUrl),
    ];
    const openingHours = list(employer?.openingHours).map((h) => str(h)).filter(Boolean).join("; ") || null;
    const howToApply = buildHowToApply({
      listingUrl,
      applyUrl,
      contacts,
      address,
      category,
      listingText: description ?? null,
      askFor: opts.askFor ?? null,
      openingHours,
      remote,
    });

    const geo = place ? geoOf(place) : undefined;
    const rate = rateOf(posting.baseSalary);
    const employmentType = employmentTypeOf(posting.employmentType);
    const postedAt = isoDate(str(posting.datePosted));
    const closesAt = isoDate(str(posting.validThrough));
    const location = remote ? "Remote" : place ? localityOf(place.address) ?? address : null;

    openings.push({
      sourceId: LOCAL_OPENINGS_SOURCE_ID,
      externalId: externalIdOf(listingUrl),
      title,
      ...(company && { company }),
      url: listingUrl,
      ...(applyUrl && applyUrl !== listingUrl && { applyUrl }),
      ...(rate && { rate }),
      remote,
      ...(location && { location }),
      ...(geo && { geo }),
      ...(howToApply.length && { howToApply }),
      ...(employmentType && { employmentType }),
      ...(postedAt && { postedAt }),
      ...(closesAt && { closesAt }),
      ...(description && { description: description.slice(0, 20_000) }),
      raw: { adapter: opts.adapter, terms: opts.terms, pageUrl, category, readAt: (opts.now ?? new Date()).toISOString() },
    });
  }
  return { openings, leads };
}
