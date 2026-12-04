import { classifyMailOutcome, matchMailOutcome, senderDomain, type MailOutcome } from "../inbox/outcomes.js";
import { recordApplication } from "./applications.js";
import { classifyInboxMessage, currentMessageText, type InboxMessage } from "../inbox/classify.js";
import { getDb, withTransaction } from "./db.js";
import { listGigs, setOutcome, setStatus, type DbOption } from "./gigs.js";

type Gig = ReturnType<typeof listGigs>[number];

function normalized(value: string): string {
  return ` ${value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
}

function matchGig(message: InboxMessage, gigs: Gig[]): Gig | undefined {
  const text = normalized(currentMessageText(message));
  const matches = gigs.filter((gig) => {
    const company = gig.company ? normalized(gig.company) : undefined;
    return company && company.trim().length >= 3 && text.includes(company) &&
      text.includes(normalized(gig.title));
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export function linkedInboxMessageIds(mailbox: string, opts: DbOption = {}): Set<string> {
  const db = opts.db ?? getDb();
  const rows = db.prepare(`
    SELECT message_id FROM inbox_followups
    WHERE mailbox = ? AND mail_outcome IS NOT NULL
      AND (gig_key IS NOT NULL OR (mail_outcome = 'other' AND kind = 'pitch-or-scam'))
  `).all(mailbox) as { message_id: string }[];
  return new Set(rows.map((row) => row.message_id));
}

export function recordInboxMessages(mailbox: string, messages: InboxMessage[], opts: DbOption = {}): void {
  if (messages.length === 0) return;
  const db = opts.db ?? getDb();
  withTransaction(db, () => {
    const gigs = listGigs({}, { db });
    const gigsByKey = new Map(gigs.map((gig) => [gig.key, gig]));
    const threadGigs = db.prepare(`
      SELECT DISTINCT gig_key FROM inbox_followups
      WHERE mailbox = ? AND thread_id = ? AND gig_key IS NOT NULL
    `);
    const save = db.prepare(`
      INSERT INTO inbox_followups
        (mailbox, message_id, thread_id, subject, received_at, kind, action, gig_key, mail_outcome, sender_domain)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(mailbox, message_id) DO UPDATE SET
        gig_key = excluded.gig_key, subject = excluded.subject, kind = excluded.kind,
        action = excluded.action, mail_outcome = excluded.mail_outcome, sender_domain = excluded.sender_domain
      WHERE inbox_followups.mail_outcome IS NULL
        OR (inbox_followups.gig_key IS NULL AND excluded.gig_key IS NOT NULL)
    `);
    const newerDecision = db.prepare(`
      SELECT 1 FROM inbox_followups
      WHERE gig_key = ? AND mail_outcome IN ('rejection', 'interview')
        AND (received_at, mail_outcome = 'rejection', message_id, mailbox) > (?, ?, ?, ?)
      LIMIT 1
    `);
    const application = db.prepare("SELECT 1 FROM applications WHERE gig_key = ?");
    const gigStatus = db.prepare("SELECT status, outcome_reason FROM gigs WHERE key = ?");

    for (const message of [...messages].sort((a, b) => a.receivedAt - b.receivedAt)) {
      const classification = classifyInboxMessage(message);
      const outcome = classifyMailOutcome(message);
      const domain = senderDomain(message.sender);
      let gig: Gig | undefined;
      if (outcome !== "other") {
        gig = matchMailOutcome(message, gigs);
      } else if (classification.kind === "waiting-on-me") {
        gig = matchGig(message, gigs);
        const thread = threadGigs.all(mailbox, message.threadId) as { gig_key: string }[];
        const [priorMatch] = thread;
        if (!gig && priorMatch && thread.length === 1) gig = gigsByKey.get(priorMatch.gig_key);
      }
      const needsSubject = classification.kind === "waiting-on-me" || (outcome !== "other" && !gig);
      const saved = save.run(mailbox, message.id, message.threadId,
        needsSubject ? message.subject.slice(0, 250) : null,
        message.receivedAt, classification.kind, classification.action, gig?.key ?? null, outcome,
        outcome === "other" ? null : domain ?? null);
      if (!gig || outcome === "other" || !saved.changes) continue;

      const current = gigStatus.get(gig.key);
      if (outcome === "confirmation" && !application.get(gig.key)) {
        recordApplication({
          gigKey: gig.key, channel: "mail", resumeUsed: null, answersUsed: null, confirmation: null,
          submittedAt: new Date(message.receivedAt).toISOString(),
        }, { db, allowInFlight: true, preserveGigStatus: true });
      }
      if (current?.status === "ignored" || current?.outcome_reason === "withdrawn") continue;

      if (outcome === "confirmation") {
        if (current?.status === "new" || current?.outcome_reason === "expired_unapplied") {
          setStatus(gig.key, "applied", { db });
          setOutcome(gig.key, null, null, { db });
        }
      } else if (!newerDecision.get(gig.key, message.receivedAt, Number(outcome === "rejection"), message.id, mailbox)) {
        setStatus(gig.key, outcome === "rejection" ? "archived" : "interview", { db });
        setOutcome(gig.key, outcome === "rejection" ? "rejected" : null,
          outcome === "rejection" ? "Decline received in Gmail" : null, { db });
      }
    }
  });
}

export function listInboxFollowups(gigs: Gig[], includeUnlinked = true, opts: DbOption = {}) {
  const db = opts.db ?? getDb();
  const byKey = new Map(gigs.map((gig) => [gig.key, gig]));
  const rows = db.prepare(`
    SELECT f.mailbox, f.message_id, f.thread_id, f.subject, f.received_at, f.action, f.gig_key
    FROM inbox_followups f
    WHERE f.kind = 'waiting-on-me' AND NOT EXISTS (
      SELECT 1 FROM inbox_followups later
      WHERE later.kind <> 'pitch-or-scam'
      AND ((later.mailbox = f.mailbox AND later.thread_id = f.thread_id)
        OR (later.gig_key = f.gig_key AND later.kind = 'decline'))
      AND (later.received_at, later.message_id) > (f.received_at, f.message_id)
    )
    ORDER BY f.received_at DESC, f.message_id DESC
  `).all() as { mailbox: string; message_id: string; thread_id: string; subject: string | null; received_at: number; action: string; gig_key: string | null }[];

  return rows.flatMap((row) => {
    const gig = row.gig_key ? byKey.get(row.gig_key) : undefined;
    if ((row.gig_key && !gig) || (!row.gig_key && !includeUnlinked) || gig?.outcomeReason === "rejected") return [];
    return [{
      subject: row.subject,
      receivedAt: new Date(row.received_at).toISOString(),
      action: row.action,
      gigKey: gig?.key ?? null,
      title: gig?.title ?? null,
      company: gig?.company ?? null,
      gmailUrl: `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(row.mailbox)}#all/${encodeURIComponent(row.thread_id)}`,
    }];
  });
}

