import { verifyOutboundDraft } from "../outbound/sanitize.js";
import { getDb } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import { guessRoundType } from "../inbox/interview-invite.js";
import type { ApplyProfileConfig, Config } from "../types.js";

const SCHEDULING_REQUEST = /\b(?:schedule|book|select|choose|set up)\b.{0,55}\b(?:interview|call|time slot|meeting)\b|\b(?:share|send|provide|reply with|confirm)\b.{0,35}\bavailability\b|\b(?:what|which) times?\b.{0,30}\bwork\b/i;

interface RequestInput {
  channel: "mail" | "board";
  account: string;
  threadId: string;
  messageId: string;
  gigKey?: string;
  sourceId?: string;
  sender: string;
  receivedAt: number;
  text: string;
}

export interface SchedulingRequest {
  id: number;
  channel: RequestInput["channel"];
  account: string;
  threadId: string;
  messageId: string;
  gigKey: string | null;
  sourceId: string | null;
  sender: string;
  receivedAt: number;
  meetingType: string;
  state: "pending" | "drafted" | "answered" | "sending" | "sent" | "check-send";
  draft: string | null;
  /** Backlog triage label (triage.ts), null until triaged. */
  triage?: "answered" | "stale" | "owes-reply" | null;
  triageReason?: string | null;
  /** Suggested reply for an owes-reply request. Never sent by gigradar. */
  triageDraft?: string | null;
}

export function isSchedulingRequest(text: string): boolean {
  return SCHEDULING_REQUEST.test(text.replace(/\s+/g, " "));
}

export function recordSchedulingRequest(input: RequestInput, { db = getDb() }: DbOption = {}): void {
  if (!isSchedulingRequest(input.text)) return;
  db.prepare(`UPDATE scheduling_requests SET state = 'answered', draft = NULL
    WHERE channel = ? AND account = ? AND thread_id = ? AND received_at < ? AND state IN ('pending', 'drafted')`)
    .run(input.channel, input.account, input.threadId, input.receivedAt);
  if (db.prepare(`SELECT 1 FROM scheduling_requests
    WHERE channel = ? AND account = ? AND thread_id = ? AND received_at > ?`)
    .get(input.channel, input.account, input.threadId, input.receivedAt)) return;
  db.prepare(`
    INSERT INTO scheduling_requests
      (channel, account, thread_id, message_id, gig_key, source_id, sender, received_at, meeting_type)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(channel, account, thread_id, message_id) DO UPDATE
    SET gig_key = coalesce(excluded.gig_key, scheduling_requests.gig_key)
  `).run(input.channel, input.account, input.threadId, input.messageId, input.gigKey ?? null,
    input.sourceId ?? null, input.sender, input.receivedAt, guessRoundType(input.text));
}

const SELECT = `SELECT id, channel, account, thread_id AS threadId, message_id AS messageId,
  gig_key AS gigKey, source_id AS sourceId, sender, received_at AS receivedAt,
  meeting_type AS meetingType, state, draft, triage, triage_reason AS triageReason,
  triage_draft AS triageDraft FROM scheduling_requests`;

export function listSchedulingRequests({ db = getDb() }: DbOption = {}, includeClosed = false): SchedulingRequest[] {
  return db.prepare(`${SELECT} WHERE (? OR state IN ('pending', 'drafted', 'sending', 'check-send')) ORDER BY received_at DESC, id DESC`)
    .all(Number(includeClosed)) as unknown as SchedulingRequest[];
}

export function listSchedulingSendLog(requestId: number, { db = getDb() }: DbOption = {}) {
  return db.prepare(`SELECT attempted_at AS attemptedAt, mode, result
    FROM scheduling_send_log WHERE request_id = ? ORDER BY id DESC`).all(requestId);
}

export function getSchedulingRequest(id: number, { db = getDb() }: DbOption = {}): SchedulingRequest | undefined {
  return db.prepare(`${SELECT} WHERE id = ?`).get(id) as unknown as SchedulingRequest | undefined;
}

