// Cross-channel dedupe (PANT-1864). The same role turns up on several
// boards and channels, and each copy is a different gig key, so "have I
// applied to this already" cannot be answered by key alone.
// companyRoleKey() reduces a company and a role title to a key that
// survives the ways the copies differ (case, punctuation, legal suffixes,
// "remote" trailers); sameCompanyRole() adds the check that what the key
// dropped does not disagree; findDuplicateApplication() looks for an
// earlier application to the same gig, or to the same company and role, in
// the recorded applications, the result log and the apply queue.
//
// The bias is deliberate: when unsure, do NOT merge. A duplicate this key
// misses is still caught by the same-gig checks and by the site itself; a
// false duplicate silently drops a real role. So seniority, team, region
// and technology words are all kept, and the only trailers dropped from a
// title are ones that say purely how or where the work is done, and a
// bracketed ledger note about pay or hands-on share (#807).
import { getDb } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import { listingIdsOf } from "../store/listing-identity.js";
import { foldText, keyTokens } from "../store/text-key.js";
import { jobIdentities } from "./job-url.js";

/**
 * Trailing words that say what kind of legal entity a company is, not
 * which company, mapped to the family of jurisdictions the form belongs
 * to (null for the generic "Co"/"Company"). Only these are dropped from
 * the name. Two names that differ only in the suffix are one company when
 * the suffixes are of one family or one side has none ("Example Inc",
 * "Example LLC", "Example"); "Example GmbH" and "Example Inc" are
 * different legal entities in different countries and are kept apart.
 *
 * Entity forms that are also ordinary words or names in some language
 * (AG, SA, AS, AB, SpA, NV, BV, ...) are deliberately NOT here: "Glen
 * Example Spa" is a spa, and dropping the word would merge it with "Glen
 * Example". They stay in the name, which at worst misses a duplicate.
 */
const LEGAL_SUFFIXES = new Map<string, string | null>([
  ["inc", "us"], ["incorporated", "us"], ["llc", "us"], ["llp", "us"], ["lp", "us"], ["corp", "us"], ["corporation", "us"],
  ["ltd", "uk"], ["limited", "uk"], ["plc", "uk"], ["pty", "uk"],
  ["gmbh", "de"],
  ["co", null], ["company", null],
]);

/** Joining words left dangling once "Co"/"Company" is gone ("Eli Lilly and Company" -> "eli lilly and"). */
const JOINING_WORDS = new Set(["and", "und", "et"]);

/**
 * Bracketed text on a company name that is commentary, not part of which
 * company it is: "(YC S21)", "(formerly Example Labs)", "(NASDAQ: EXMP)".
 * Any other bracketed text is kept as part of the name: "(UK)" and
 * "(Canada)" are different employers.
 */
