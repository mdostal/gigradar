// Historical application import (#442): applications sent before gigradar
// recorded them, read from the owner's own records and folded into the
// `applications` ledger without duplicates.
//
// - A LinkedIn data export's `Jobs/Job Applications.csv`: one row per Easy
//   Apply, with the resume and the screening answers that were sent.
// - The receipts and rejections in the owner's mailboxes: LinkedIn "your
//   application was sent", ATS confirmations, board and fractional-platform
//   receipts, employer replies relayed by a blast service, and rejections
//   that are the only proof an application went out. Insurance, loan, survey
//   and welcome mail is set aside first.
// - Cohorts: windows of estimated volume that cannot be listed one by one,
//   stored in `application_cohorts` and never as applications.
//
// Every row is matched to what is on record (`findRecordedApplication()`):
// a match only gets its empty fields filled, so a re-run adds nothing. A row
// with no match is recorded only when it has the real job URL and a title;
// otherwise it is reported as unresolved, never invented.
import type { DatabaseSync } from "node:sqlite";
import { sameCompanyRole } from "../apply/dedupe.js";
import { jobIdentities, resolveJobUrl } from "../apply/job-url.js";
import { currentMessageBody, type InboxMessage } from "../inbox/classify.js";
import { classifyMailOutcome, namedRoles, senderDomain } from "../inbox/outcomes.js";
import { upsertApplicationCohort, type ApplicationCohortInput } from "../store/application-cohorts.js";
import {
  HISTORY_MATCH_WINDOW_DAYS,
  UNPARSED_ANSWERS_KEY,
  enrichApplication,
  findRecordedApplication,
  importApplications,
  linkApplicationReceipt,
  restoreApplicationDate,
  type ApplicationEnrichment,
} from "../store/applications.js";
import type { StageSource } from "../store/application-stages.js";
import { getDb, withTransaction } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";

// ---------------------------------------------------------------- CSV ----

/**
 * Rows of an RFC 4180 CSV document: quoted fields may hold commas, quotes
 * (doubled) and line breaks. A leading byte-order mark is dropped and blank
 * lines are skipped.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const input = text.replace(/^﻿/, "");
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quoted) {
      if (ch === '"' && input[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        field += ch;
      }
    } else if (ch === '"' && field === "") {
      quoted = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && input[i + 1] === "\n") i++;
      row.push(field);
      if (row.some((value) => value.trim() !== "")) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((value) => value.trim() !== "")) rows.push(row);
  return rows;
}

// ------------------------------------------------ LinkedIn data export ----

/** One application from a LinkedIn export, ready to match or record. */
export interface HistoryApplication {
  /** Where it was read, for the report: `linkedin-csv row 4`, `mail you@example.com <id>`. */
  ref: string;
  company: string | null;
  title: string | null;
  /** When it was sent (or, with `dateKnown: false`, when it was seen to have been). */
  at: string | null;
  dateKnown: boolean;
  /** The job's URLs as the history gives them; only real ones. */
  urls: string[];
  channel: string;
  resumeUsed: string | null;
  answersUsed: Record<string, string> | null;
  sentFrom: string | null;
  stage?: "rejected";
  /** Where it was learned, for its first history row (`mail` for mail; default `import`). */
  learnedFrom?: StageSource;
  /** What proves it, for its first history row (default its URL). */
  evidence?: string;
  /** The receipt email, filed as the application's evidence. */
  receipt?: { mailbox: string; messageId: string; subject: string; receivedAt: number };
}

export interface LinkedInCsvResult {
  applications: HistoryApplication[];
  /** Rows dropped as the same job as an earlier row of the file. */
  duplicates: { ref: string; sameAs: string }[];
  /** Rows that could not be read (no company or title). */
  skipped: { ref: string; reason: string }[];
}

const LINKEDIN_COLUMNS = {
  date: "application date",
  email: "contact email",
  company: "company name",
  title: "job title",
  url: "job url",
  resume: "resume name",
  answers: "question and answers",
} as const;

/**
 * A LinkedIn export date: `4/12/26, 3:45 PM`, `04/12/2026 15:45` or ISO.
 * The export names no time zone, so it is read as UTC. Undefined when the
 * value is not a date.
 */
