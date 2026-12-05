// People memory from the inbox sweep (#301): every swept message that is
// tied to an application, or that asks the owner for something, becomes a
// dated interaction attached to its sender and to the application's
// company.
//
// It reads what the sweep already decided (inbox_followups: which gig, what
// kind, which outcome) and adds nothing of its own to that judgement. Like
// the sweep, it keeps little: the subject only where the sweep keeps it (a
// request waiting on the owner), a fixed label otherwise, and never the
// body.
import type { InboxMessage } from "../inbox/classify.js";
import { getDb, getGig, upsertCompany, upsertPerson, linkCompanyToApplication, type DbOption, type InteractionOutcome } from "../store/index.js";
import type { MemoryOptions } from "../memory/index.js";
import { rememberInteraction, rememberPerson } from "./index.js";

const AUTOMATED_SENDER = /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|notifications?|mailer-daemon|postmaster|bounces?|alerts?|jobs?-noreply|system)\b/i;

/** Splits a From header into a display name and an address. Either may be missing. */
export function parseSender(sender: string): { name: string | null; email: string | null } {
  const email = sender.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0]?.toLowerCase() ?? null;
  const name = sender
    .replace(/<[^>]*>/g, " ")
    .replace(/["']/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return { name: name && !name.includes("@") ? name : null, email };
}

/** True for an address no person reads or writes from. */
export function isAutomatedSender(email: string): boolean {
  return AUTOMATED_SENDER.test(email.split("@")[0] ?? "");
}

const OUTCOME_LABEL: Record<string, { outcome: InteractionOutcome; summary: string }> = {
  confirmation: { outcome: "confirmation", summary: "Application confirmation received by mail" },
  rejection: { outcome: "rejected", summary: "Rejection received by mail" },
  interview: { outcome: "interview", summary: "Interview invitation received by mail" },
};

interface FollowupRow {
  gig_key: string | null;
  kind: string | null;
  action: string | null;
  mail_outcome: string | null;
}

/**
 * Records the swept messages as interactions. Call it after
 * recordInboxMessages(), which decides what each message is. Safe to call
 * again with the same messages: each one is recorded once. Returns how many
 * new interactions were written.
 */
export function recordInboxInteractions(mailbox: string, messages: InboxMessage[], opts: DbOption & Pick<MemoryOptions, "config" | "raise"> = {}): number {
  if (messages.length === 0) return 0;
  const db = opts.db ?? getDb();
  const memory = { db, config: opts.config, raise: opts.raise };
  const followup = db.prepare("SELECT gig_key, kind, action, mail_outcome FROM inbox_followups WHERE mailbox = ? AND message_id = ?");
  let written = 0;

  for (const message of [...messages].sort((a, b) => a.receivedAt - b.receivedAt)) {
    const row = followup.get(mailbox, message.id) as unknown as FollowupRow | undefined;
    if (!row) continue;
    const waiting = row.kind === "waiting-on-me";
    if (!row.gig_key && !waiting) continue;

    const labelled = row.mail_outcome ? OUTCOME_LABEL[row.mail_outcome] : undefined;
    const summary = waiting ? `${message.subject.trim().slice(0, 250) || "(no subject)"}${row.action ? ` | ${row.action}` : ""}` : labelled?.summary;
    if (!summary) continue;
    const outcome: InteractionOutcome | undefined = labelled?.outcome ?? (waiting ? "replied" : undefined);

    const gig = row.gig_key ? getGig(row.gig_key, { db }) : undefined;
    const company = gig?.company ? upsertCompany({ name: gig.company }, { db }) : undefined;
    if (company && gig) linkCompanyToApplication(company.id, gig.key, "employer", { db });

    const occurredAt = new Date(message.receivedAt).toISOString();
    const externalRef = `mail:${mailbox}:${message.id}`;
    const { name, email } = parseSender(message.sender);

    if (email && !isAutomatedSender(email)) {
      // The sender's own employer is not known from a message (a recruiter may write for an agency), so none is set.
      const view = rememberPerson(
        {
          name: name ?? email,
          handles: [{ channel: "email", handle: email }],
          applications: gig ? [{ gigKey: gig.key, relation: "contact" }] : undefined,
        },
        memory,
      );
      const saved = rememberInteraction(
        { personId: view.person.id, companyId: company?.id, gigKey: gig?.key, kind: "inbound-message", outcome, occurredAt, summary, source: "mail", externalRef },
        memory,
      );
      if (saved.created) written += 1;
    } else if (company || gig) {
      const saved = rememberInteraction({ companyId: company?.id, gigKey: gig?.key, kind: "inbound-message", outcome, occurredAt, summary, source: "mail", externalRef }, memory);
      if (saved.created) written += 1;
    }
  }
  return written;
}
