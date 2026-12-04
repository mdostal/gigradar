import { getDb, withTransaction } from "./db.js";
import { getGig, setStatus, type DbOption } from "./gigs.js";

export interface ApplicationDetails {
  gigKey: string;
  channel: string;
  resumeUsed: string | null;
  answersUsed: Record<string, string> | null;
  confirmation: string | null;
  submittedAt?: string;
}

interface ApplicationRow {
  gig_key: string;
  channel: string;
  resume_used: string | null;
  answers_used: string | null;
  confirmation: string | null;
  submitted_at: string;
  title: string;
  company: string | null;
  url: string;
}

interface ConfirmationEmailRow {
  mailbox: string;
  message_id: string;
  gig_key: string;
  subject: string;
  received_at: string;
}

const APPLICATION_QUERY = `SELECT applications.*, gigs.title, gigs.company, gigs.url
  FROM applications JOIN gigs ON gigs.key = applications.gig_key`;

function toApplication(row: ApplicationRow) {
  return {
    gigKey: row.gig_key,
    channel: row.channel,
    resumeUsed: row.resume_used,
    answersUsed: row.answers_used === null ? null : JSON.parse(row.answers_used) as Record<string, string>,
    confirmation: row.confirmation,
    submittedAt: row.submitted_at,
    title: row.title,
    company: row.company,
    url: row.url,
  };
}

/** Record an observed submission once per gig, retaining its original evidence on retries. */
export function recordApplication(
  details: ApplicationDetails,
  opts: DbOption & { requireDraft?: boolean; allowInFlight?: boolean } = {},
) {
  const db = opts.db ?? getDb();
  const submittedAt = new Date(details.submittedAt ?? Date.now()).toISOString();

  return withTransaction(db, () => {
    const gig = getGig(details.gigKey, { db });
    if (!gig) throw new Error(`No gig with key "${details.gigKey}"`);

    const existing = db.prepare(`${APPLICATION_QUERY} WHERE gig_key = ?`).get(details.gigKey) as
      | ApplicationRow
      | undefined;
    if (existing && (existing.channel !== "unknown" || details.channel === "unknown")) return toApplication(existing);

    const draft = db.prepare("SELECT status, submitted_at FROM application_drafts WHERE gig_key = ?")
      .get(details.gigKey) as { status: string; submitted_at: string | null } | undefined;
    if (opts.requireDraft && !draft) {
      throw new Error(`gigradar store: markDraftSubmitted: no draft with gig_key "${details.gigKey}"`);
    }
    if (draft?.status === "submitting" && !opts.allowInFlight) {
      throw new Error(`Application "${details.gigKey}" has an automated submission in flight`);
    }

    const effectiveDate = existing?.submitted_at ?? draft?.submitted_at ?? submittedAt;
    db.prepare(`INSERT INTO applications (gig_key, channel, resume_used, answers_used, confirmation, submitted_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(gig_key) DO UPDATE SET channel = excluded.channel, resume_used = excluded.resume_used,
        answers_used = excluded.answers_used, confirmation = excluded.confirmation`).run(
        details.gigKey,
        details.channel,
        details.resumeUsed,
        details.answersUsed === null ? null : JSON.stringify(details.answersUsed),
        details.confirmation,
        effectiveDate,
      );
    db.prepare("UPDATE application_drafts SET status = 'submitted', submitted_at = ? WHERE gig_key = ?")
      .run(effectiveDate, details.gigKey);
    if (gig.status === "new" || gig.status === "ignored") setStatus(details.gigKey, "applied", { db });
    return toApplication(db.prepare(`${APPLICATION_QUERY} WHERE gig_key = ?`).get(details.gigKey) as unknown as ApplicationRow);
  });
}

export function hasRecordedApplication(gigKey: string, opts: DbOption = {}): boolean {
  const db = opts.db ?? getDb();
  return Boolean(db.prepare("SELECT 1 FROM applications WHERE gig_key = ?").get(gigKey));
}

/** Count observed submissions across channels in the trailing 24 hours. */
export function countRecentApplications(now: string, opts: DbOption = {}): number {
  const db = opts.db ?? getDb();
  const end = new Date(now);
  const cutoff = new Date(end.getTime() - 86_400_000).toISOString();
  const row = db.prepare(`SELECT COUNT(*) AS total FROM applications
    WHERE submitted_at > ? AND submitted_at <= ?`).get(cutoff, end.toISOString()) as { total: number };
  return row.total;
}

