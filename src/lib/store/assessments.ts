import { assessmentBriefing, type AssessmentDetails } from "../assessments/briefing.js";
import { assessmentReplyDraft, assessmentVerdict, type AssessmentRole } from "../assessments/policy.js";
import type { AssessmentPolicy } from "../types.js";
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

type AssessmentSource = "mail" | "tracker";

export function hasEarlyStage(gigKey: string | undefined, at: string, opts: DbOption): boolean {
  if (!gigKey) return false;
  const row = (opts.db ?? getDb()).prepare(`
    SELECT to_stage AS stage FROM application_stage_history
    WHERE gig_key = ? AND kind = 'stage' AND at <= ?
    ORDER BY at DESC, id DESC LIMIT 1
  `).get(gigKey, at);
  return row?.stage === "applied" || row?.stage === "viewed" || row?.stage === "assessment";
}

export function saveAssessmentRequest(request: {
  source: AssessmentSource;
  key: string;
  gigKey?: string;
  title?: string;
  company?: string;
  evidence: string;
  observedAt: string;
  details: AssessmentDetails;
  /** The mail the invite came in, so a reply can go back in its thread (PANT-1966). */
  mail?: { sourceId?: string; account?: string; threadId: string; messageId: string; sender: string; receivedAt: number };
}, opts: DbOption = {}): void {
  const mail = request.mail;
  (opts.db ?? getDb()).prepare(`
    INSERT INTO assessment_requests (source, request_key, gig_key, title, company, evidence, observed_at, details,
      mail_source_id, mail_account, thread_id, message_id, sender, received_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source, request_key) DO UPDATE SET
      gig_key = coalesce(excluded.gig_key, assessment_requests.gig_key),
      evidence = excluded.evidence, observed_at = excluded.observed_at, details = excluded.details,
      mail_source_id = coalesce(excluded.mail_source_id, assessment_requests.mail_source_id),
      mail_account = coalesce(excluded.mail_account, assessment_requests.mail_account),
      thread_id = coalesce(excluded.thread_id, assessment_requests.thread_id),
      message_id = coalesce(excluded.message_id, assessment_requests.message_id),
      sender = coalesce(excluded.sender, assessment_requests.sender),
      received_at = coalesce(excluded.received_at, assessment_requests.received_at)
    WHERE (excluded.observed_at, excluded.evidence) >= (assessment_requests.observed_at, assessment_requests.evidence)
      AND (excluded.details <> assessment_requests.details OR excluded.evidence <> assessment_requests.evidence
        OR (assessment_requests.gig_key IS NULL AND excluded.gig_key IS NOT NULL))
  `).run(request.source, request.key, request.gigKey ?? null, request.title ?? null,
    request.company ?? null, request.evidence,
    request.observedAt, JSON.stringify(request.details),
    mail?.sourceId ?? null, mail?.account?.toLowerCase() ?? null, mail?.threadId ?? null, mail?.messageId ?? null, mail?.sender.slice(0, 250) ?? null, mail?.receivedAt ?? null);
}

export type AssessmentDecision = "declined" | "taken";

/** Whether a person had spoken with the applicant on this application by `at`; null with no application to read. */
const HUMAN_CONTACT = `CASE WHEN a.gig_key IS NULL THEN NULL ELSE (
  EXISTS (SELECT 1 FROM application_stage_history h WHERE h.gig_key = a.gig_key AND h.kind = 'stage'
    AND h.to_stage IN ('screen', 'interview', 'offer') AND h.at <= a.observed_at)
  OR EXISTS (SELECT 1 FROM interview_rounds r WHERE r.gig_key = a.gig_key AND r.type <> 'assessment'
    AND r.starts_at IS NOT NULL AND r.starts_at <= a.observed_at)
  OR EXISTS (SELECT 1 FROM inbox_followups f JOIN inbox_followups sent USING (mailbox, thread_id)
    WHERE f.gig_key = a.gig_key AND sent.kind = 'sent' AND sent.received_at > f.received_at
      AND strftime('%Y-%m-%dT%H:%M:%fZ', sent.received_at / 1000.0, 'unixepoch') <= a.observed_at)
) END`;

export interface AssessmentPolicyContext {
  policy?: AssessmentPolicy;
  /** IANA zone for the weekday rule (profile.timezone). */
  timezone?: string;
}

