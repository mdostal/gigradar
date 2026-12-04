// Cross-channel dedupe (PANT-1864). The same role turns up on several
// boards and channels, and each copy is a different gig key, so "have I
// applied to this already" cannot be answered by key alone.
// companyRoleKey() reduces a company and a role title to a key that
// survives the ways the copies differ (case, punctuation, legal suffixes,
// "remote" trailers); findDuplicateApplication() looks for an earlier
// application to the same gig, or to the same key, in the recorded
// applications, the result log and the apply queue.
//
// The bias is deliberate: when unsure, do NOT merge. A duplicate this key
// misses is still caught by the same-gig checks and by the site itself; a
// false duplicate silently drops a real role. So seniority, team, region
// and technology words are all kept, and the only trailers dropped from a
// title are ones that say purely how or where the work is done.
import { foldText, getDb, keyTokens, type DbOption } from "../store/index.js";

/** Trailing words that say what kind of legal entity a company is, not which company. */
const LEGAL_SUFFIXES = new Set([
  "inc", "incorporated", "llc", "llp", "lp", "ltd", "limited", "gmbh", "corp", "corporation", "co", "company", "plc",
  "ag", "sa", "sas", "sarl", "srl", "spa", "bv", "nv", "pty", "pte", "oy", "ab", "as", "aps", "kk", "ug",
]);

/** Joining words left dangling once a suffix is gone ("Eli Lilly and Company" -> "eli lilly and"). */
const JOINING_WORDS = new Set(["and", "und", "et", "y", "e"]);

/** Work-arrangement markers: how the work is done, never which job it is. */
const ARRANGEMENT_WORDS = new Set(["remote", "remotely", "hybrid", "onsite", "wfh", "contract", "fulltime", "parttime"]);

/** The subset safe to strip from the end of a title with no separator before it ("Staff Engineer Remote"). */
const BARE_ARRANGEMENT_WORDS = new Set(["remote", "remotely", "hybrid", "onsite", "wfh"]);

/**
 * Places. Only ever dropped as the "where" of a remote marker right before
 * them ("Remote, US", "Remote (EMEA)"); on their own they are a territory
 * and stay ("Account Executive - EMEA" is not "Account Executive - APAC").
 */
const REGION_WORDS = new Set([
  "us", "usa", "uk", "eu", "emea", "apac", "latam", "amer", "americas", "canada", "europe", "asia", "worldwide", "global",
  "anywhere", "international",
]);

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

function normalizeCompany(company: string): string {
  // Bracketed text on a company is a qualifier ("(YC S21)", "(UK)"), not a different company.
  let tokens = words(fold(company).replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/g, " "));
  if (tokens.length > 1 && tokens[0] === "the") tokens = tokens.slice(1);
  let stripped = false;
  while (tokens.length > 1 && LEGAL_SUFFIXES.has(plain(tokens[tokens.length - 1]!))) {
    tokens = tokens.slice(0, -1);
    stripped = true;
  }
  if (stripped && tokens.length > 1 && JOINING_WORDS.has(tokens[tokens.length - 1]!)) tokens = tokens.slice(0, -1);
  return tokens.join(" ");
}

const isArrangement = (segment: string[]): boolean =>
  segment.some((w) => ARRANGEMENT_WORDS.has(plain(w))) &&
  segment.every((w) => ARRANGEMENT_WORDS.has(plain(w)) || REGION_WORDS.has(plain(w)) || FILLER_WORDS.has(plain(w)));

const isRegionOnly = (segment: string[]): boolean =>
  segment.some((w) => REGION_WORDS.has(plain(w))) && segment.every((w) => REGION_WORDS.has(plain(w)) || FILLER_WORDS.has(plain(w)));

const isGenderTag = (segment: string[]): boolean => segment.length >= 2 && segment.every((w) => GENDER_TAG_LETTERS.has(w));

