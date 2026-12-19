import { listOpenReviewActions, type ReviewAction } from "./weekly-reviews.js";
import { assessmentRequestId, listAssessmentRequests, type AssessmentPolicyContext, type AssessmentRequestRow } from "./assessments.js";
import type { DeadlineKind } from "../inbox/deadlines.js";
import type { Config } from "../types.js";
import { setApplicationStage } from "./applications.js";
import type { ApplicationStage } from "./application-stages.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

import { listNetworkingFollowUps } from "./networking.js";

const DAY = 86_400_000;
// A closed posting leaves an application's stage alone unless the owner opts
// in with closeWhenPostingCloses: a role that stops taking applicants has not
// decided on the ones it has.
const defaults = { nudgeAfterDays: 7, ghostAfterDays: 30, closeWhenPostingCloses: false };
export type DueRules = NonNullable<Config["applicationDue"]>;

interface Deadline {
  kind: DeadlineKind;
  dueAt: string;
  source: "mail" | "tracker";
  evidence: string;
  observedAt: string;
}

export function saveApplicationDeadline(gigKey: string, deadline: Deadline, opts: DbOption = {}): void {
  const db = opts.db ?? getDb();
  db.prepare(`INSERT INTO application_deadlines (gig_key, kind, due_at, source, evidence, observed_at)
    SELECT gig_key, ?, ?, ?, ?, ? FROM applications WHERE gig_key = ?
    ON CONFLICT(gig_key, kind, source) DO UPDATE SET due_at = excluded.due_at,
      evidence = excluded.evidence, observed_at = excluded.observed_at
    WHERE (application_deadlines.observed_at, application_deadlines.evidence) < (excluded.observed_at, excluded.evidence)
      AND (application_deadlines.due_at, application_deadlines.evidence)
        <> (excluded.due_at, excluded.evidence)`)
    .run(deadline.kind, new Date(deadline.dueAt).toISOString(), deadline.source,
      deadline.evidence, new Date(deadline.observedAt).toISOString(), gigKey);
}

function activeApplications(opts: DbOption) {
  return (opts.db ?? getDb()).prepare(`
    SELECT a.gig_key AS gigKey, g.title, g.company, a.stage,
      max(a.submitted_at, coalesce((
        SELECT max(h.at) FROM application_stage_history h WHERE h.gig_key = a.gig_key
          AND ((h.kind = 'stage' AND h.to_stage <> 'ghosted') OR (h.kind = 'event' AND h.event <> 'posting closed'))
      ), a.submitted_at), coalesce((
        SELECT strftime('%Y-%m-%dT%H:%M:%fZ', max(f.received_at) / 1000.0, 'unixepoch')
        FROM inbox_followups f WHERE f.gig_key = a.gig_key AND f.kind = 'waiting-on-me'
      ), a.submitted_at), coalesce((
        SELECT strftime('%Y-%m-%dT%H:%M:%fZ', max(sent.received_at) / 1000.0, 'unixepoch')
        FROM inbox_followups f JOIN inbox_followups sent USING (mailbox, thread_id)
        WHERE f.gig_key = a.gig_key AND sent.kind = 'sent' AND sent.received_at > f.received_at
      ), a.submitted_at), coalesce((
        SELECT max(d.observed_at) FROM application_deadlines d WHERE d.gig_key = a.gig_key
      ), a.submitted_at), coalesce((
        SELECT max(t.last_message_at) FROM board_message_threads t WHERE t.gig_key = a.gig_key
      ), a.submitted_at)) AS lastMovementAt,
      g.unavailable_since AS unavailableSince,
      (SELECT max(h.at) FROM application_stage_history h
        WHERE h.gig_key = a.gig_key AND h.kind = 'event' AND h.event = 'posting closed') AS postingClosedAt,
      EXISTS (SELECT 1 FROM inbox_followups f WHERE f.gig_key = a.gig_key AND f.kind = 'waiting-on-me'
        AND NOT EXISTS (SELECT 1 FROM inbox_followups later
          WHERE later.mailbox = f.mailbox AND later.thread_id = f.thread_id
            AND later.kind <> 'pitch-or-scam'
            AND (later.received_at, later.message_id) > (f.received_at, f.message_id))) AS needsReply
    FROM applications a JOIN gigs g ON g.key = a.gig_key
    WHERE g.status <> 'ignored' AND a.stage NOT IN ('withdrawn', 'rejected', 'expired')
  `).all() as unknown as {
    gigKey: string; title: string; company: string | null; stage: ApplicationStage;
    lastMovementAt: string; unavailableSince: string | null;
    postingClosedAt: string | null; needsReply: number;
  }[];
}

