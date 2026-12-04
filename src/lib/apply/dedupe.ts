// Cross-channel dedupe (PANT-1864). The same role turns up on several
// boards and channels, and each copy is a different gig key, so "have I
// applied to this already" cannot be answered by key. companyRoleKey()
// reduces a company and a role title to a key that survives the ways the
// copies differ (case, punctuation, legal suffixes, location trailers);
// findDuplicateApplication() looks that key up in the recorded
// applications and in the apply queue.
//
// Deliberately conservative on the role: seniority words and any trailer
// that is not plainly a location are kept, so two different jobs at one
// company are never merged. Without a company there is no key at all: a
// role title alone never identifies a duplicate.
import { getDb, type DbOption } from "../store/index.js";

/** Trailing words that say what kind of legal entity a company is, not which company. */
const LEGAL_SUFFIXES = new Set([
  "inc", "incorporated", "llc", "llp", "lp", "ltd", "limited", "gmbh", "corp", "corporation", "co", "company", "plc",
  "ag", "sa", "sas", "sarl", "srl", "spa", "bv", "nv", "pty", "pte", "oy", "ab", "as", "aps", "kk", "ug",
]);

/** Words a title segment may consist of and still be only "where", not "what". */
const LOCATION_WORDS = new Set([
  "remote", "remotely", "hybrid", "onsite", "on", "site", "in", "office", "wfh", "us", "usa", "uk", "eu", "emea", "apac",
  "latam", "americas", "america", "north", "south", "canada", "europe", "united", "states", "kingdom", "worldwide",
  "global", "globally", "anywhere", "only", "based", "or", "and", "the", "fully", "first", "friendly", "within",
  "timezone", "timezones", "est", "pst", "cst", "mst", "et", "pt", "ct", "utc", "gmt", "100",
]);

/** The subset safe to strip from the end of a title with no separator before it ("Staff Engineer Remote"). */
const BARE_TRAILING_LOCATION_WORDS = new Set([
  "remote", "remotely", "hybrid", "onsite", "wfh", "us", "usa", "uk", "eu", "emea", "apac", "latam", "worldwide", "anywhere",
]);

/** Abbreviations expanded so both spellings give one key. Seniority is normalised, never dropped. */
const ABBREVIATIONS: Record<string, string> = { sr: "senior", snr: "senior", jr: "junior", jnr: "junior" };

/** Lower case, accents removed, "&" spelled out, dotted abbreviations joined ("L.L.C." -> "llc"), bracketed text dropped. */
function fold(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\b(?:[a-z]\.){2,}/g, (m) => m.replace(/\./g, ""))
    .replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/g, " ")
    .replace(/[([{][^)\]}]*$/, " ");
}

function words(text: string): string[] {
  return text
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((w) => ABBREVIATIONS[w] ?? w);
}

function normalizeCompany(company: string): string {
  let tokens = words(fold(company));
  if (tokens.length > 1 && tokens[0] === "the") tokens = tokens.slice(1);
  while (tokens.length > 1 && LEGAL_SUFFIXES.has(tokens[tokens.length - 1]!)) tokens = tokens.slice(0, -1);
  return tokens.join(" ");
}

function normalizeRole(role: string): string {
  // Segments are split on the separators job titles put before a trailer:
  // a spaced hyphen, an en/em dash, a pipe, a comma, " @ ", a spaced slash.
  const segments = fold(role)
    .split(/\s+-\s+|\s*[–—|]\s*|\s*,\s*|\s+@\s+|\s+\/\s+/)
    .map(words)
    .filter((segment) => segment.length > 0);
  const kept = segments.filter((segment) => !segment.every((w) => LOCATION_WORDS.has(w)));
  let tokens = (kept.length > 0 ? kept : segments).flat();
  while (tokens.length > 1 && BARE_TRAILING_LOCATION_WORDS.has(tokens[tokens.length - 1]!)) tokens = tokens.slice(0, -1);
  return tokens.join(" ");
}

/**
 * The key two postings of the same role at the same company share, or
 * null when either part is missing (never dedupe on a role alone).
 *
 * Company: lower case, punctuation and spacing collapsed, bracketed text,
 * a leading "the" and trailing legal suffixes (Inc, LLC, Ltd, GmbH, Corp,
 * Co, PLC, ...) dropped. Role: the same, plus bracketed trailers and
 * location or remote suffixes dropped ("Staff Engineer (Remote, US)" and
 * "Staff Engineer - Remote" are one role). Seniority words are kept
 * ("Senior Engineer" and "Staff Engineer" are two roles), and so is any
 * trailer that is not plainly a location ("Staff Engineer - Platform").
 */