export function listAssessmentRequests(opts: DbOption & AssessmentPolicyContext) {
  const rows = (opts.db ?? getDb()).prepare(`
    SELECT source, request_key AS key, evidence, observed_at AS observedAt, details,
      a.gig_key AS gigKey, coalesce(g.title, a.title) AS title, coalesce(g.company, a.company) AS company, g.status, app.stage,
      g.description, g.rate_min AS rateMin, g.rate_max AS rateMax, g.rate_unit AS rateUnit,
      a.mail_source_id AS mailSourceId, a.mail_account AS mailAccount, a.thread_id AS threadId, a.message_id AS messageId, a.sender, a.received_at AS receivedAt,
      a.decision, a.decided_at AS decidedAt, a.reply_state AS replyState, a.reply_draft AS replyDraft,
      ${HUMAN_CONTACT} AS humanContact,
      -- PANT-3179: the invite's subject, so a row with no gig still says what it is.
      CASE WHEN a.source = 'mail' AND json_valid(a.evidence) THEN (SELECT f.subject FROM inbox_followups f
        WHERE f.mailbox = json_extract(a.evidence, '$[0]') AND f.message_id = json_extract(a.evidence, '$[1]')) END AS subject
    FROM assessment_requests a
    LEFT JOIN gigs g ON g.key = a.gig_key
    LEFT JOIN applications app ON app.gig_key = a.gig_key
  `).all() as unknown as {
    source: AssessmentSource; key: string; evidence: string; observedAt: string; details: string;
    gigKey: string | null; title: string | null; company: string | null;
    stage: import("./application-stages.js").ApplicationStage | null; status: string | null;
    description: string | null; rateMin: number | null; rateMax: number | null; rateUnit: string | null;
    mailSourceId: string | null; mailAccount: string | null; threadId: string | null; messageId: string | null; sender: string | null; receivedAt: number | null;
    decision: AssessmentDecision | null; decidedAt: string | null;
    replyState: "sending" | "sent" | "check-send" | "answered" | null; replyDraft: string | null; humanContact: number | null;
    subject: string | null;
  }[];
  return rows.map(({ details, description, rateMin, rateMax, rateUnit, humanContact, ...row }) => {
    const parsed = JSON.parse(details) as AssessmentDetails;
    const role: AssessmentRole = {
      title: row.title, company: row.company, description,
      rate: rateUnit ? { min: rateMin, max: rateMax, unit: rateUnit } : null,
    };
    const contact = humanContact === null ? null : humanContact === 1;
    const verdict = assessmentVerdict(parsed, opts.policy, role, {
      observedAt: row.observedAt, timezone: opts.timezone, humanContact: contact,
    });
    return {
      ...row,
      humanContact: contact,
      briefing: { ...assessmentBriefing(parsed), humanContact: contact },
      verdict,
      draft: verdict.reply ? assessmentReplyDraft(verdict.reply, parsed, role, opts.policy) : null,
    };
  });
}

export type AssessmentRequestRow = ReturnType<typeof listAssessmentRequests>[number];

/** The id the due list and replies use for a request: `["mail", key]` as JSON. */
export const assessmentRequestId = (source: AssessmentSource, key: string) => JSON.stringify([source, key]);

/**
 * Records the owner's decision on every assessment request for a gig, or on
 * one request (PANT-1966, `set_application_stage`). Returns how many changed.
 */
export function recordAssessmentDecision(gigKey: string, decision: AssessmentDecision, at: string,
  opts: DbOption & { requestId?: string } = {}): number {
  const db = opts.db ?? getDb();
  const [source, key] = opts.requestId ? JSON.parse(opts.requestId) as [string, string] : [null, null];
  return Number(db.prepare(`UPDATE assessment_requests SET decision = ?, decided_at = ?
    WHERE gig_key = ? AND (? IS NULL OR (source = ? AND request_key = ?))
      AND (decision IS NULL OR decision <> ?)`)
    .run(decision, at, gigKey, source, source, key, decision).changes);
}

/** One assessment invite as company memory and analytics see it (PANT-1966). */
export interface AssessmentHistoryEntry {
  gigKey: string | null;
  company: string | null;
  kind: import("../types.js").AssessmentKind | null;
  /** The application's stage when the invite came: the step the company screens at. Null with no application. */
  step: import("./application-stages.js").ApplicationStage | null;
  /** Whether a person had spoken with the applicant before the invite; null when unknown. */
  beforeConversation: boolean | null;
  observedAt: string;
  verdict: "take" | "decline" | "ask";
  decision: AssessmentDecision | null;
}

/** Every assessment invite on record, oldest first, with its step and the verdict under `policy`. */
export function listAssessmentHistory(opts: DbOption & AssessmentPolicyContext = {}): AssessmentHistoryEntry[] {
  const db = opts.db ?? getDb();
  const steps = new Map((db.prepare(`
    SELECT a.source, a.request_key AS key, (
      SELECT h.to_stage FROM application_stage_history h
      WHERE h.gig_key = a.gig_key AND h.kind = 'stage' AND h.at < a.observed_at
      ORDER BY h.at DESC, h.id DESC LIMIT 1
    ) AS step FROM assessment_requests a
  `).all() as { source: string; key: string; step: string | null }[]).map(({ source, key, step }) => [JSON.stringify([source, key]), step]));
  return listAssessmentRequests({ ...opts, db })
    .map((row) => ({
      gigKey: row.gigKey,
      company: row.company,
      kind: row.briefing.kind ?? null,
      step: (steps.get(JSON.stringify([row.source, row.key])) ?? null) as AssessmentHistoryEntry["step"],
      beforeConversation: row.humanContact === null ? null : !row.humanContact,
      observedAt: row.observedAt,
      verdict: row.verdict.verdict,
      decision: row.decision,
    }))
    .sort((a, b) => a.observedAt.localeCompare(b.observedAt));
}
