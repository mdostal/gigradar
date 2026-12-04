import { classifyInboxMessage, type InboxMessage } from "../inbox/classify.js";
import { getDb, withTransaction } from "./db.js";
import { listGigs, setOutcome, setStatus, type DbOption } from "./gigs.js";

type Gig = ReturnType<typeof listGigs>[number];

function normalized(value: string): string {
  return ` ${value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
}

function matchGig(message: InboxMessage, gigs: Gig[]): Gig | undefined {
  const text = normalized(`${message.subject} ${message.body}`);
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
    WHERE mailbox = ? AND (gig_key IS NOT NULL OR kind = 'pitch-or-scam')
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
      INSERT INTO inbox_followups (mailbox, message_id, thread_id, received_at, kind, action, gig_key)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(mailbox, message_id) DO UPDATE SET gig_key = excluded.gig_key
      WHERE inbox_followups.gig_key IS NULL AND excluded.gig_key IS NOT NULL
    `);
    const newerOutcome = db.prepare(`
      SELECT 1 FROM inbox_followups WHERE gig_key = ? AND kind IN ('decline', 'confirmation')
      AND (received_at > ? OR (received_at = ? AND kind = 'decline'))
      LIMIT 1
    `);

    for (const message of [...messages].sort((a, b) => a.receivedAt - b.receivedAt)) {
      const classification = classifyInboxMessage(message);
      let gig: Gig | undefined;
      if (classification.kind !== "pitch-or-scam") {
        gig = matchGig(message, gigs);
        const thread = threadGigs.all(mailbox, message.threadId) as { gig_key: string }[];
        if (!gig && thread.length === 1) gig = gigsByKey.get(thread[0].gig_key);
      }
      const newer = gig && newerOutcome.get(gig.key, message.receivedAt, message.receivedAt);
      const saved = save.run(mailbox, message.id, message.threadId, message.receivedAt,
        classification.kind, classification.action, gig?.key ?? null);
      if (!gig || newer || !saved.changes) continue;

      // Read status after preceding messages in this transaction.
      const current = db.prepare("SELECT status, outcome_reason FROM gigs WHERE key = ?").get(gig.key);
      if (classification.kind === "confirmation" &&
          (current?.status === "new" || (current?.status === "archived" && current.outcome_reason === "expired_unapplied"))) {
        setStatus(gig.key, "applied", { db });
        setOutcome(gig.key, null, null, { db });
      }
      if (classification.kind === "decline" && current?.status !== "ignored" && current?.outcome_reason !== "withdrawn") {
        setStatus(gig.key, "archived", { db });
        setOutcome(gig.key, "rejected", "Decline received in Gmail", { db });
      }
    }
  });
}

export function listInboxFollowups(gigs: Gig[], includeUnlinked = true, opts: DbOption = {}) {
  const db = opts.db ?? getDb();
  const byKey = new Map(gigs.map((gig) => [gig.key, gig]));
  const rows = db.prepare(`
    SELECT f.mailbox, f.message_id, f.thread_id, f.received_at, f.action, f.gig_key
    FROM inbox_followups f
    WHERE f.kind = 'waiting-on-me' AND NOT EXISTS (
      SELECT 1 FROM inbox_followups later
      WHERE later.kind <> 'pitch-or-scam'
      AND ((later.mailbox = f.mailbox AND later.thread_id = f.thread_id)
        OR (later.gig_key = f.gig_key AND later.kind = 'decline'))
      AND (later.received_at, later.message_id) > (f.received_at, f.message_id)
    )
    ORDER BY f.received_at DESC, f.message_id DESC
  `).all() as { mailbox: string; message_id: string; thread_id: string; received_at: number; action: string; gig_key: string | null }[];

  return rows.flatMap((row) => {
    const gig = row.gig_key ? byKey.get(row.gig_key) : undefined;
    if ((row.gig_key && !gig) || (!row.gig_key && !includeUnlinked) || gig?.outcomeReason === "rejected") return [];
    return [{
      messageId: row.message_id,
      receivedAt: new Date(row.received_at).toISOString(),
      action: row.action,
      gigKey: gig?.key ?? null,
      title: gig?.title ?? null,
      company: gig?.company ?? null,
      gmailUrl: `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(row.mailbox)}#all/${encodeURIComponent(row.thread_id)}`,
    }];
  });
}