const COMPANY_NOISE = /^(yc\b|y combinator\b|formerly\b|fka\b|f\.k\.a\b|aka\b|a\.k\.a\b|previously\b|now part of\b|part of\b|acquired\b|nasdaq\b|nyse\b|we are hiring\b|we're hiring\b|hiring\b)/;

/** Where the work is done, in one spelling. */
const PLACE_OF_WORK: Record<string, string> = { remote: "remote", remotely: "remote", wfh: "remote", hybrid: "hybrid", onsite: "onsite" };

/** The kind of engagement. */
const ENGAGEMENT_WORDS = new Set(["contract", "fulltime", "parttime"]);

/** Work-arrangement markers: how the work is done, never which job it is. */
const ARRANGEMENT_WORDS = new Set([...Object.keys(PLACE_OF_WORK), ...ENGAGEMENT_WORDS]);

/** The subset safe to strip from the end of a title with no separator before it ("Staff Engineer Remote"). */
const BARE_ARRANGEMENT_WORDS = new Set(Object.keys(PLACE_OF_WORK));

/**
 * Places. Only ever dropped from the key as the "where" of a remote marker
 * right before them ("Remote, US", "Remote (EMEA)"), and then remembered
 * as a qualifier; on their own they are a territory and stay ("Account
 * Executive - EMEA" is not "Account Executive - APAC").
 */
const REGION_WORDS = new Set([
  "us", "usa", "uk", "eu", "emea", "apac", "latam", "amer", "americas", "canada", "europe", "asia", "worldwide", "global",
  "anywhere", "international",
]);

/** Two spellings of one place. */
const REGION_ALIASES: Record<string, string> = { usa: "us", europe: "eu", amer: "americas", global: "worldwide", anywhere: "worldwide", international: "worldwide" };

/** Filler that may sit inside a marker segment ("remote in the US", "100% remote", "remote-first"). */
const FILLER_WORDS = new Set(["or", "and", "in", "only", "based", "within", "the", "fully", "100", "first", "friendly"]);

/** Letters of the gender-neutrality tags some markets append to a title ("(m/f/d)", "(m/w/x)"). */
const GENDER_TAG_LETTERS = new Set(["m", "f", "d", "w", "x", "h", "n"]);

/** Abbreviations expanded so both spellings give one key. Seniority is normalised, never dropped. */
const ABBREVIATIONS: Record<string, string> = { sr: "senior", snr: "senior", jr: "junior", jnr: "junior" };

/** A token as the word lists know it: dots removed ("u.s" -> "us", "l.l.c" -> "llc"). */
const plain = (token: string): string => token.replace(/\./g, "");

function fold(text: string): string {
  return foldText(text).replace(/&/g, " and ");
}

function words(text: string): string[] {
  return keyTokens(text).map((w) => ABBREVIATIONS[plain(w)] ?? w);
}

interface ParsedCompany {
  /** The name with commentary, a leading "the" and legal suffixes dropped. */
  name: string;
  /** The families of the legal suffixes that were dropped, sorted. */
  families: string[];
}

function parseCompany(company: string): ParsedCompany {
  const text = fold(company).replace(/\(([^)]*)\)|\[([^\]]*)\]|\{([^}]*)\}/g, (_match, a?: string, b?: string, c?: string) => {
    const inner = (a ?? b ?? c ?? "").trim();
    return COMPANY_NOISE.test(inner) ? " " : ` ${inner} `;
  });
  let tokens = words(text);
  if (tokens.length > 1 && tokens[0] === "the") tokens = tokens.slice(1);
  const families = new Set<string>();
  let lastStripped: string | null = null;
  while (tokens.length > 1 && LEGAL_SUFFIXES.has(plain(tokens[tokens.length - 1]!))) {
    lastStripped = plain(tokens[tokens.length - 1]!);
    const family = LEGAL_SUFFIXES.get(lastStripped);
    if (family) families.add(family);
    tokens = tokens.slice(0, -1);
  }
  // "X and Company" -> "X"; never after another suffix ("Vitamin E Inc" keeps its E).
  if ((lastStripped === "co" || lastStripped === "company") && tokens.length > 1 && JOINING_WORDS.has(tokens[tokens.length - 1]!)) {
    tokens = tokens.slice(0, -1);
  }
  return { name: tokens.join(" "), families: [...families].sort() };
}

export function canonicalCompanyKey(name?: string | null): string {
  return parseCompany(name ?? "").name;
}

const isArrangement = (segment: string[]): boolean =>
  segment.some((w) => ARRANGEMENT_WORDS.has(plain(w))) &&
  segment.every((w) => ARRANGEMENT_WORDS.has(plain(w)) || REGION_WORDS.has(plain(w)) || FILLER_WORDS.has(plain(w)));

const isRegionOnly = (segment: string[]): boolean =>
  segment.some((w) => REGION_WORDS.has(plain(w))) && segment.every((w) => REGION_WORDS.has(plain(w)) || FILLER_WORDS.has(plain(w)));

const isGenderTag = (segment: string[]): boolean => segment.length >= 2 && segment.every((w) => GENDER_TAG_LETTERS.has(w));

// Ledger notes (#807). An applications ledger, or an agent recording an
// application, writes its own notes about the job into a bracket after the
// title: "Head of Engineering (remote; pay unknown)", "(Seattle or US
// remote, 80% hands-on, pay unknown)". Such a bracket says nothing about
// which job it is, so it is dropped from the title like a work-arrangement
// trailer. It is recognised only when every part of it is a note, and at
// least one part is a pay or hands-on note (the mark of a ledger note):
// "(Backend, pay unknown)", "(Remote Sensing)" and "(Compensation)" are kept.

/** Words a pay note is made of, besides amounts ("pay unknown", "rate $150/hr", "$180k-$220k", "comp TBD"). */
const PAY_WORDS = new Set([
  "pay", "rate", "rates", "comp", "compensation", "salary", "budget", "unknown", "unclear", "unlisted", "unstated", "undisclosed", "tbd", "doe",
  "negotiable", "usd", "eur", "gbp", "cad", "aud", "hr", "hour", "hourly", "yr", "year", "annual", "annually", "mo", "month", "monthly", "day",
  "daily", "week", "weekly", "per", "to", "up", "k", "base", "ote", "not", "listed", "posted", "n", "a",
]);

