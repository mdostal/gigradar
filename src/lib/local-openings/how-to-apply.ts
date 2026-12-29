// How to apply for a local opening (PANT-3982, universal-work-modes epic).
//
// Each action is built only from evidence the source read, and the builder
// drops an action whose evidence is missing rather than filling a gap:
//
// - Apply online: the listing's own http(s) URL.
// - Email / phone: a contact the employer published (the posting's
//   `applicationContact`, or the employer's own email or telephone on the
//   same page), kept with the page it was published on. A contact's personal
//   name is never carried; only the role it reaches.
// - Walk in: a stated street address plus a reason to walk in (the listing
//   says to apply in person, or the workplace is a kind that usually takes
//   walk-ins). The role to ask for is a role ("the store manager"), never a
//   person. The off-peak window is always marked as an estimate and says
//   what it rests on; this module knows no business's real traffic.
//
// Pure: no network, no store.
import type { HowToApplyAction } from "../types.js";

/** The kinds of local workplace the source reads, as the owner tags each employer page. */
export const LOCAL_CATEGORIES = ["hospitality", "retail", "trades", "clinic", "school", "small-business"] as const;
export type LocalCategory = (typeof LOCAL_CATEGORIES)[number];

export function isLocalCategory(value: unknown): value is LocalCategory {
  return typeof value === "string" && (LOCAL_CATEGORIES as readonly string[]).includes(value);
}

/** Who to ask for at the counter, by kind of workplace, when the owner set no `askFor`. Roles only. */
const ASK_FOR: Record<LocalCategory, string> = {
  hospitality: "the general manager",
  retail: "the store manager",
  trades: "the office manager",
  clinic: "the practice manager",
  school: "the front office",
  "small-business": "the owner or manager",
};

/** Kinds of workplace where a drop-by is usual even when the listing does not invite one. */
const WALK_IN_USUAL: ReadonlySet<LocalCategory> = new Set(["hospitality", "retail", "small-business"]);

/** A quieter time to stop by, by kind of workplace. Rules of thumb, not data about any business. */
const OFF_PEAK: Record<LocalCategory, { window: string; basis: string }> = {
  hospitality: { window: "Tue–Thu, 2–4 pm", basis: "between the lunch and dinner rush at most restaurants and cafés" },
  retail: { window: "Tue–Wed, 10–11:30 am", basis: "weekday mornings are usually the quietest hours in shops" },
  trades: { window: "Mon–Thu, 1–3 pm", basis: "crews are usually out on jobs mid-day, when the office has time" },
  clinic: { window: "Tue–Thu, 1–3 pm", basis: "after the morning appointment block at most clinics" },
  school: { window: "school days, 9:30–11 am", basis: "after morning drop-off, before lunch, when the front office is calmest" },
  "small-business": { window: "Tue–Thu, mid-afternoon", basis: "outside opening, lunch and closing, the usual busy times" },
};

/** Text on a listing that invites applying in person. */
export const WALK_IN_TEXT = /\b(?:walk[- ]?ins?(?: welcome)?|apply in person|stop (?:by|in)|drop (?:by|in)|come (?:in|by) (?:and|to) (?:apply|fill out)|in-person applications?|open interviews?|hiring event)\b/i;

const EMAIL = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i;
/** A phone number as published: digits with the usual separators, 7 to 15 digits. */
const PHONE = /^\+?[\d\s().-]{7,25}$/;

function httpUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** A map search for an address. Built from the address alone; nothing is looked up. */
export function mapSearchUrl(address: string): string {
  return `https://www.openstreetmap.org/search?query=${encodeURIComponent(address)}`;
}

/** A street address worth walking to: it names a street number or a street, not only a town or a ZIP. */
export function isStreetAddress(address: string | null | undefined): address is string {
  if (!address) return false;
  return /\d/.test(address.split(",")[0] ?? "") && /[a-z]{2,}/i.test(address.split(",")[0] ?? "");
}

export interface PublishedContact {
  email?: string | null;
  telephone?: string | null;
  /** The role it reaches as the employer named it (ContactPoint.contactType). */
  role?: string | null;
  /** The page the contact is on. Required: a contact with no page is not evidence. */
  publishedOn: string;
}

export interface HowToApplyEvidence {
  /** The listing's own page. */
  listingUrl?: string | null;
  /** A separate apply link the listing names (an ATS form). Preferred over the listing page when present. */
  applyUrl?: string | null;
  contacts?: readonly PublishedContact[];
  /** The workplace street address as stated. */
  address?: string | null;
  category?: LocalCategory | null;
  /** The listing's own text, read for an invitation to apply in person. */
  listingText?: string | null;
  /** The role to ask for, from the owner's config. A personal name is refused. */
  askFor?: string | null;
  /** The employer's stated opening hours (schema.org openingHours), quoted in the off-peak basis. */
  openingHours?: string | null;
  /** The posting is remote: no walk-in. */
  remote?: boolean;
}

