// Backlog triage for scheduling requests (PANT-3577). `pending` only says no
// draft was prepared and no reply was seen; it does not say whether the
// applicant still owes one. Triage sorts each open request into:
// - answered:   a reply, a booked round or a later stage shows it was handled
// - stale:      the application is closed, the listing is gone, or the
//               request is too old to answer usefully
// - owes-reply: none of the above; carries a suggested reply
// Triage never sends anything. A suggested reply lives in `triage_draft`,
// which the send path does not read (send.ts only sends `draft` on a
// 'drafted' row), so it reaches nobody unless the owner sends it.
import { verifyOutboundDraft } from "../outbound/sanitize.js";
import { getDb, withTransaction } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import type { Config } from "../types.js";
import { buildSchedulingDraft, hasSchedulingReply, markSchedulingAnswered, type SchedulingRequest } from "./requests.js";

export const TRIAGE_LABELS = ["answered", "stale", "owes-reply"] as const;
export type TriageLabel = (typeof TRIAGE_LABELS)[number];

/** Requests older than this many days are stale unless something shows they were answered. */
export const DEFAULT_STALE_AFTER_DAYS = 21;

const CLOSED_STAGES = new Set(["rejected", "withdrawn", "expired", "ghosted"]);
const SCHEDULED_STAGES = new Set(["interview", "offer"]);

/** What one request's label is decided from. */
export interface TriageFacts {
  state: SchedulingRequest["state"];
  receivedAt: number;
  replied: boolean;
  /** When the latest interview round on the gig was recorded, if any (ISO). */
  roundRecordedAt?: string | null;
  applicationStage?: string | null;
  stageUpdatedAt?: string | null;
  gigUnavailableSince?: string | null;
}

export function triageLabel(facts: TriageFacts, now: number, staleAfterDays = DEFAULT_STALE_AFTER_DAYS): { label: TriageLabel; reason: string } {
  if (facts.state === "answered" || facts.state === "sent") return { label: "answered", reason: `state ${facts.state}` };
  if (facts.replied) return { label: "answered", reason: "reply seen after the request" };
  const after = (iso: string | null | undefined) => Boolean(iso) && Date.parse(iso!) >= facts.receivedAt;
  if (after(facts.roundRecordedAt)) return { label: "answered", reason: "interview round recorded after the request" };
  const stage = facts.applicationStage?.toLowerCase() ?? "";
  if (SCHEDULED_STAGES.has(stage) && after(facts.stageUpdatedAt)) {
    return { label: "answered", reason: `application moved to ${stage} after the request` };
  }
  if (CLOSED_STAGES.has(stage)) return { label: "stale", reason: `application ${stage}` };
  if (facts.gigUnavailableSince) return { label: "stale", reason: "listing no longer available" };
  const ageDays = Math.floor((now - facts.receivedAt) / 86_400_000);
  if (ageDays > staleAfterDays) return { label: "stale", reason: `${ageDays} days old (stale after ${staleAfterDays})` };
  return { label: "owes-reply", reason: `${Math.max(0, ageDays)} days old, no reply seen` };
}

export interface TriagedRequest {
  id: number;
  channel: SchedulingRequest["channel"];
  sender: string;
  receivedAt: string;
  gigKey: string | null;
  title: string | null;
  company: string | null;
  meetingType: string;
  state: SchedulingRequest["state"];
  triage: TriageLabel;
  reason: string;
  /** For owes-reply: a suggested reply, never sent by triage. Null when no booking link or times are set, or the draft failed the outbound check. */
  draft: string | null;
}

export interface TriageResult {
  dryRun: boolean;
  staleAfterDays: number;
  scanned: number;
  counts: Record<TriageLabel, number>;
  /** owes-reply rows with no draft: set applyProfile.bookingUrl or proposedMeetingTimes to get one. */
  owesReplyWithoutDraft: number;
  /** Requests mid-send ('sending', 'check-send'), left alone. */
  skippedInFlight: number;
  requests: TriagedRequest[];
}