/** The words that say a part is about pay rather than merely made of words a pay note could contain. */
const PAY_ANCHORS = new Set(["pay", "rate", "rates", "comp", "compensation", "salary", "budget"]);

/** The words that say how much, or that nobody knows ("pay unknown", "comp TBD", "rate not listed"). */
const PAY_QUALIFIERS = new Set(["unknown", "unclear", "unlisted", "unstated", "undisclosed", "tbd", "doe", "negotiable"]);

/** Words a hands-on share note is made of, besides the percentage ("80% hands-on", "50% coding"). */
const HANDS_ON_WORDS = new Set(["hands", "on", "handson", "coding", "code", "ic", "individual", "contributor", "technical", "tech", "building", "travel"]);

const isAmount = (token: string): boolean => /^\d[\d.]*k?$/.test(token);

/**
 * "pay unknown", "rate $150/hr", "$180k-$220k", "€90k". A pay word alone
 * is not a note but a team or desk ("Analyst (Compensation)", "Trader
 * (Rates)"): it needs an amount or a qualifier with it.
 */
function isPayNote(part: string): boolean {
  const tokens = keyTokens(part).map(plain);
  if (tokens.length === 0 || !tokens.every((w) => PAY_WORDS.has(w) || isAmount(w))) return false;
  if (/[$€£]/.test(part) && tokens.some(isAmount)) return true;
  const has = (w: string) => tokens.includes(w);
  const qualified = tokens.some((w) => isAmount(w) || PAY_QUALIFIERS.has(w)) ||
    (has("not") && (has("listed") || has("posted"))) || (has("n") && has("a"));
  return tokens.some((w) => PAY_ANCHORS.has(w)) && qualified;
}

/** "80% hands-on", "50% coding". */
function isHandsOnNote(part: string): boolean {
  const tokens = keyTokens(part).map(plain);
  return /\d\s*%/.test(part) && tokens.some((w) => !isAmount(w)) && tokens.every((w) => HANDS_ON_WORDS.has(w) || isAmount(w));
}

/**
 * Where the work is, as a ledger note writes it ("remote", "Seattle or US
 * remote", "remote in Austin"): a remote, hybrid or on-site marker as the
 * last word after a short place, or as the first word followed by a region
 * or a joining word ("in", "or", "based", ...). A marker word inside a team
 * name is not a place: "Remote Sensing" and "Hybrid Cloud" are kept. Only
 * ever dropped inside a bracket that also has a pay or hands-on note; a
 * contract or full-time part is caught as an arrangement, not here.
 */
function isWhereNote(part: string): boolean {
  const tokens = words(normalizeArrangement(part)).map(plain);
  if (tokens.length === 0 || tokens.length > 6) return false;
  if (BARE_ARRANGEMENT_WORDS.has(tokens[tokens.length - 1]!)) return true;
  const next = tokens[1];
  return BARE_ARRANGEMENT_WORDS.has(tokens[0]!) && next !== undefined && (REGION_WORDS.has(next) || FILLER_WORDS.has(next));
}

/** The parts of a bracket: split on semicolons, commas, pipes, spaced dashes and spaced slashes. */
const noteParts = (inner: string): string[] =>
  inner.split(/\s*[;,|]\s*|\s+-\s+|\s*[–—]\s*|\s+\/\s+/).map((p) => p.trim()).filter((p) => keyTokens(p).length > 0);

/** Whether the text inside one bracket is a ledger note (see above). */
function isLedgerNote(inner: string): boolean {
  const parts = noteParts(foldText(inner));
  if (!parts.some((p) => isPayNote(p) || isHandsOnNote(p))) return false;
  return parts.every((p) => isPayNote(p) || isHandsOnNote(p) || isWhereNote(p) || isArrangement(words(normalizeArrangement(p))) || isRegionOnly(words(normalizeArrangement(p))));
}

const BRACKETS = /\(([^()]*)\)|\[([^\]]*)\]|\{([^}]*)\}/g;

/**
 * A title with its ledger notes taken out (#807): "Head of Engineering
 * (remote; pay unknown)" is `{ title: "Head of Engineering", note:
 * "remote; pay unknown" }`. Any other bracket stays in the title ("Staff
 * Engineer (Backend)"); `note` is null when there was none.
 */