export function companyRoleKey(company: string | null | undefined, role: string | null | undefined): string | null {
  const c = normalizeCompany(company ?? "");
  const r = normalizeRole(role ?? "");
  return c && r ? `${c}|${r}` : null;
}

/** The earlier application a duplicate check found, so the person can be told what it was. */
export interface DuplicateApplication {
  gigKey: string;
  /** The channel of a recorded application, or the platform of a queue item. */
  channel: string;
  title: string;
  company: string | null;
  /** When it was submitted; null for one another lane is applying to right now. */
  submittedAt: string | null;
  /** True when the match is a queue item still running, not a finished submission. */
  inFlight: boolean;
}

/**
 * Looks for an earlier application to the same company and role under a
 * different gig key. With a queue ID, also checks the same gig and excludes
 * only the current queue row. Checked, in this order:
 *
 * 1. Recorded applications (`applications` joined to `gigs` for the title
 *    and company) on ANY channel: sent by gigradar, recorded by hand, or
 *    imported. The earliest one is returned.
 * 2. Apply-queue items that finished as `submitted`.
 * 3. Apply-queue items another lane is `running` right now. When the
 *    caller checks immediately after an atomic claim and passes its queue
 *    ID, every other running row is already in flight. For callers that
 *    check outside the claim transaction, compare claim order instead.
 *
 * Returns null when there is none, or when the company is unknown.
 */
export function findDuplicateApplication(
  input: { gigKey: string; company: string | null | undefined; role: string; queueId?: number },
  opts: DbOption = {},
): DuplicateApplication | null {
  const key = companyRoleKey(input.company, input.role);
  if (!key && input.queueId === undefined) return null;
  const db = opts.db ?? getDb();

  const applications = db
    .prepare(
      `SELECT applications.gig_key, applications.channel, applications.submitted_at, gigs.title, gigs.company
       FROM applications JOIN gigs ON gigs.key = applications.gig_key
       WHERE (applications.gig_key = ? AND ? IS NOT NULL)
          OR (applications.gig_key != ? AND gigs.company IS NOT NULL)
       ORDER BY applications.submitted_at, applications.gig_key`,
    )
    .all(input.gigKey, input.queueId ?? null, input.gigKey) as unknown as { gig_key: string; channel: string; submitted_at: string; title: string; company: string | null }[];
  for (const row of applications) {
    if (row.gig_key === input.gigKey || (key && companyRoleKey(row.company, row.title) === key)) {
      return { gigKey: row.gig_key, channel: row.channel, title: row.title, company: row.company, submittedAt: row.submitted_at, inFlight: false };
    }
  }

  // The caller's own claim, if its gig is running: (updated_at, id) of a running row is when it was claimed.
  const own = input.queueId === undefined ? db
    .prepare("SELECT updated_at, id FROM apply_queue WHERE gig_key = ? AND state = 'running' ORDER BY updated_at, id LIMIT 1")
    .get(input.gigKey) as { updated_at: string; id: number } | undefined : undefined;
  const queued = db
    .prepare(
      `SELECT id, gig_key, platform, company, role, state, updated_at FROM apply_queue
       WHERE (id != ? OR ? IS NULL)
         AND ((gig_key = ? AND ? IS NOT NULL) OR (gig_key != ? AND company IS NOT NULL))
         AND (state = 'running' OR (state = 'done' AND last_status = 'submitted'))
       ORDER BY CASE state WHEN 'done' THEN 0 ELSE 1 END, updated_at, id`,
    )
    .all(input.queueId ?? null, input.queueId ?? null, input.gigKey, input.queueId ?? null, input.gigKey) as unknown as { id: number; gig_key: string; platform: string; company: string | null; role: string; state: string; updated_at: string }[];
  for (const row of queued) {
    if (row.gig_key !== input.gigKey && (!key || companyRoleKey(row.company, row.role) !== key)) continue;
    const running = row.state === "running";
    if (running && own && (row.updated_at > own.updated_at || (row.updated_at === own.updated_at && row.id > own.id))) continue;
    return {
      gigKey: row.gig_key,
      channel: row.platform,
      title: row.role,
      company: row.company,
      submittedAt: running ? null : row.updated_at,
      inFlight: running,
    };
  }
  return null;
}