export function markSchedulingAnswered(id: number, { db = getDb() }: DbOption = {}): void {
  db.prepare("UPDATE scheduling_requests SET state = 'answered', draft = NULL WHERE id = ? AND state IN ('pending', 'drafted', 'check-send')").run(id);
}

export function finishSchedulingThread(account: string, threadId: string, receivedAt: number, { db = getDb() }: DbOption = {}): void {
  db.prepare(`UPDATE scheduling_requests SET state = 'answered', draft = NULL
    WHERE channel = 'mail' AND account = ? AND thread_id = ? AND received_at <= ?
      AND state IN ('pending', 'drafted', 'check-send')`).run(account, threadId, receivedAt);
}

export function hasSchedulingReply(request: SchedulingRequest, { db = getDb() }: DbOption = {}): boolean {
  return Boolean(db.prepare(`
    SELECT 1 FROM applications WHERE gig_key = ? AND replied_since_inbound = 1
      AND last_inbound_message_at >= ?
    UNION ALL
    SELECT 1 FROM inbox_followups AS sent
    WHERE sent.kind = 'sent' AND sent.received_at >= ? AND
      ((? = 'mail' AND sent.mailbox = ? AND sent.thread_id = ?) OR EXISTS (
        SELECT 1 FROM inbox_followups AS linked WHERE linked.mailbox = sent.mailbox
          AND linked.thread_id = sent.thread_id AND linked.gig_key = ?
          AND linked.received_at >= ?))
    LIMIT 1
  `).get(request.gigKey, new Date(request.receivedAt).toISOString(), request.receivedAt,
    request.channel, request.account, request.threadId, request.gigKey, request.receivedAt));
}

export function buildSchedulingDraft(profile: ApplyProfileConfig | undefined, type: string, now: number): string | null {
  const link = profile?.meetingBookingUrls?.[type] ?? profile?.bookingUrl;
  const times = profile?.proposedMeetingTimes?.filter((time) => Date.parse(time) > now) ?? [];
  const offer = link ? `You can pick a time here: ${link}` : times.length
    ? `Would any of these times work for you?\n${times.map((time) => new Date(time).toUTCString()).join("\n")}`
    : null;
  return offer ? `Hi,\n\nThanks for reaching out. I'd be happy to meet. ${offer}\n\nBest` : null;
}

export function prepareSchedulingRequests(config: Config, opts: DbOption = {}, now = Date.now(), checkedMail: ReadonlySet<number> = new Set()): void {
  const db = opts.db ?? getDb();
  for (const request of listSchedulingRequests({ db })) {
    if (request.state === "sending") continue;
    if (hasSchedulingReply(request, { db })) {
      markSchedulingAnswered(request.id, { db });
      continue;
    }
    if (request.state === "check-send") continue;
    // Triaged stale (closed application, pulled listing, too old): no draft, so nothing can auto-send it.
    if (request.triage === "stale") {
      db.prepare("UPDATE scheduling_requests SET state = 'pending', draft = NULL WHERE id = ? AND state = 'drafted'").run(request.id);
      continue;
    }
    if (request.channel === "mail" && !checkedMail.has(request.id)) {
      db.prepare("UPDATE scheduling_requests SET state = 'pending', draft = NULL WHERE id = ? AND state = 'drafted'").run(request.id);
      continue;
    }
    const body = buildSchedulingDraft(config.applyProfile, request.meetingType, now);
    const checked = body && verifyOutboundDraft({ body, recipient: request.sender, ...config.outbound });
    const draft = checked && !checked.warnings.length ? checked.body : null;
    db.prepare("UPDATE scheduling_requests SET state = ?, draft = ? WHERE id = ? AND state IN ('pending', 'drafted')")
      .run(draft ? "drafted" : "pending", draft, request.id);
  }
}