export function splitLedgerNote(title: string): { title: string; note: string | null } {
  const notes: string[] = [];
  const bare = title.replace(BRACKETS, (match, a?: string, b?: string, c?: string) => {
    const inner = (a ?? b ?? c ?? "").trim();
    if (!isLedgerNote(inner)) return match;
    notes.push(inner);
    return " ";
  }).replace(/\s+/g, " ").replace(/\s+([,;:.])/g, "$1").replace(/[\s,;:–—|-]+$/, "").trim();
  return notes.length > 0 && bare ? { title: bare, note: notes.join("; ") } : { title, note: null };
}

/** The spellings of a work arrangement in one form ("Full Time" -> "fulltime", "United States" -> "us"). */
function normalizeArrangement(text: string): string {
  return text
    .replace(/\bfull[\s-]?time\b/g, "fulltime")
    .replace(/\bpart[\s-]?time\b/g, "parttime")
    .replace(/\bon[\s-]?site\b/g, "onsite")
    .replace(/\bwork(?:ing)? from home\b/g, "wfh")
    .replace(/\bunited states(?: of america)?\b/g, "us")
    .replace(/\bunited kingdom\b/g, "uk");
}

interface ParsedRole {
  /** The title with its work-arrangement trailer dropped. */
  title: string;
  /** What the dropped trailer said, each sorted: where the work is done, the kind of engagement, the place. */
  placeOfWork: string[];
  engagement: string[];
  regions: string[];
}

function parseRole(role: string): ParsedRole {
  // A ledger note in a bracket is dropped first; what it said about the
  // arrangement is remembered below like any dropped marker.
  const notes: string[][] = [];
  const text = normalizeArrangement(fold(role).replace(BRACKETS, (match, a?: string, b?: string, c?: string) => {
    const inner = a ?? b ?? c ?? "";
    if (!isLedgerNote(inner)) return match;
    notes.push(...noteParts(inner).filter((p) => !isPayNote(p) && !isHandsOnNote(p)).map((p) => words(normalizeArrangement(p))));
    return " ";
  }));
  // Segments: brackets and the separators titles put before a trailer (a
  // spaced hyphen, an en/em dash, a pipe, a comma, a semicolon, " @ ", a
  // spaced slash). Bracketed text is a segment like any other: it is only
  // dropped if it is a marker, so "(Backend)" and "(Frontend)" stay
  // different roles.
  const segments = text
    .split(/[()[\]{}]|\s+-\s+|\s*[–—|;]\s*|\s*,\s*|\s+@\s+|\s+\/\s+/)
    .map(words)
    .filter((segment) => segment.length > 0);

  let placeOfWork = new Set<string>();
  let engagement = new Set<string>();
  let regions = new Set<string>();
  const remember = (dropped: string[]) => {
    for (const w of dropped.map(plain)) {
      if (PLACE_OF_WORK[w]) placeOfWork.add(PLACE_OF_WORK[w]);
      else if (ENGAGEMENT_WORDS.has(w)) engagement.add(w);
      else if (REGION_WORDS.has(w)) regions.add(REGION_ALIASES[w] ?? w);
    }
  };

  for (const note of notes) remember(note);

  const kept: string[][] = [];
  let previousWasArrangement = false;
  for (const segment of segments) {
    const arrangement = isArrangement(segment);
    // A place is dropped only as the "where" of the remote marker right before it.
    const place: boolean = !arrangement && previousWasArrangement && isRegionOnly(segment);
    const dropped: boolean = arrangement || place || isGenderTag(segment);
    if (arrangement || place) remember(segment);
    if (!dropped) kept.push(segment);
    previousWasArrangement = arrangement || (previousWasArrangement && dropped);
  }
  if (kept.length === 0) {
    // The whole title is a marker ("Remote"): keep it as the title instead.
    placeOfWork = new Set();
    engagement = new Set();
    regions = new Set();
  }
  let tokens = (kept.length > 0 ? kept : segments).flat();

  // "Staff Engineer Remote", "Staff Engineer Remote US": a marker with no
  // separator, plus the place after it. A place alone ("VP Sales EMEA") stays.
  let runStart = tokens.length;
  while (runStart > 1) {
    const word = plain(tokens[runStart - 1]!);
    if (!BARE_ARRANGEMENT_WORDS.has(word) && !REGION_WORDS.has(word)) break;
    runStart -= 1;
  }
  // Cut at the first marker in that trailing run; a place before it is a territory and stays ("VP Sales EMEA Remote").
  const marker = tokens.findIndex((w, i) => i >= runStart && BARE_ARRANGEMENT_WORDS.has(plain(w)));
  if (marker > 0) {
    remember(tokens.slice(marker));
    tokens = tokens.slice(0, marker);
  }
  return { title: tokens.join(" "), placeOfWork: [...placeOfWork].sort(), engagement: [...engagement].sort(), regions: [...regions].sort() };
}