export function listApplications(opts: DbOption = {}) {
  const db = opts.db ?? getDb();
  const rows = db.prepare(`${APPLICATION_QUERY} ORDER BY submitted_at DESC, gig_key`).all() as unknown as ApplicationRow[];
  const emails = db.prepare(`SELECT * FROM application_confirmation_emails
    ORDER BY received_at DESC`).all() as unknown as ConfirmationEmailRow[];
  const emailsByGig = new Map<string, ConfirmationEmailRow[]>();
  for (const email of emails) {
    const existing = emailsByGig.get(email.gig_key);
    if (existing) existing.push(email);
    else emailsByGig.set(email.gig_key, [email]);
  }
  return rows.map((row) => ({
    ...toApplication(row),
    emails: (emailsByGig.get(row.gig_key) ?? []).map((email) => ({
      id: JSON.stringify([email.mailbox, email.message_id]),
      subject: email.subject,
      receivedAt: email.received_at,
    })),
  }));
}

export const CONFIRMATION_LOOKBACK_DAYS = 30;

export function hasRecentApplications(now: number, opts: DbOption = {}): boolean {
  const cutoff = new Date(now - CONFIRMATION_LOOKBACK_DAYS * 86_400_000).toISOString();
  return Boolean((opts.db ?? getDb()).prepare("SELECT 1 FROM applications WHERE submitted_at >= ? LIMIT 1").get(cutoff));
}

function listingIdentity(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    const linkedinJob = /^(?:www\.)?linkedin\.com$/.test(url.hostname)
      ? url.pathname.match(/^\/jobs\/view\/(?:[^/]*-)?(\d+)\/?$/)?.[1]
      : undefined;
    if (linkedinJob) return `linkedin:${linkedinJob}`;
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (key.toLowerCase().startsWith("utm_")) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return url.href;
  } catch {
    return undefined;
  }
}

interface ConfirmationEmail {
  mailbox: string;
  messageId: string;
  subject: string;
  receivedAt: string;
  urls: string[];
}

export function isConfirmationSubject(subject: string): boolean {
  return /^(?:thank(?:s| you) for applying\b|(?:your )?application (?:was |has been |successfully )?(?:submitted|received)\b|you (?:have )?applied(?: successfully)? to\b|(?:we received|we've received) your application\b)/i.test(subject.trim());
}

/** Attach only a confirmation with a unique, previously sent listing match. */
export function matchApplicationConfirmation(email: ConfirmationEmail, opts: DbOption = {}): string | undefined {
  if (!isConfirmationSubject(email.subject)) return undefined;
  const db = opts.db ?? getDb();
  const receivedAt = new Date(email.receivedAt).toISOString();
  const matches = new Set(email.urls.map(listingIdentity).filter(Boolean));
  if (matches.size === 0) return undefined;
  return withTransaction(db, () => {
    const prior = db.prepare("SELECT gig_key FROM application_confirmation_emails WHERE mailbox = ? AND message_id = ?")
      .get(email.mailbox, email.messageId) as { gig_key: string } | undefined;
    if (prior) return prior.gig_key;

    const cutoff = new Date(Date.parse(receivedAt) - CONFIRMATION_LOOKBACK_DAYS * 86_400_000).toISOString();
    const rows = db.prepare(`${APPLICATION_QUERY} WHERE submitted_at BETWEEN ? AND ?`)
      .all(cutoff, receivedAt) as unknown as ApplicationRow[];
    const candidates = rows.filter((row) => matches.has(listingIdentity(row.url)));
    if (candidates.length !== 1) return undefined;
    const gigKey = candidates[0]!.gig_key;
    db.prepare(`INSERT INTO application_confirmation_emails (mailbox, message_id, gig_key, subject, received_at)
      VALUES (?, ?, ?, ?, ?)`).run(email.mailbox, email.messageId, gigKey, email.subject, receivedAt);
    return gigKey;
  });
}

/** Reserve capacity before sending so overlapping scheduler runs cannot use the same slot. */
export function reserveApplicationSubmission(gigKey: string, dailyCap: number, opts: DbOption = {}): boolean {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    const pending = db.prepare("SELECT COUNT(*) AS total FROM application_drafts WHERE status = 'submitting'")
      .get() as { total: number };
    if (countRecentApplications(new Date().toISOString(), { db }) + pending.total >= dailyCap) return false;

    const result = db.prepare(`UPDATE application_drafts SET status = 'submitting'
      WHERE gig_key = ? AND status IN ('draft', 'approved')
        AND EXISTS (SELECT 1 FROM gigs WHERE gigs.key = application_drafts.gig_key AND gigs.status = 'new' AND gigs.unavailable_since IS NULL)
        AND NOT EXISTS (SELECT 1 FROM applications WHERE applications.gig_key = application_drafts.gig_key)`)
      .run(gigKey);
    return Number(result.changes) === 1;
  });
}