export function parseLinkedInDate(value: string): string | undefined {
  const text = value.trim();
  if (!text) return undefined;
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})(?:,?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)?)?$/i.exec(text);
  if (us) {
    const [, month, dayOfMonth, rawYear, rawHour, minute, second, meridiem] = us;
    const year = rawYear!.length === 2 ? 2000 + Number(rawYear) : Number(rawYear);
    let hour = rawHour === undefined ? 0 : Number(rawHour);
    if (meridiem) hour = (hour % 12) + (meridiem.toUpperCase() === "PM" ? 12 : 0);
    const date = new Date(Date.UTC(year, Number(month) - 1, Number(dayOfMonth), hour, Number(minute ?? 0), Number(second ?? 0)));
    if (date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(dayOfMonth) || hour > 23) return undefined;
    return date.toISOString();
  }
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}

/**
 * The export's "Question And Answers" cell as question to answer. Pairs are
 * split by `|` or line breaks and read as `question:answer` (or
 * `question? answer`); a piece that is not a pair is kept whole under
 * UNPARSED_ANSWERS_KEY, so nothing that was sent is lost. Null when empty.
 */
export function parseLinkedInAnswers(value: string): Record<string, string> | null {
  const pieces = value.split(/\s*\|\s*|\r?\n/).map((piece) => piece.trim()).filter(Boolean);
  if (pieces.length === 0) return null;
  const answers: Record<string, string> = {};
  const unparsed: string[] = [];
  for (const piece of pieces) {
    const pair = /^(.+?\?)\s*:?\s*(.*)$/.exec(piece) ?? /^([^:]+?)\s*:\s*(.*)$/.exec(piece);
    if (pair && pair[1]!.trim()) answers[pair[1]!.trim()] = pair[2]!.trim();
    else unparsed.push(piece);
  }
  if (unparsed.length > 0) answers[UNPARSED_ANSWERS_KEY] = unparsed.join(" | ");
  return answers;
}

/** Within `windowDays` of each other; false when either date is unknown. */
function near(a: string | null, b: string | null, windowDays: number): boolean {
  if (!a || !b) return false;
  return Math.abs(Date.parse(a) - Date.parse(b)) <= windowDays * 86_400_000;
}

/** True when the two rows name the same job: a shared job identity, or the same employer and title sent within the window. */
function sameJob(a: HistoryApplication, b: HistoryApplication, windowDays: number): boolean {
  const ids = jobIdentities(...a.urls);
  if ([...jobIdentities(...b.urls)].some((id) => ids.has(id))) return true;
  return near(a.at, b.at, windowDays) && sameCompanyRole({ company: a.company, role: a.title }, { company: b.company, role: b.title });
}

/**
 * Reads a LinkedIn export's `Jobs/Job Applications.csv` (#442). Columns are
 * found by header name, in any order. A row that repeats a job already read
 * from the file (the same LinkedIn job id, or the same employer and title
 * within 45 days) is folded into the first one, which takes any resume or
 * answers it lacked.
 */
export function parseLinkedInApplicationsCsv(text: string, opts: { windowDays?: number } = {}): LinkedInCsvResult {
  const windowDays = opts.windowDays ?? HISTORY_MATCH_WINDOW_DAYS;
  const [header, ...rows] = parseCsv(text);
  if (!header) return { applications: [], duplicates: [], skipped: [] };
  const columns = header.map((name) => name.trim().toLowerCase());
  const index = (name: string) => columns.indexOf(name);
  if (index(LINKEDIN_COLUMNS.company) < 0 || index(LINKEDIN_COLUMNS.title) < 0) {
    throw new Error(`Not a LinkedIn "Job Applications.csv": it needs the "Company Name" and "Job Title" columns`);
  }
  const cell = (row: string[], name: string) => {
    const at = index(name);
    return at < 0 ? "" : (row[at] ?? "").trim();
  };

  const result: LinkedInCsvResult = { applications: [], duplicates: [], skipped: [] };
  rows.forEach((row, i) => {
    const ref = `linkedin-csv row ${i + 2}`;
    const company = cell(row, LINKEDIN_COLUMNS.company);
    const title = cell(row, LINKEDIN_COLUMNS.title);
    if (!company || !title) {
      result.skipped.push({ ref, reason: "no company or job title" });
      return;
    }
    const at = parseLinkedInDate(cell(row, LINKEDIN_COLUMNS.date)) ?? null;
    const url = cell(row, LINKEDIN_COLUMNS.url);
    const application: HistoryApplication = {
      ref,
      company,
      title,
      at,
      dateKnown: at !== null,
      urls: url && resolveJobUrl(url) ? [url] : [],
      channel: "linkedin",
      resumeUsed: cell(row, LINKEDIN_COLUMNS.resume) || null,
      answersUsed: parseLinkedInAnswers(cell(row, LINKEDIN_COLUMNS.answers)),
      sentFrom: cell(row, LINKEDIN_COLUMNS.email) || null,
    };
    const first = result.applications.find((earlier) => sameJob(earlier, application, windowDays));
    if (first) {
      first.resumeUsed ??= application.resumeUsed;
      first.answersUsed ??= application.answersUsed;
      first.sentFrom ??= application.sentFrom;
      if (first.urls.length === 0) first.urls = application.urls;
      result.duplicates.push({ ref, sameAs: first.ref });
      return;
    }
    result.applications.push(application);
  });
  return result;
}