/**
 * The coarse key two postings of the same role at the same company share,
 * or null when either part is missing (never dedupe on a role alone).
 *
 * Equal keys are necessary for a duplicate, NOT sufficient: the key drops
 * the role's work-arrangement trailer and the company's legal suffix, and
 * two postings can share it while those disagree ("Account Executive
 * (Remote - EMEA)" and "(Remote - APAC)"; "Example GmbH" and "Example
 * Inc"). Use sameCompanyRole() to decide; use the key to group or index.
 *
 * Both parts: lower case, Latin accents folded, punctuation and spacing
 * collapsed, words in any script kept with their combining marks, symbols
 * inside a word kept ("C++" and "C#" differ).
 *
 * Company: a leading "the", bracketed commentary ("(YC S21)", "(formerly
 * ...)") and the common trailing legal suffixes (Inc, LLC, Corp, Ltd, PLC,
 * GmbH, Co) are dropped. Other bracketed text is part of the name ("(UK)"
 * and "(Canada)" are two employers), and so is any other trailing word.
 *
 * Role: only a trailer that is purely a work-arrangement marker is dropped
 * (remote, hybrid, on-site, contract, full-time, part-time, a gender tag
 * like "(m/f/d)"), together with a place that directly follows a remote
 * marker ("Remote, US"), and a bracketed ledger note ("(remote; pay
 * unknown)", see splitLedgerNote()). Everything else is kept: seniority ("Senior" vs
 * "Staff"), team ("(Backend)" vs "(Frontend)"), territory ("- EMEA" vs
 * "- APAC"), and any other trailer ("- Platform").
 */
export function companyRoleKey(company: string | null | undefined, role: string | null | undefined): string | null {
  const c = canonicalCompanyKey(company);
  const r = parseRole(role ?? "").title;
  return c && r ? `${c}|${r}` : null;
}

/** Two lists of qualifiers disagree only when both sides state one and they differ. */
const agree = (a: string[], b: string[]): boolean => a.length === 0 || b.length === 0 || a.join(" ") === b.join(" ");

export interface CompanyRole {
  company: string | null | undefined;
  role: string | null | undefined;
}

/**
 * Whether two postings are the same role at the same company. False when
 * either lacks a company or a role.
 *
 * They must share companyRoleKey(), and what the key dropped must not
 * disagree. A qualifier only one side states is no disagreement ("Staff
 * Engineer (Remote, US)" is "Staff Engineer", and is "Staff Engineer -
 * Remote"); one both sides state differently is:
 *
 * - where the work is done: "(Onsite)" vs "(Remote)";
 * - the kind of engagement: "(Contract)" vs "(Full-time)", "Part-Time" vs "Full Time";
 * - the place after a remote or hybrid marker: "(Remote - EMEA)" vs
 *   "(Remote - APAC)", "Hybrid, UK" vs "Hybrid, US";
 * - the family of the company's legal suffix: "Example GmbH" vs "Example
 *   Inc" (Inc, LLC and Corp are one family; Ltd and PLC another).
 *
 * The relation is deliberately not transitive ("X" matches both "X
 * (Remote, EMEA)" and "X (Remote, APAC)", which do not match each other),
 * which is why it is a comparison and not a key.
 */
export function sameCompanyRole(a: CompanyRole, b: CompanyRole): boolean {
  const companyA = parseCompany(a.company ?? "");
  const companyB = parseCompany(b.company ?? "");
  if (!companyA.name || companyA.name !== companyB.name || !agree(companyA.families, companyB.families)) return false;
  const roleA = parseRole(a.role ?? "");
  const roleB = parseRole(b.role ?? "");
  if (!roleA.title || roleA.title !== roleB.title) return false;
  return agree(roleA.placeOfWork, roleB.placeOfWork) && agree(roleA.engagement, roleB.engagement) && agree(roleA.regions, roleB.regions);
}

/** How far back a finished application to the same company and role (under another gig key) still counts as a duplicate. */
export const DEFAULT_DUPLICATE_WINDOW_DAYS = 180;

/** The earlier application a duplicate check found, so the person can be told what it was. */
export interface DuplicateApplication {
  gigKey: string;
  /** The channel of a recorded application, or the platform of an attempt or queue item. */
  channel: string;
  title: string;
  company: string | null;
  /** When it was submitted; null for one still in flight. */
  submittedAt: string | null;
  /**
   * True when the match is not a known submission: a queue item another
   * lane is running, one that is filled and waiting to be sent, or one
   * flagged `needsCheck` (a lane died on it and may have sent it).
   * Record the attempt as `duplicate` with `duplicateOf: queueId`, and the
   * queue parks this item until that one is settled.
   */
  inFlight: boolean;
  /** The matching apply-queue item, when the match came from the queue. */
  queueId: number | null;
}