export interface ApplicationDueItem {
  gigKey: string | null;
  title: string;
  company: string | null;
  stage: ApplicationStage | null;
  kind: DeadlineKind | "needs-reply" | "waiting" | "networking-follow-up" | "weekly-review";
  at: string | null;
  quiet: boolean;
  source?: Deadline["source"];
  evidence?: string;
  requestId?: string;
  url?: string;
  platform?: string;
  reviewAction?: ReviewAction & { status: "open" };
  briefing?: AssessmentRequestRow["briefing"];
  /** Take, decline or ask under the owner's assessment policy, with reasons (PANT-1966). */
  verdict?: AssessmentRequestRow["verdict"];
  /** The drafted reply for a declined invite, sent only under the reply approval policy. */
  assessmentReply?: { draft: string; state: AssessmentRequestRow["replyState"]; decision: AssessmentRequestRow["decision"]; canSend: boolean };
}

export function listApplicationDue(rules: DueRules = {}, now = Date.now(), opts: DbOption & AssessmentPolicyContext = {}): ApplicationDueItem[] {
  const db = opts.db ?? getDb();
  const applications = new Map(activeApplications({ db }).map((row) => [row.gigKey, row]));
  const deadlines = db.prepare(`SELECT gig_key AS gigKey, kind, due_at AS dueAt, source, evidence
    FROM (
      SELECT *, row_number() OVER (PARTITION BY gig_key, kind ORDER BY observed_at DESC, source, evidence DESC) AS rank
      FROM application_deadlines
    ) d WHERE rank = 1 AND NOT (kind = 'reply' AND source = 'mail' AND EXISTS (
      SELECT 1 FROM inbox_followups message JOIN inbox_followups sent USING (mailbox, thread_id)
      WHERE CASE WHEN json_valid(d.evidence) THEN json_extract(d.evidence, '$[0]') END = message.mailbox
        AND CASE WHEN json_valid(d.evidence) THEN json_extract(d.evidence, '$[1]') END = message.message_id
        AND sent.kind = 'sent' AND sent.received_at > message.received_at
    ))`).all() as unknown as (Omit<Deadline, "observedAt"> & { gigKey: string })[];
  const items: ApplicationDueItem[] = [];
  const hasAction = new Set<string>();
  const briefed = new Set<string>();
  for (const request of listAssessmentRequests({ db, policy: opts.policy, timezone: opts.timezone })) {
    const { gigKey, stage, company, source, evidence, briefing, verdict } = request;
    if (request.status === "ignored" || stage === "withdrawn" || stage === "rejected" || stage === "expired") continue;
    // A recorded decline (set_application_stage) or a sent reply settles the request.
    if (request.decision === "declined" || request.replyState === "sent") continue;
    const title = request.title ?? briefing.format ?? "Assessment request";
    items.push({
      gigKey, title, company, stage, source, evidence, briefing, kind: "assessment",
      // With no policy set every verdict is "ask"; the list then shows the invite as before.
      ...(opts.policy ? { verdict } : {}),
      requestId: assessmentRequestId(source, request.key), at: briefing.deadline, quiet: false,
      ...(opts.policy && request.draft ? { assessmentReply: {
        draft: request.draft, state: request.replyState, decision: request.decision,
        canSend: Boolean(request.threadId && request.messageId && request.sender && request.mailSourceId && request.mailAccount && !request.replyState),
      } } : {}),
    });
    if (gigKey) {
      hasAction.add(gigKey);
      if (briefing.deadline) briefed.add(JSON.stringify([gigKey, source, briefing.deadline]));
    }
  }
  const threads = db.prepare(`
    SELECT tracker_id AS trackerId, thread_id AS threadId, gig_key AS gigKey, counterpart, company,
      url, last_message_at AS at
    FROM board_message_threads WHERE direction = 'inbound'
  `).all() as unknown as {
    trackerId: string; threadId: string; gigKey: string | null; counterpart: string;
    company: string | null; url: string; at: string;
  }[];
  for (const thread of threads) {
    const app = thread.gigKey ? applications.get(thread.gigKey) : undefined;
    items.push({
      gigKey: thread.gigKey, title: app?.title ?? thread.counterpart, company: thread.company,
      stage: app?.stage ?? null, kind: "needs-reply", at: thread.at, source: "tracker",
      evidence: thread.url, quiet: false, requestId: JSON.stringify(["board-thread", thread.trackerId, thread.threadId]),
    });
    if (thread.gigKey) hasAction.add(thread.gigKey);
  }
  for (const deadline of deadlines) {
    if (deadline.kind === "assessment" && briefed.has(JSON.stringify([deadline.gigKey, deadline.source, deadline.dueAt]))) continue;
    const app = applications.get(deadline.gigKey);
    if (!app || (deadline.kind === "scheduled" && Date.parse(deadline.dueAt) < now)) continue;
    const { gigKey, title, company, stage } = app;
    const { kind, dueAt: at, source, evidence } = deadline;
    items.push({ gigKey, title, company, stage, kind, at, source, evidence, quiet: false });
    hasAction.add(gigKey);
  }
  for (const { gigKey, title, company, stage, lastMovementAt, needsReply } of applications.values()) {
    if (hasAction.has(gigKey)) continue;
    const nudgeDays = rules.nudgeAfterDays ?? defaults.nudgeAfterDays;
    const nudgeAt = Date.parse(lastMovementAt) + nudgeDays * DAY;
    items.push({
      gigKey, title, company, stage, kind: needsReply ? "needs-reply" : "waiting",
      at: needsReply || !nudgeDays ? lastMovementAt : new Date(nudgeAt).toISOString(),
      quiet: !needsReply && nudgeDays > 0 && nudgeAt <= now,
    });
  }
  for (const item of listNetworkingFollowUps({ db })) {
    items.push({
      gigKey: item.gigKey, title: item.title, company: null, stage: null,
      kind: "networking-follow-up", at: item.followUpAt, quiet: false,
      requestId: `networking:${item.id}`, url: item.url ?? undefined, platform: item.platform,
    });
  }
  for (const action of listOpenReviewActions({ db })) {
    items.push({
      gigKey: null, title: action.title, company: null, stage: null, kind: "weekly-review",
      at: action.createdAt, quiet: false, url: action.url, reviewAction: action,
      requestId: `weekly-review:${action.id}`,
    });
  }
  return items.sort((a, b) => (a.at ?? "~").localeCompare(b.at ?? "~") || (a.gigKey ?? "").localeCompare(b.gigKey ?? "") || a.kind.localeCompare(b.kind));
}