function normalizeRole(role: string): string {
  const text = fold(role)
    .replace(/\bfull[\s-]?time\b/g, "fulltime")
    .replace(/\bpart[\s-]?time\b/g, "parttime")
    .replace(/\bon[\s-]?site\b/g, "onsite")
    .replace(/\bwork(?:ing)? from home\b/g, "wfh")
    .replace(/\bunited states(?: of america)?\b/g, "us")
    .replace(/\bunited kingdom\b/g, "uk");
  // Segments: brackets and the separators titles put before a trailer (a
  // spaced hyphen, an en/em dash, a pipe, a comma, " @ ", a spaced slash).
  // Bracketed text is a segment like any other: it is only dropped if it
  // is a marker, so "(Backend)" and "(Frontend)" stay different roles.
  const segments = text
    .split(/[()[\]{}]|\s+-\s+|\s*[–—|]\s*|\s*,\s*|\s+@\s+|\s+\/\s+/)
    .map(words)
    .filter((segment) => segment.length > 0);

  const kept: string[][] = [];
  let previousWasArrangement = false;
  for (const segment of segments) {
    const arrangement = isArrangement(segment);
    // A place is dropped only as the "where" of the remote marker right before it.
    const dropped: boolean = arrangement || isGenderTag(segment) || (previousWasArrangement && isRegionOnly(segment));
    if (!dropped) kept.push(segment);
    previousWasArrangement = arrangement || (previousWasArrangement && dropped);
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
  if (marker > 0) tokens = tokens.slice(0, marker);
  return tokens.join(" ");
}

/**
 * The key two postings of the same role at the same company share, or
 * null when either part is missing (never dedupe on a role alone).
 *
 * Both parts: lower case, Latin accents folded, punctuation and spacing
 * collapsed, words in any script kept, symbols inside a word kept ("C++"
 * and "C#" differ).
 *
 * Company: bracketed qualifiers, a leading "the" and trailing legal
 * suffixes (Inc, LLC, Ltd, GmbH, Corp, Co, PLC, ...) dropped.
 *
 * Role: only a trailer that is purely a work-arrangement marker is dropped
 * (remote, hybrid, on-site, contract, full-time, part-time, a gender tag
 * like "(m/f/d)"), together with a place that directly follows a remote
 * marker ("Remote, US"). "Staff Engineer (Remote, US)" and "Staff
 * Engineer - Remote" are one role. Everything else is kept: seniority
 * ("Senior" vs "Staff"), team ("(Backend)" vs "(Frontend)"), territory
 * ("- EMEA" vs "- APAC"), and any other trailer ("- Platform").
 */
export function companyRoleKey(company: string | null | undefined, role: string | null | undefined): string | null {
  const c = normalizeCompany(company ?? "");
  const r = normalizeRole(role ?? "");
  return c && r ? `${c}|${r}` : null;
}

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
   * True when the match is not a finished submission yet: a queue item
   * another lane is running, or one that is filled and waiting to be sent.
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
}

interface QueueMatchRow {
  id: number;
  gig_key: string;
  platform: string;
  company: string | null;
  role: string;
  state: string;
  claimed_at: string | null;
  updated_at: string;
}

/**
 * Looks for an earlier application to this gig, or to the same company
 * and role under another gig key. Checked in this order:
 *
 * 1. Recorded applications (`applications` joined to `gigs`) on ANY
 *    channel: sent by gigradar, recorded by hand, or imported. One for
 *    this very gig key always counts; one for another gig counts when its
 *    companyRoleKey() matches. The earliest is returned.
 * 2. The result log: an attempt on this gig key, on any platform, that
 *    ended `submitted`.
 * 3. Apply-queue items other than the caller's own row (`queueId`), for
 *    this gig key or a matching company and role: finished as `submitted`;
 *    then in flight, meaning `running` under another lane, or `filled` and
 *    waiting to be sent. Of two lanes that started the same role at once
 *    only the one that claimed later sees the other.
 *
 * Matching by company and role needs a company; the same-gig checks do
 * not. Returns null when nothing matches.
 */
export function findDuplicateApplication(input: FindDuplicateInput, opts: DbOption = {}): DuplicateApplication | null {
  const key = companyRoleKey(input.company, input.role);
  const db = opts.db ?? getDb();
  const sameRole = (gigKey: string, company: string | null, role: string) =>
    gigKey === input.gigKey || (key !== null && companyRoleKey(company, role) === key);

  const applications = db
    .prepare(
      `SELECT applications.gig_key, applications.channel, applications.submitted_at, gigs.title, gigs.company
       FROM applications JOIN gigs ON gigs.key = applications.gig_key
       ORDER BY applications.submitted_at, applications.gig_key`,
    )
    .all() as unknown as { gig_key: string; channel: string; submitted_at: string; title: string; company: string | null }[];
  for (const row of applications) {
    if (sameRole(row.gig_key, row.company, row.title)) {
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
      `SELECT id, gig_key, platform, company, role, state, claimed_at, updated_at FROM apply_queue
       WHERE state = 'running' OR (state = 'done' AND last_status = 'submitted') OR (state = 'parked' AND last_status = 'filled')
       ORDER BY CASE state WHEN 'done' THEN 0 WHEN 'parked' THEN 1 ELSE 2 END, updated_at, id`,
    )
    .all() as unknown as QueueMatchRow[];
  // The caller's own row: the one named, or else the running row for its gig.
  const own = rows.find((r) => (input.queueId !== undefined ? r.id === input.queueId : r.gig_key === input.gigKey && r.state === "running"));
  for (const row of rows) {
    if (row.id === own?.id || row.id === input.queueId) continue;
    if (!sameRole(row.gig_key, row.company, row.role)) continue;
    const running = row.state === "running";
    if (running && own?.state === "running") {
      // Both lanes are on the same role: the earlier claim goes ahead, the later one is the duplicate.
      const theirs = row.claimed_at ?? row.updated_at;
      const mine = own.claimed_at ?? own.updated_at;
      if (theirs > mine || (theirs === mine && row.id > own.id)) continue;
    }
    const submitted = row.state === "done";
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