export interface FindDuplicateInput {
  gigKey: string;
  company: string | null | undefined;
  role: string;
  /**
   * The caller's own apply-queue item. Only this row is left out of the
   * check; every other row counts, including the same gig queued on
   * another platform. Omitted: a running row for `gigKey` is taken to be
   * the caller's.
   */
  queueId?: number;
  /**
   * URLs of this job (the listing, the page the apply flow landed on). A
   * recorded application whose gig URL, ATS URL or board URL names the
   * same job (see job-url.ts) counts however old it is, like one for this
   * very gig key (#367).
   */
  urls?: readonly (string | null | undefined)[];
}

export interface FindDuplicateOptions extends DbOption {
  /** The moment the check is made at; the window below counts back from it. Default: now. */
  now?: string;
  /**
   * How many days back a FINISHED application to the same company and role
   * under another gig key still counts. Default 180: a company that posts
   * the role again half a year later is a new opening. An application to
   * this very gig key counts however old it is, and so does anything still
   * in flight.
   */
  windowDays?: number;
}

interface QueueMatchRow {
  id: number;
  gig_key: string;
  platform: string;
  company: string | null;
  role: string;
  state: string;
  last_status: string | null;
  claim_seq: number | null;
  updated_at: string;
}

/**
 * Looks for an earlier application to this gig, or to the same company
 * and role under another gig key. Checked in this order:
 *
 * 1. Recorded applications (`applications` joined to `gigs`) on ANY
 *    channel: sent by gigradar, recorded by hand, or imported. One for
 *    this very gig key always counts; one for another gig counts when
 *    sameCompanyRole() says so and it was submitted within the window
 *    (`windowDays`, default 180). One whose gig, ATS or board URL names
 *    the same job as any of `urls` counts at any age (#367), and so does
 *    one that shares a board job id or an employer ATS posting with this
 *    gig's own URL or apply URL (store/listing-identity.ts listingIdsOf(),
 *    PANT-1963). The earliest is returned.
 * 2. The result log: an attempt on this gig key, on any platform, that
 *    ended `submitted`.
 * 3. Apply-queue items other than the caller's own row (`queueId`), for
 *    this gig key or a matching company and role: finished as `submitted`
 *    (within the window, for another gig key); then in flight, meaning
 *    `running` under another lane, `filled` and waiting to be sent, or
 *    flagged `needsCheck` in any state (a lane died on it and nobody has
 *    verified whether it was sent). Of two lanes that started the same
 *    role at once only the one that claimed later sees the other. An item
 *    that is itself parked as `duplicate-pending` is never the match: the
 *    item it waits on stands in for it, so two copies cannot park each
 *    other.
 *
 * Matching by company and role needs a company; the same-gig checks do
 * not. Returns null when nothing matches.
 */