export function applyApplicationDueRules(rules: DueRules, now: number, opts: DbOption = {}): void {
  const db = opts.db ?? getDb();
  withTransaction(db, () => {
    const waiting = new Set(listApplicationDue(rules, now, { db })
      .filter((item) => item.kind === "waiting").map((item) => item.gigKey));
    const ghostDays = rules.ghostAfterDays ?? defaults.ghostAfterDays;
    const expiredSince = db.prepare(`SELECT 1 FROM application_stage_history
      WHERE gig_key = ? AND kind = 'stage' AND to_stage = 'expired' AND at >= ?`);
    for (const app of activeApplications({ db })) {
      if (app.stage === "offer") continue;
      const closedAt = app.unavailableSince ?? app.postingClosedAt;
      // One closure closes the application once: when another writer has
      // moved it back since, that later word stands (no daily flip-flop).
      if ((rules.closeWhenPostingCloses ?? defaults.closeWhenPostingCloses) && closedAt && closedAt <= new Date(now).toISOString()
        && !expiredSince.get(app.gigKey, closedAt)) {
        setApplicationStage(app.gigKey, "expired", { source: "scan", at: closedAt, evidence: "Posting closed" }, { db });
      } else if (waiting.has(app.gigKey) && app.stage !== "ghosted" && ghostDays > 0 && Date.parse(app.lastMovementAt) + ghostDays * DAY <= now) {
        setApplicationStage(app.gigKey, "ghosted", { source: "automation", at: new Date(now).toISOString(), evidence: "No recent movement" }, { db });
      }
    }
  });
}