// ---------------------------------------------------------------- mail ----

/**
 * A sender a receipt can come from. A domain with a dot matches the
 * sender's domain and every domain under it (`greenhouse.io` matches
 * `us.greenhouse.io`); an entry without a dot matches any domain that has
 * it as a label (`applyblast` matches `mail.applyblast.com`). A `relay` sends on the employer's replies to
 * applications it made, so any reply that names a company proves one.
 */
export interface MailPlatform {
  platform: string;
  domains: string[];
  relay?: boolean;
}

/** The senders read out of the box; the owner adds more with `platforms`. */
export const DEFAULT_MAIL_PLATFORMS: readonly MailPlatform[] = [
  { platform: "linkedin", domains: ["linkedin.com"] },
  { platform: "greenhouse", domains: ["greenhouse.io", "greenhouse-mail.io"] },
  { platform: "ashby", domains: ["ashbyhq.com"] },
  { platform: "lever", domains: ["lever.co"] },
  { platform: "workable", domains: ["workable.com", "workablemail.com"] },
  { platform: "workday", domains: ["myworkday.com", "workday.com"] },
  { platform: "rippling", domains: ["rippling.com"] },
  { platform: "smartrecruiters", domains: ["smartrecruiters.com"] },
  { platform: "wellfound", domains: ["wellfound.com", "angel.co"] },
  { platform: "gofractional", domains: ["gofractional.com"] },
  { platform: "fractionaljobs", domains: ["fractionaljobs.io"] },
  { platform: "a.team", domains: ["a.team"] },
  { platform: "catalant", domains: ["catalant.com"] },
  { platform: "braintrust", domains: ["braintrust.com", "usebraintrust.com"] },
  { platform: "applyblast", domains: ["applyblast"], relay: true },
];

function platformFor(domain: string | undefined, platforms: readonly MailPlatform[]): MailPlatform | undefined {
  if (!domain) return undefined;
  const labels = domain.split(".");
  return platforms.find((p) => p.domains.some((d) => {
    const entry = d.trim().toLowerCase();
    if (!entry) return false;
    return entry.includes(".") ? domain === entry || domain.endsWith(`.${entry}`) : labels.includes(entry);
  }));
}

/**
 * Mail that is never an application, checked on the sender and subject
 * before anything else: insurers (a health plan's "we received your
 * application" is not a job), lenders, surveys and account welcome or
 * verification mail. The owner adds patterns with `noise`.
 */
export const DEFAULT_NOISE_PATTERNS: readonly RegExp[] = [
  /\b(?:insurance|insurer|blue ?cross|blue ?shield|bcbs\w*|explanation of benefits|health ?plan|medicare|medicaid|policy ?holder|premium (?:due|notice)|claims?\b(?: number| status)?)/i,
  /\b(?:loans?|lender|lending|mortgage|refinanc\w*|pre-?approved|pre-?qualified|credit (?:card|line|limit|score|union))\b/i,
  /\b(?:survey|questionnaire|how did we do|rate your|tell us (?:about|how)|share your feedback|feedback (?:request|on your experience)|candidate experience)\b/i,
  /^\s*welcome\b|\bwelcome (?:to|aboard)\b|\bverify your (?:email|account|identity)\b|\bconfirm your (?:email|account)\b|\bactivate your account\b|\bget started with\b|\bcomplete your (?:profile|account|registration)\b|\bonboarding\b|\b(?:password|sign[- ]?in) (?:reset|code)\b/i,
];