export function findDuplicateApplication(input: FindDuplicateInput, opts: FindDuplicateOptions = {}): DuplicateApplication | null {
  const db = opts.db ?? getDb();
  const windowDays = opts.windowDays ?? DEFAULT_DUPLICATE_WINDOW_DAYS;
  const nowMs = opts.now === undefined ? Date.now() : Date.parse(opts.now);
  const cutoff = Number.isFinite(windowDays) ? new Date(nowMs - windowDays * 86_400_000).toISOString() : "";
  /** `finishedAt`: when the application was sent; null for one still in flight, which no window applies to. */
  const sameRole = (gigKey: string, company: string | null, role: string, finishedAt: string | null) =>
    gigKey === input.gigKey || ((finishedAt === null || finishedAt > cutoff) && sameCompanyRole(input, { company, role }));
  const wanted = jobIdentities(...(input.urls ?? []));
  const sameJob = (...urls: (string | null)[]) => wanted.size > 0 && [...jobIdentities(...urls)].some((id) => wanted.has(id));
  // The same listing under another gig key (PANT-1963): a shared board job
  // id or employer ATS posting, from the gig's own URL or its apply URL.
  const ownGig = db.prepare("SELECT url, apply_url FROM gigs WHERE key = ?").get(input.gigKey) as { url: string; apply_url: string | null } | undefined;
  const ownListingIds = ownGig ? listingIdsOf(ownGig.url, ownGig.apply_url) : [];
  const sameListing = (url: string, applyUrl: string | null) =>
    ownListingIds.length > 0 && listingIdsOf(url, applyUrl).some((id) => ownListingIds.includes(id));

  const applications = db
    .prepare(
      `SELECT applications.gig_key, applications.channel, applications.submitted_at, applications.ats_url, applications.board_url,
              gigs.title, gigs.company, gigs.url, gigs.apply_url
       FROM applications JOIN gigs ON gigs.key = applications.gig_key
       ORDER BY applications.submitted_at, applications.gig_key`,
    )
    .all() as unknown as {
      gig_key: string; channel: string; submitted_at: string; ats_url: string | null; board_url: string | null;
      title: string; company: string | null; url: string; apply_url: string | null;
    }[];
  for (const row of applications) {
    // A timestamp that cannot be read is treated as recent: the application still counts, and one bad row never stops the queue.
    const submitted = Number.isNaN(Date.parse(row.submitted_at)) ? new Date(nowMs).toISOString() : new Date(row.submitted_at).toISOString();
    if (sameRole(row.gig_key, row.company, row.title, submitted) || sameJob(row.url, row.ats_url, row.board_url) || sameListing(row.url, row.apply_url)) {
      return {
        gigKey: row.gig_key,
        channel: row.channel,
        title: row.title,
        company: row.company,
        submittedAt: row.submitted_at,
        inFlight: false,
        queueId: null,
      };
    }
  }

  const attempt = db
    .prepare(
      `SELECT platform, finished_at, queue_id FROM apply_attempts
       WHERE gig_key = ? AND status = 'submitted' ORDER BY finished_at, id LIMIT 1`,
    )
    .get(input.gigKey) as { platform: string; finished_at: string | null; queue_id: number | null } | undefined;
  if (attempt) {
    return {
      gigKey: input.gigKey,
      channel: attempt.platform,
      title: input.role,
      company: input.company ?? null,
      submittedAt: attempt.finished_at,
      inFlight: false,
      queueId: attempt.queue_id,
    };
  }

  const rows = db
    .prepare(
      `SELECT id, gig_key, platform, company, role, state, last_status, claim_seq, updated_at FROM apply_queue
       WHERE (state = 'running' OR (state = 'done' AND last_status = 'submitted') OR (state = 'parked' AND last_status = 'filled')
              OR needs_check = 1)
         AND NOT (state = 'parked' AND last_status IS 'duplicate-pending')
       ORDER BY CASE WHEN state = 'done' AND last_status = 'submitted' THEN 0 WHEN state = 'running' THEN 2 ELSE 1 END, updated_at, id`,
    )
    .all() as unknown as QueueMatchRow[];
  // The caller's own row: the one named, or else the running row for its gig.
  const own = rows.find((r) => (input.queueId !== undefined ? r.id === input.queueId : r.gig_key === input.gigKey && r.state === "running"));
  for (const row of rows) {
    if (row.id === own?.id || row.id === input.queueId) continue;
    const submitted = row.state === "done" && row.last_status === "submitted";
    if (!sameRole(row.gig_key, row.company, row.role, submitted ? row.updated_at : null)) continue;
    const running = row.state === "running";
    if (running && own?.state === "running") {
      // Both lanes are on the same role: the earlier claim goes ahead, the later one is the duplicate.
      // claim_seq is strictly increasing across claims, so the order is exact even within one millisecond.
      if ((row.claim_seq ?? 0) > (own.claim_seq ?? 0)) continue;
    }
    return {
      gigKey: row.gig_key,
      channel: row.platform,
      title: row.role,
      company: row.company,
      submittedAt: submitted ? row.updated_at : null,
      inFlight: !submitted,
      queueId: row.id,
    };
  }
  return null;
}

// Looser matching for the advisory "have I applied to this already?" check
// (#475), never for the apply queue. findDuplicateApplication() parks a
// queued application on a match, so it keeps the "when unsure, do NOT
// merge" bias above. checkPriorApplication() only warns before an agent
// sends a form, and there the costly mistake is the opposite one: applying
// twice to a role because a board reworded its title ("Senior Platform
// Engineer" vs "Senior Software Engineer, Platform") or named the employer
// a little differently ("Acme" vs "Acme Technologies Inc").

/** Generic trailing words on a company name, dropped only by the loose comparison ("Acme Technologies" is "Acme"). */
const GENERIC_COMPANY_WORDS = new Set([
  "technologies", "technology", "tech", "labs", "lab", "group", "holdings", "software", "systems", "solutions", "inc", "io", "ai", "hq", "global", "international",
]);