export function listMailOutcomeHistory(gigKey: string, opts: DbOption = {}) {
  const db = opts.db ?? getDb();
  return db.prepare(`
    SELECT message_id AS messageId, mail_outcome AS outcome, received_at AS receivedAt
    FROM inbox_followups WHERE gig_key = ? AND mail_outcome IN ('confirmation', 'rejection', 'interview')
    ORDER BY received_at, message_id, mailbox
  `).all(gigKey) as { messageId: string; outcome: MailOutcome; receivedAt: number }[];
}

export function listUnmatchedMailOutcomes(opts: DbOption = {}) {
  const db = opts.db ?? getDb();
  const rows = db.prepare(`
    SELECT mailbox, message_id, thread_id, subject, mail_outcome, sender_domain, received_at
    FROM inbox_followups WHERE gig_key IS NULL AND mail_outcome IN ('confirmation', 'rejection', 'interview')
    ORDER BY received_at DESC, message_id DESC, mailbox
  `).all() as {
    mailbox: string; message_id: string; thread_id: string; subject: string | null;
    mail_outcome: MailOutcome; sender_domain: string | null; received_at: number;
  }[];
  return rows.map((row) => ({
    id: JSON.stringify([row.mailbox, row.message_id]),
    subject: row.subject,
    outcome: row.mail_outcome,
    senderDomain: row.sender_domain,
    receivedAt: new Date(row.received_at).toISOString(),
    gmailUrl: `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(row.mailbox)}#all/${encodeURIComponent(row.thread_id)}`,
  }));
}
