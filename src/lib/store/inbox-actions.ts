import { domainMatchesAllowlist } from "../auth/browser-session.js";
import { platformAllowlist } from "../sources/origins.js";
import type { UnifiedInboxTriage } from "../types.js";
import { getDb, withTransaction } from "./db.js";
import { ensureGig, getGig } from "./gigs.js";
import { REDACTED, listUnifiedInbox, sanitizeDeepLink, setUnifiedInboxTriage, type StoredInboxThread } from "./unified-inbox.js";
import { ensurePeopleSchema, getPerson } from "./people.js";

export function inboxThread(id: number) {
  const [thread] = listUnifiedInbox({ id });
  if (!thread) throw new Error("Inbox thread not found");
  return thread;
}

export function threadDestination(thread: StoredInboxThread): string | undefined {
  const link = sanitizeDeepLink(thread.deepLink);
  if (!link || !link.startsWith("https://")) return;
  const url = new URL(link);
  const hosts = thread.source === "email" ? ["mail.google.com"] : platformAllowlist(thread.source);
  if (!url.port && hosts && domainMatchesAllowlist(url.hostname, hosts)) return link;
}

export function readInboxDraft(id: number): string | undefined {
  const row = getDb().prepare("SELECT body FROM inbox_reply_drafts WHERE thread_id = ?").get(id);
  return row?.body as string | undefined;
}

// Adapter session values are scrubbed at ingestion. Mail subjects, pasted
// drafts and link identifiers can also contain credentials of their own.
export function safeInboxText(value?: string) {
  if (!value) return value;
  return /(?:bearer\s+|https?:\/\/\S+@|eyJ[\w-]+\.[\w-]+\.|(?:authorization|cookie|session\w*|password|secret|credential|token|api[-_]?key|sid|code|signature)["']?\s*[:=]|(?:sk-|ghp_)[\w-]{12,})/i.test(value)
    ? REDACTED : value;
}

export function saveInboxDraft(id: number, body: string) {
  if (!body.trim() || body.length > 20000 || safeInboxText(body) !== body) {
    throw new Error("Provide a non-empty draft without credentials (up to 20000 characters)");
  }
  const db = getDb();
  withTransaction(db, () => {
    inboxThread(id);
    db.prepare(`INSERT INTO inbox_reply_drafts(thread_id, body) VALUES (?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET body = excluded.body`).run(id, body);
  });
}

interface Triage {
  id: number;
  status?: UnifiedInboxTriage;
  snoozedUntil?: string;
  gigKey?: string;
  applicationId?: string;
  personId?: number;
  shortlist?: boolean;
}

export function triageInboxItem(input: Triage) {
  const db = getDb();
  // Schema readiness is cached per connection and must survive a failed link.
  if (input.personId) ensurePeopleSchema(db);
  return withTransaction(db, () => {
    const { id, status, snoozedUntil, applicationId, personId } = input;
    const thread = inboxThread(id);
    if (status === "snoozed" ? !snoozedUntil || Date.parse(snoozedUntil) <= Date.now() : snoozedUntil) {
      throw new Error("Provide a future snoozedUntil only with snoozed status");
    }
    if (personId && !getPerson(personId)) throw new Error("Person not found");
    if (applicationId && !db.prepare("SELECT 1 FROM applications WHERE gig_key = ?").get(applicationId)) {
      throw new Error("Application not found");
    }
    let key = input.gigKey ?? applicationId;
    if (key && !getGig(key)) throw new Error("Gig not found");
    if (key && (applicationId ?? thread.applicationId) && key !== (applicationId ?? thread.applicationId)) {
      throw new Error("Gig and application must match");
    }
    if (input.shortlist) {
      if (thread.category !== "project-invite") throw new Error("Only invites can be shortlisted");
      key ??= thread.gigKey;
      if (!key) {
        const url = threadDestination(thread);
        if (!url) throw new Error("Invite needs a trusted listing URL or existing gig");
        key = ensureGig({
          sourceId: thread.source, externalId: "inbox-" + id,
          title: thread.subject || "Invite from " + thread.sender, url,
        }).key;
      }
      if (!getGig(key)) throw new Error("Linked gig not found");
    }
    if (status) setUnifiedInboxTriage(id, status, { snoozedUntil });
    db.prepare(`UPDATE unified_inbox_threads SET gig_key = COALESCE(?, gig_key),
      application_id = COALESCE(?, application_id), person_id = COALESCE(?, person_id)
      WHERE id = ?`).run(key ?? null, applicationId ?? null, personId?.toString() ?? null, id);
    return inboxThread(id);
  });
}