/** Seniority and level words: two titles that state different ones are different roles. */
const SENIORITY_WORDS = new Set([
  "intern", "junior", "associate", "mid", "senior", "staff", "principal", "distinguished", "lead", "head", "director", "manager", "vp", "chief", "i", "ii", "iii", "iv", "1", "2", "3", "4",
]);

/** Spellings folded into one word for the loose title comparison. */
const LOOSE_TITLE_ALIASES: Record<string, string> = {
  eng: "engineer", engr: "engineer", engineering: "engineer", mgr: "manager", dev: "developer", development: "developer",
  ops: "operations", sw: "software", svp: "vp", evp: "vp", mktg: "marketing", "vice-president": "vp",
};

/** Words that do not change which role a title names ("Software Engineer, Platform" is "Platform Engineer"). */
const GENERIC_TITLE_WORDS = new Set(["software", "technical", "tech"]);

/** Words that carry no meaning in a title. */
const TITLE_STOP_WORDS = new Set(["of", "the", "and", "for", "a", "an", "to", "with", "at", "in", "on"]);

function looseCompany(company: string | null | undefined): string {
  let tokens = parseCompany(company ?? "").name.split(" ").filter(Boolean);
  while (tokens.length > 1 && GENERIC_COMPANY_WORDS.has(tokens[tokens.length - 1]!)) tokens = tokens.slice(0, -1);
  // "acme-corp" and "acmecorp" (a URL slug) are "Acme Corp".
  return tokens.join("");
}

function looseTitleWords(title: string): string[] {
  const text = title.replace(/\bvice president\b/g, "vp");
  return [...new Set(text.split(" ").filter(Boolean).map((w) => {
    const word = LOOSE_TITLE_ALIASES[w] ?? w;
    // A plural is the same word ("Solutions Engineer", "Solution Engineer").
    return word.length > 4 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
  }).filter((w) => !TITLE_STOP_WORDS.has(w)))];
}

/**
 * Whether two postings are probably the same role at the same company:
 * looser than sameCompanyRole(), for an advisory check only (#475).
 *
 * Company: equal once legal suffixes, generic trailing words
 * ("Technologies", "Labs", "Group"...) and spaces are dropped ("Acme
 * Technologies Inc", "Acme", "acme-corp" as a URL slug vs "Acme Corp").
 *
 * Role: the work-arrangement qualifiers must agree as in sameCompanyRole();
 * the seniority and level words ("Senior", "Staff", "II", "Manager") must
 * be the same set; and the remaining words, in any order, with common
 * abbreviations and plurals folded and the level and generic words
 * ("Software") left out, overlap by at least 3/4 (Jaccard). So
 * "Senior Software Engineer, Platform" matches "Senior Platform Engineer"
 * and "Platform Engineer (Senior)", while "Product Manager" does not match
 * "Product Marketing Manager" (nor "Senior Product Manager" "Senior Product
 * Marketing Manager"), nor "Senior Engineer" match "Staff Engineer".
 */
export function similarCompanyRole(a: CompanyRole, b: CompanyRole): boolean {
  const companyA = looseCompany(a.company);
  if (!companyA || companyA !== looseCompany(b.company)) return false;
  const roleA = parseRole(a.role ?? "");
  const roleB = parseRole(b.role ?? "");
  if (!roleA.title || !roleB.title) return false;
  if (!agree(roleA.placeOfWork, roleB.placeOfWork) || !agree(roleA.engagement, roleB.engagement) || !agree(roleA.regions, roleB.regions)) return false;
  const wordsA = looseTitleWords(roleA.title);
  const wordsB = looseTitleWords(roleB.title);
  const levelA = wordsA.filter((w) => SENIORITY_WORDS.has(w)).sort().join(" ");
  const levelB = wordsB.filter((w) => SENIORITY_WORDS.has(w)).sort().join(" ");
  if (levelA !== levelB) return false;
  // The level is compared above: only the rest counts in the overlap, so one level word cannot carry a different role.
  const restA = wordsA.filter((w) => !SENIORITY_WORDS.has(w) && !GENERIC_TITLE_WORDS.has(w));
  const restB = new Set(wordsB.filter((w) => !SENIORITY_WORDS.has(w) && !GENERIC_TITLE_WORDS.has(w)));
  const shared = restA.filter((w) => restB.has(w)).length;
  const union = new Set([...restA, ...restB]).size;
  return union > 0 && shared / union >= 0.75;
}
