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
  const emailsByGig = Map.groupBy(emails, (email) => email.gig_key);
  return rows.map((row) => ({
    ...toApplication(row),
    emails: (emailsByGig.get(row.gig_key) ?? []).map((email) => ({
      id: JSON.stringify([email.mailbox, email.message_id]),
      subject: email.subject,
      receivedAt: email.received_at,
    })),
  }));
}