interface TriageRow extends SchedulingRequest {
  title: string | null;
  company: string | null;
  applicationStage: string | null;
  stageUpdatedAt: string | null;
  gigUnavailableSince: string | null;
  roundRecordedAt: string | null;
}

/**
 * Labels every open scheduling request. A dry run (the default) changes
 * nothing. Otherwise it stores the label, reason and suggested reply, and
 * marks an `answered` request answered the same way a seen reply does.
 * Re-running re-labels, so new evidence moves a request on.
 */
export function triageSchedulingRequests(
  config: Pick<Config, "applyProfile" | "outbound">,
  { dryRun = true, staleAfterDays = DEFAULT_STALE_AFTER_DAYS }: { dryRun?: boolean; staleAfterDays?: number } = {},
  opts: DbOption = {},
  now = Date.now(),
): TriageResult {
  const db = opts.db ?? getDb();
  const run = (): TriageResult => {
    const rows = db.prepare(`SELECT r.id, r.channel, r.account, r.thread_id AS threadId, r.message_id AS messageId,
        r.gig_key AS gigKey, r.source_id AS sourceId, r.sender, r.received_at AS receivedAt,
        r.meeting_type AS meetingType, r.state, r.draft,
        g.title, g.company, g.unavailable_since AS gigUnavailableSince,
        a.stage AS applicationStage, a.stage_updated_at AS stageUpdatedAt,
        (SELECT max(ir.created_at) FROM interview_rounds ir WHERE ir.gig_key = r.gig_key) AS roundRecordedAt
      FROM scheduling_requests r
      LEFT JOIN gigs g ON g.key = r.gig_key
      LEFT JOIN applications a ON a.gig_key = r.gig_key
      WHERE r.state IN ('pending', 'drafted', 'sending', 'check-send')
      ORDER BY r.received_at DESC, r.id DESC`).all() as unknown as TriageRow[];
    const store = dryRun ? undefined : db.prepare(`UPDATE scheduling_requests
      SET triage = ?, triage_reason = ?, triaged_at = ?, triage_draft = ? WHERE id = ?`);
    const triagedAt = new Date(now).toISOString();
    const counts: Record<TriageLabel, number> = { answered: 0, stale: 0, "owes-reply": 0 };
    const requests: TriagedRequest[] = [];
    let skippedInFlight = 0;
    let owesReplyWithoutDraft = 0;
    for (const row of rows) {
      if (row.state === "sending" || row.state === "check-send") {
        skippedInFlight++;
        continue;
      }
      const { label, reason } = triageLabel({
        state: row.state,
        receivedAt: row.receivedAt,
        replied: hasSchedulingReply(row, { db }),
        roundRecordedAt: row.roundRecordedAt,
        applicationStage: row.applicationStage,
        stageUpdatedAt: row.stageUpdatedAt,
        gigUnavailableSince: row.gigUnavailableSince,
      }, now, staleAfterDays);
      let draft: string | null = null;
      if (label === "owes-reply") {
        const body = buildSchedulingDraft(config.applyProfile, row.meetingType, now);
        const checked = body ? verifyOutboundDraft({ body, recipient: row.sender, ...config.outbound }) : undefined;
        draft = checked && !checked.warnings.length ? checked.body : null;
        if (!draft) owesReplyWithoutDraft++;
      }
      counts[label]++;
      requests.push({
        id: row.id,
        channel: row.channel,
        sender: row.sender,
        receivedAt: new Date(row.receivedAt).toISOString(),
        gigKey: row.gigKey,
        title: row.title,
        company: row.company,
        meetingType: row.meetingType,
        state: row.state,
        triage: label,
        reason,
        draft,
      });
      store?.run(label, reason, triagedAt, draft, row.id);
      if (!dryRun && label === "answered") markSchedulingAnswered(row.id, { db });
    }
    return { dryRun, staleAfterDays, scanned: rows.length, counts, owesReplyWithoutDraft, skippedInFlight, requests };
  };
  return dryRun ? run() : withTransaction(db, run);
}