/** True for text that reads as a role ("the hiring manager"), false for what looks like a person's name. */
export function looksLikeRole(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 60) return false;
  if (/\b(?:manager|owner|office|desk|lead|supervisor|director|chef|hr|human resources|hiring|recruit\w*|front|counter|principal|coordinator|administrator|admin|reception\w*|staff|team|department|shift)\b/i.test(t)) return true;
  return false;
}

function contactActions(contacts: readonly PublishedContact[]): HowToApplyAction[] {
  const actions: HowToApplyAction[] = [];
  const seen = new Set<string>();
  for (const c of contacts) {
    const publishedOn = httpUrl(c.publishedOn);
    if (!publishedOn) continue;
    const role = c.role && looksLikeRole(c.role) ? c.role.trim() : undefined;
    const email = c.email?.trim().replace(/^mailto:/i, "");
    if (email && EMAIL.test(email) && !seen.has(email.toLowerCase())) {
      seen.add(email.toLowerCase());
      actions.push({ kind: "contact", channel: "email", value: email, ...(role && { role }), publishedOn });
    }
    const phone = c.telephone?.trim().replace(/^tel:/i, "");
    const digits = phone?.replace(/\D/g, "") ?? "";
    if (phone && PHONE.test(phone) && digits.length >= 7 && digits.length <= 15 && !seen.has(digits)) {
      seen.add(digits);
      actions.push({ kind: "contact", channel: "phone", value: phone, ...(role && { role }), publishedOn });
    }
  }
  return actions;
}

/**
 * The how-to-apply actions the evidence supports, in the order apply
 * online, contact, walk in. An action without evidence is left out.
 */
export function buildHowToApply(evidence: HowToApplyEvidence): HowToApplyAction[] {
  const actions: HowToApplyAction[] = [];

  const online = httpUrl(evidence.applyUrl) ?? httpUrl(evidence.listingUrl);
  if (online) actions.push({ kind: "apply-online", url: online });

  actions.push(...contactActions(evidence.contacts ?? []));

  const address = evidence.address?.trim();
  if (!evidence.remote && isStreetAddress(address)) {
    const invited = !!evidence.listingText && WALK_IN_TEXT.test(evidence.listingText);
    const usual = !!evidence.category && WALK_IN_USUAL.has(evidence.category);
    if (invited || usual) {
      const ownAskFor = evidence.askFor?.trim();
      const askFor = ownAskFor && looksLikeRole(ownAskFor)
        ? ownAskFor
        : evidence.category ? ASK_FOR[evidence.category] : "the hiring manager";
      const rule = evidence.category ? OFF_PEAK[evidence.category] : null;
      const hours = evidence.openingHours?.trim();
      actions.push({
        kind: "walk-in",
        address,
        mapUrl: mapSearchUrl(address),
        askFor,
        why: invited ? "the listing invites applying in person" : `${evidence.category === "small-business" ? "small businesses" : evidence.category} usually take walk-in applications`,
        ...(rule && {
          offPeak: {
            window: rule.window,
            estimate: true as const,
            basis: `Estimate: ${rule.basis}${hours ? `; the employer lists its hours as ${hours}` : ""}. Not measured for this business.`,
          },
        }),
      });
    }
  }
  return actions;
}

const isText = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

/**
 * Stored how-to-apply actions, read back from JSON. Any entry that no longer
 * has the shape (and the evidence fields) of an action is dropped, so a
 * hand-edited or older row can never show an action without its evidence.
 */
export function parseHowToApply(json: string): HowToApplyAction[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const actions: HowToApplyAction[] = [];
  for (const a of parsed as Record<string, unknown>[]) {
    if (!a || typeof a !== "object") continue;
    if (a.kind === "apply-online" && isText(a.url) && httpUrl(a.url)) actions.push({ kind: "apply-online", url: a.url });
    else if (a.kind === "contact" && (a.channel === "email" || a.channel === "phone") && isText(a.value) && isText(a.publishedOn) && httpUrl(a.publishedOn)) {
      actions.push({ kind: "contact", channel: a.channel, value: a.value, ...(isText(a.role) && { role: a.role }), publishedOn: a.publishedOn });
    } else if (a.kind === "walk-in" && isText(a.address) && isText(a.mapUrl) && isText(a.askFor) && isText(a.why)) {
      const o = a.offPeak as Record<string, unknown> | undefined;
      const offPeak = o && isText(o.window) && isText(o.basis) && o.estimate === true ? { window: o.window, estimate: true as const, basis: o.basis } : undefined;
      actions.push({ kind: "walk-in", address: a.address, mapUrl: a.mapUrl, askFor: a.askFor, why: a.why, ...(offPeak && { offPeak }) });
    }
  }
  return actions;
}