export type HistoryMailKind = "receipt" | "rejection" | "reply" | "noise" | "other";

export interface HistoryMailClassification {
  kind: HistoryMailKind;
  /** The board, ATS or relay it came through; `email` for an employer writing directly. */
  platform: string | null;
  company: string | null;
  title: string | null;
  /** Job URLs in the message (ATS jobs and LinkedIn job views only). */
  urls: string[];
  /** Why it was set aside, for noise. */
  reason?: string;
}

export interface HistoryMailOptions {
  platforms?: readonly MailPlatform[];
  noise?: readonly RegExp[];
}

const RECEIPT_SUBJECT = /\byour application (?:was|has been) (?:sent|submitted|received)\b|\bapplication (?:sent|submitted|received)\b|\b(?:thank you|thanks) for (?:applying|your application|your interest)\b|\bwe(?:'ve| have)? received your application\b/i;
const LINKEDIN_SENT = /\byour application was sent to\s+(.+?)\s*[.!]?\s*$/i;
const APPLIED_TO = /\b(?:application|applying) (?:to|at|with)\s+(.+?)\s*[.!]?\s*$|\byour application:\s*(.+?)\s*[.!]?\s*$/i;
const ROLE_AT = /^(.{2,100}?)\s+(?:at|@)\s+(.{2,80}?)\s*[.!]?$/i;

/** A `Title at Company` line of the message, for the company when one is known. */
function roleLine(body: string, company: string | null): { title: string; company: string } | undefined {
  for (const line of body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    const match = ROLE_AT.exec(line);
    if (!match || /\b(?:your application|thank|unfortunately|we|you)\b/i.test(match[1]!)) continue;
    if (!company || match[2]!.toLowerCase() === company.toLowerCase()) return { title: match[1]!, company: match[2]! };
  }
  return undefined;
}

/** The title LinkedIn's receipt shows above a `Company · Location` line. */
function linkedInTitle(body: string, company: string): string | null {
  const lines = body.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const lower = company.toLowerCase();
  const at = lines.findIndex((line) => line.toLowerCase().startsWith(lower) && /^[^·•|]+\s*[·•|]/.test(line));
  const title = at > 0 ? lines[at - 1] : undefined;
  return title && title.length <= 120 && !/\byour application\b/i.test(title) ? title : null;
}

/**
 * The job URLs in a message: ATS jobs and LinkedIn job views. LinkedIn's
 * mail links `/comm/jobs/view/<id>` with tracking; that is kept as the plain
 * `/jobs/view/<id>/` it redirects to.
 */
function jobUrlsIn(text: string): string[] {
  const urls = new Set<string>();
  for (const [raw] of text.matchAll(/https?:\/\/[^\s<>"')\]]+/g)) {
    const linkedIn = /^https?:\/\/(?:www\.)?linkedin\.com\/(?:comm\/)?jobs\/view\/(?:[^/?#]*-)?(\d+)/i.exec(raw);
    const url = linkedIn ? `https://www.linkedin.com/jobs/view/${linkedIn[1]}/` : raw.replace(/[.,;]+$/, "");
    const resolved = resolveJobUrl(url);
    if (resolved && (resolved.ats || resolved.identities.some((id) => id.startsWith("linkedin:")))) urls.add(url);
  }
  return [...urls];
}

/**
 * What one message proves about the owner's applications (#442):
 * - `receipt`: an application was sent (a LinkedIn "sent" notice, an ATS or
 *   board confirmation);
 * - `rejection`: an employer turned one down, so it was sent by then;
 * - `reply`: an employer answered one (an interview, an assessment, an
 *   offer, or anything a relay forwarded that names the company);
 * - `noise`: insurance, loans, surveys, welcome mail; set aside first;
 * - `other`: anything else.
 */
export function classifyHistoryMail(message: InboxMessage, opts: HistoryMailOptions = {}): HistoryMailClassification {
  const domain = senderDomain(message.sender);
  const platform = platformFor(domain, opts.platforms ?? DEFAULT_MAIL_PLATFORMS);
  const base = { platform: platform?.platform ?? null, company: null, title: null, urls: [] as string[] };
  if (message.sent) return { ...base, kind: "other" };
  const header = `${message.sender}\n${message.subject}`;
  const noise = (opts.noise ?? DEFAULT_NOISE_PATTERNS).find((pattern) => pattern.test(header));
  if (noise) return { ...base, kind: "noise", reason: `matches ${String(noise).slice(0, 60)}` };

  const subject = message.subject.trim().replace(/^(?:(?:re|fw|fwd):\s*)+/i, "");
  const body = currentMessageBody(message);
  const urls = jobUrlsIn(message.body);
  const named = namedRoles(message)[0];
  let company = named?.company?.trim() || null;
  let title = named?.role?.trim() || null;

  const linkedInSent = platform?.platform === "linkedin" ? LINKEDIN_SENT.exec(subject) : null;
  if (linkedInSent) {
    company = linkedInSent[1]!.trim();
    title = linkedInTitle(message.body, company) ?? title;
    return { kind: "receipt", platform: "linkedin", company, title, urls };
  }
  if (!company) {
    const applied = APPLIED_TO.exec(subject);
    company = (applied?.[1] ?? applied?.[2])?.trim() || null;
  }
  if (!title) {
    const line = roleLine(body, company);
    if (line) ({ title, company } = line);
  }

  const outcome = classifyMailOutcome(message);
  const found = { platform: platform?.platform ?? "email", company, title, urls };
  if (outcome === "rejection" || outcome === "closed") return { ...found, kind: "rejection" };
  if (outcome === "interview" || outcome === "assessment" || outcome === "offer") return { ...found, kind: "reply" };
  if (outcome === "confirmation" || RECEIPT_SUBJECT.test(subject)) {
    // A platform's "thanks for your interest" newsletter is not a receipt: it must name the job or the employer.
    return company || urls.length > 0 ? { ...found, kind: "receipt" } : { ...base, kind: "other" };
  }
  if (platform?.relay && company && /\b(?:application|applied|candidacy|role|position)\b/i.test(`${subject}\n${body}`)) {
    return { ...found, kind: "reply" };
  }
  return { ...base, kind: "other" };
}

/** A mailbox's messages, as read for an import. */
export interface HistoryMailbox {
  /** The mailbox address; recorded as where the application was sent from. */
  mailbox: string;
  messages: readonly InboxMessage[];
}

/** The history one message adds, or undefined when it adds none. */
function mailApplication(mailbox: string, message: InboxMessage, mail: HistoryMailClassification): HistoryApplication | undefined {
  if (mail.kind !== "receipt" && mail.kind !== "rejection" && mail.kind !== "reply") return undefined;
  const subject = message.subject.trim().slice(0, 200);
  return {
    ref: `mail ${mailbox} ${message.id}`,
    company: mail.company,
    title: mail.title,
    at: new Date(message.receivedAt).toISOString(),
    // A receipt is dated when the application went out; a reply only shows it had by then.
    dateKnown: mail.kind === "receipt",
    urls: mail.urls,
    channel: mail.platform ?? "email",
    resumeUsed: null,
    answersUsed: null,
    sentFrom: mailbox,
    stage: mail.kind === "rejection" ? "rejected" : undefined,
    learnedFrom: "mail",
    evidence: `mail:${mailbox}:${message.id} ${subject}`.trim(),
    receipt: mail.kind === "receipt" ? { mailbox, messageId: message.id, subject, receivedAt: message.receivedAt } : undefined,
  };
}

// --------------------------------------------------------------- import ----

export type HistoryImportResult = "added" | "enriched" | "deduped" | "noise" | "unresolved";

export interface HistoryImportDetail {
  ref: string;
  result: HistoryImportResult;
  gigKey?: string;
  /**
   * For `enriched`: what was filled. `submittedAt` is the sent date a
   * receipt restored to an application whose date was unknown; `receipt`
   * is the receipt filed as its evidence.
   */
  fields?: (keyof ApplicationEnrichment | "submittedAt" | "receipt")[];
  /** For `added`: the channel and the month it was sent (`YYYY-MM`, `undated` when unknown). */
  channel?: string;
  month?: string;
  /** For `deduped`: what it repeats; for `noise` and `unresolved`: why. */
  reason?: string;
}

export interface HistoryImportReport {
  dryRun: boolean;
  /** Applications recorded for the first time. */
  added: number;
  /** Applications on record that had empty fields filled. */
  enriched: number;
  /** Of those, applications whose unknown date a receipt restored. */
  dated: number;
  /** `added` by the month it was sent (`YYYY-MM`, or `undated`) and channel: the count to check before a write. */
  addedByMonth: Record<string, Record<string, number>>;
  /** Rows that repeat an application on record (or another row) and add nothing. */
  deduped: number;
  /** Mail set aside as insurance, loans, surveys or welcome mail. */
  skippedNoise: number;
  /** Rows that prove an application but have no job URL or title to record it under. */
  unresolved: number;
  /** Messages read that are none of the above. */
  ignoredMail: number;
  /** Proof of applications per relay platform (replies it forwarded). */
  relayed: Record<string, number>;
  cohortsUpserted: number;
  details: HistoryImportDetail[];
}

export interface HistoryImportInput extends HistoryMailOptions {
  /** The text of a LinkedIn export's `Jobs/Job Applications.csv`. */
  linkedinCsv?: string;
  mail?: readonly HistoryMailbox[];
  cohorts?: readonly ApplicationCohortInput[];
  /** Report what would change and change nothing. */
  dryRun?: boolean;
  windowDays?: number;
  /**
   * Mail records a new application only from a receipt. A rejection or a
   * reply about an application not on record is reported as unresolved
   * ("no receipt"); it still fills the fields of one that is.
   */
  receiptsOnly?: boolean;
}

const DRY_RUN = "history_import";

/** Runs `fn` so that a throw undoes only its own writes. */
function savepoint<T>(db: DatabaseSync, name: string, fn: () => T): T {
  db.exec(`SAVEPOINT ${name}`);
  try {
    const result = fn();
    db.exec(`RELEASE ${name}`);
    return result;
  } catch (e) {
    db.exec(`ROLLBACK TO ${name}`);
    db.exec(`RELEASE ${name}`);
    throw e;
  }
}

function applyHistory(db: DatabaseSync, row: HistoryApplication, windowDays: number, receiptsOnly: boolean): HistoryImportDetail {
  const match = findRecordedApplication({ urls: row.urls, company: row.company, title: row.title, at: row.at }, { db, windowDays });
  if (match) {
    const fields: NonNullable<HistoryImportDetail["fields"]> = enrichApplication(match.gigKey, {
      resumeUsed: row.resumeUsed,
      answersUsed: row.answersUsed,
      sentFrom: row.sentFrom,
      ...splitUrls(row.urls),
    }, { db });
    // A receipt dates an application whose date is a stamp (when it was seen, or a back-computed
    // "8mo ago"), but not one sent more than the match window after it: that is another application.
    if (row.dateKnown && row.at && Date.parse(row.at) <= Date.parse(match.submittedAt) + windowDays * 86_400_000 &&
      restoreApplicationDate(match.gigKey, row.at, { db })) fields.push("submittedAt");
    if (row.receipt && linkApplicationReceipt({ gigKey: match.gigKey, ...row.receipt }, { db })) fields.push("receipt");
    return fields.length > 0
      ? { ref: row.ref, result: "enriched", gigKey: match.gigKey, fields }
      : { ref: row.ref, result: "deduped", gigKey: match.gigKey, reason: `already on record (matched by ${match.by})` };
  }
  if (receiptsOnly && row.learnedFrom === "mail" && !row.receipt) {
    return { ref: row.ref, result: "unresolved", reason: "no receipt: only a receipt records a new application" };
  }
  const url = row.urls[0];
  if (!url || !row.title) {
    return { ref: row.ref, result: "unresolved", reason: !url ? "no job URL to record it under" : "no job title" };
  }
  try {
    const [imported] = savepoint(db, "history_row", () => importApplications([{
      url,
      title: row.title!,
      company: row.company ?? undefined,
      channel: row.channel,
      submittedAt: row.at ?? undefined,
      dateKnown: row.dateKnown,
      resumeUsed: row.resumeUsed,
      answersUsed: row.answersUsed,
      sentFrom: row.sentFrom,
      stage: row.stage,
      stageAt: row.at ?? undefined,
      learnedFrom: row.learnedFrom,
      evidence: row.evidence,
    }], { db }));
    if (row.receipt) linkApplicationReceipt({ gigKey: imported!.gigKey, ...row.receipt }, { db });
    const month = row.at && row.dateKnown ? row.at.slice(0, 7) : "undated";
    return imported!.recorded
      ? { ref: row.ref, result: "added", gigKey: imported!.gigKey, channel: row.channel, month }
      : { ref: row.ref, result: "deduped", gigKey: imported!.gigKey, reason: "already on record (matched by gig)" };
  } catch (e) {
    return { ref: row.ref, result: "unresolved", reason: e instanceof Error ? e.message : String(e) };
  }
}

function splitUrls(urls: readonly string[]): { atsUrl: string | null; boardUrl: string | null } {
  let atsUrl: string | null = null;
  let boardUrl: string | null = null;
  for (const url of urls) {
    const resolved = resolveJobUrl(url);
    if (!resolved) continue;
    atsUrl ??= resolved.ats?.url ?? null;
    boardUrl ??= resolved.boardUrl;
  }
  return { atsUrl, boardUrl };
}

/**
 * Imports the owner's application history (#442): the LinkedIn export, then
 * the mail oldest first, then the cohorts. Each row is added, enriches the
 * application on record, or is counted as a duplicate; a re-run of the same
 * history adds and changes nothing. With `dryRun` everything runs and is
 * reported, then rolled back. Cohorts go only to `application_cohorts`.
 */
export function importApplicationHistory(input: HistoryImportInput, opts: DbOption = {}): HistoryImportReport {
  const db = opts.db ?? getDb();
  const windowDays = input.windowDays ?? HISTORY_MATCH_WINDOW_DAYS;
  const report: HistoryImportReport = {
    dryRun: input.dryRun === true, added: 0, enriched: 0, dated: 0, addedByMonth: {}, deduped: 0, skippedNoise: 0, unresolved: 0,
    ignoredMail: 0, relayed: {}, cohortsUpserted: 0, details: [],
  };
  const note = (detail: HistoryImportDetail) => {
    report.details.push(detail);
    if (detail.result === "noise") report.skippedNoise++;
    else report[detail.result]++;
    if (detail.fields?.includes("submittedAt")) report.dated++;
    if (detail.result === "added") {
      const month = (report.addedByMonth[detail.month ?? "undated"] ??= {});
      month[detail.channel ?? "unknown"] = (month[detail.channel ?? "unknown"] ?? 0) + 1;
    }
  };
  const receiptsOnly = input.receiptsOnly === true;
  const relays = new Set((input.platforms ?? DEFAULT_MAIL_PLATFORMS).filter((p) => p.relay).map((p) => p.platform));

  const run = () => {
    if (input.linkedinCsv !== undefined) {
      const csv = parseLinkedInApplicationsCsv(input.linkedinCsv, { windowDays });
      for (const row of csv.applications) note(applyHistory(db, row, windowDays, receiptsOnly));
      for (const dup of csv.duplicates) note({ ref: dup.ref, result: "deduped", reason: `same job as ${dup.sameAs}` });
      for (const bad of csv.skipped) note({ ref: bad.ref, result: "unresolved", reason: bad.reason });
    }
    const messages = (input.mail ?? []).flatMap(({ mailbox, messages: list }) => list.map((message) => ({ mailbox: mailbox.trim().toLowerCase(), message })))
      .sort((a, b) => a.message.receivedAt - b.message.receivedAt);
    for (const { mailbox, message } of messages) {
      const mail = classifyHistoryMail(message, input);
      if (mail.kind === "noise") {
        note({ ref: `mail ${mailbox} ${message.id}`, result: "noise", reason: mail.reason });
        continue;
      }
      const row = mailApplication(mailbox, message, mail);
      if (!row) {
        report.ignoredMail++;
        continue;
      }
      if (mail.platform && relays.has(mail.platform)) report.relayed[mail.platform] = (report.relayed[mail.platform] ?? 0) + 1;
      note(applyHistory(db, row, windowDays, receiptsOnly));
    }
    for (const cohort of input.cohorts ?? []) {
      if (upsertApplicationCohort(cohort, { db }).changed) report.cohortsUpserted++;
    }
  };

  withTransaction(db, () => {
    db.exec(`SAVEPOINT ${DRY_RUN}`);
    try {
      run();
    } finally {
      if (report.dryRun) db.exec(`ROLLBACK TO ${DRY_RUN}`);
      db.exec(`RELEASE ${DRY_RUN}`);
    }
  });
  return report;
}
