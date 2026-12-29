import { recruiterScreen } from "../forensics/recruiter.js";
import { capEmployer, detectApplicationCapEmail } from "../inbox/cap-detect.js";
import { freezeCompany } from "./company-policies.js";
import { raiseIssue } from "../notify/issues.js";
import { finishSchedulingThread, isSchedulingRequest, recordSchedulingRequest } from "../scheduling/requests.js";
import { reconcileCalendarInviteSync, recordUnscheduledCallPlaceholderSync } from "../scheduling/calendar-placeholders.js";
import { extractAssessment } from "../assessments/briefing.js";
import { hasEarlyStage, saveAssessmentRequest } from "./assessments.js";
import { extractDeadlines } from "../inbox/deadlines.js";
import { saveApplicationDeadline } from "./application-due.js";
import { recordNetworkingMail } from "../inbox/networking.js";
import { recordDebriefMail } from "../episodes/mail.js";
import { extractInboxLead } from "../inbox/leads.js";
import type { Gig as LeadGig } from "../types.js";
import { appliedMailCandidates, classifyMailOutcome, isBulkMail, isNoReplyBroadcast, matchMailOutcome, senderDomain, type MailOutcome } from "../inbox/outcomes.js";
import { recordUndatedApplication } from "./application-stages.js";
import { recordApplication, setApplicationStage } from "./applications.js";
import { classifyInboxMessage, currentMessageBody, currentMessageText, type InboxMessage } from "../inbox/classify.js";
import { classifyReceipt } from "../inbox/receipts.js";
import { inviteFromMail, parseCalendarInvite } from "../inbox/interview-invite.js";
import { ingestInvite } from "../apply/interview-rounds.js";
import { closeApplyItemsForRecordedSubmission } from "./apply-queue.js";
import { getDb, withTransaction } from "./db.js";
import { projectMailOutcomes } from "./unified-inbox.js";
import { listGigs, setOutcome, setStatus, type DbOption } from "./gigs.js";
import { toScamAlertSummary, verifyCounterpartySync } from "../forensics/counterparty-vet.js";
import type { ScamAlertSummary } from "../types.js";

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

/**
 * Where a thread opens. A Gmail thread has a web link. A thread read over
 * IMAP (#294) is named by a Message-ID (`<...>`) or by the sweep's own
 * `imap-` id and has none, so it gets a `mail:` reference that is unique
 * but not a link (`isMailLink()`).
 */
export function mailThreadUrl(mailbox: string, threadId: string): string {
  return /^(?:<|imap-)/.test(threadId)
    ? `mail:${mailbox}/${threadId}`
    : `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(mailbox)}#all/${encodeURIComponent(threadId)}`;
}

/** True when `mailThreadUrl()` gave a page that can be opened. */
export const isMailLink = (url: string): boolean => url.startsWith("https://");

export function linkedInboxMessageIds(mailbox: string, opts: DbOption = {}): Set<string> {
  const db = opts.db ?? getDb();
  const rows = db.prepare(`
    SELECT message_id FROM inbox_followups
    WHERE mailbox = ? AND (kind = 'sent' OR (closure_checked = 1 AND sweep_checked = 1 AND assessment_checked = 1 AND mail_outcome IS NOT NULL
      AND (gig_key IS NOT NULL OR (mail_outcome = 'other' AND kind = 'pitch-or-scam'))))
  `).all(mailbox) as { message_id: string }[];
  return new Set(rows.map((row) => row.message_id));
}

export function recordInboxMessages(mailbox: string, messages: InboxMessage[], opts: DbOption = {}, sourceId?: string): void {
  if (messages.length === 0) return;
  const screen = recruiterScreen(opts);
  const db = opts.db ?? getDb();
  recordNetworkingMail(mailbox, messages, (threadId) => mailThreadUrl(mailbox, threadId), { db });
  // Interview debriefs become episodes for the consolidation queue (PANT-2180).
  recordDebriefMail(mailbox, messages, { db });
  withTransaction(db, () => {
    const gigs = listGigs({}, { db });
    const applied = gigs.filter(gig => gig.status === "applied");
    const pendingReview = db.prepare("SELECT 1 FROM inbox_followups WHERE mailbox=? AND message_id=? AND candidate_gig_keys IS NOT NULL");
    const saveCandidates = db.prepare("UPDATE inbox_followups SET candidate_gig_keys=? WHERE mailbox=? AND message_id=? AND gig_key IS NULL");
    const gigsByKey = new Map(gigs.map((gig) => [gig.key, gig]));
    const threadGigs = db.prepare(`
      SELECT DISTINCT gig_key FROM inbox_followups
      WHERE mailbox = ? AND thread_id = ? AND gig_key IS NOT NULL
    `);
    const trustedThreadSender = db.prepare(`
      SELECT 1 FROM inbox_followups WHERE mailbox = ? AND thread_id = ? AND gig_key = ? AND sender_domain = ? LIMIT 1
    `);
    const save = db.prepare(`
      INSERT INTO inbox_followups
        (mailbox, message_id, thread_id, subject, received_at, kind, action, gig_key, mail_outcome, sender_domain)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(mailbox, message_id) DO UPDATE SET
        gig_key = excluded.gig_key, subject = excluded.subject, kind = excluded.kind,
        action = excluded.action, mail_outcome = excluded.mail_outcome, sender_domain = excluded.sender_domain
      WHERE inbox_followups.mail_outcome IS NULL
        OR (excluded.mail_outcome = 'closed' AND inbox_followups.mail_outcome <> 'closed'
          AND excluded.gig_key IS NOT NULL AND inbox_followups.gig_key = excluded.gig_key)
        OR (inbox_followups.gig_key IS NULL AND excluded.gig_key IS NOT NULL)
        OR (inbox_followups.gig_key IS NULL AND excluded.gig_key IS NULL
          AND inbox_followups.mail_outcome IN ('interview', 'assessment') AND excluded.mail_outcome NOT IN ('interview', 'assessment'))
    `);
    const saveReceipt = db.prepare("UPDATE inbox_followups SET receipt = ? WHERE mailbox = ? AND message_id = ?");
    const saveScamAlert = db.prepare("UPDATE inbox_followups SET scam_alert_json = ? WHERE mailbox = ? AND message_id = ?");
    const markChecked = db.prepare("UPDATE inbox_followups SET assessment_checked = 1, closure_checked = 1 WHERE mailbox = ? AND message_id = ?");
    const saveSent = db.prepare(`
      INSERT INTO inbox_followups (mailbox, message_id, thread_id, received_at, kind)
      VALUES (?, ?, ?, ?, 'sent') ON CONFLICT(mailbox, message_id) DO NOTHING
    `);
    const saveSweepFields = db.prepare(`
      UPDATE inbox_followups SET sender = ?, sweep_checked = 1, lead = ?, lead_state = ?
      WHERE mailbox = ? AND message_id = ? AND sweep_checked = 0
    `);
    const newerDecision = db.prepare(`
      SELECT 1 FROM inbox_followups
      WHERE gig_key = ? AND mail_outcome IN ('closed', 'rejection', 'interview', 'offer')
        AND (received_at, mail_outcome = 'rejection', message_id, mailbox) > (?, ?, ?, ?)
      LIMIT 1
    `);
    const application = db.prepare("SELECT 1 FROM applications WHERE gig_key = ?");
    const gigStatus = db.prepare(`
      SELECT g.status, g.outcome_source, g.outcome_reason, g.outcome_note, a.submitted_at, a.date_known, a.stage,
        (SELECT h.evidence FROM application_stage_history h WHERE h.gig_key = g.key AND h.kind = 'stage' ORDER BY h.id DESC LIMIT 1) AS stage_evidence,
        (SELECT h.learned_from FROM application_stage_history h WHERE h.gig_key = g.key AND h.kind = 'stage' ORDER BY h.id DESC LIMIT 1) AS stage_source
      FROM gigs g LEFT JOIN applications a ON a.gig_key = g.key WHERE g.key = ?
    `);

    for (const message of [...messages].sort((a, b) => a.receivedAt - b.receivedAt)) {
      if (message.sent) {
        saveSent.run(mailbox, message.id, message.threadId, message.receivedAt);
        finishSchedulingThread(mailbox, message.threadId, message.receivedAt, { db });
        continue;
      }
      // Do not let a later change in the set of open gigs break a tie on replay.
      if (pendingReview.get(mailbox, message.id) || isNoReplyBroadcast(message)) continue;
      const classification = classifyInboxMessage(message);
      const classifiedOutcome = classifyMailOutcome(message);
      const domain = senderDomain(message.sender);
      const text = currentMessageText(message);
      const terminal = classifiedOutcome === "rejection" || classifiedOutcome === "closed";
      const assessmentContext = { mail: true, relativeTo: message.receivedAt, domains: [...(message.assessmentDomains ?? []), ...(domain ? [domain] : [])] };
      // A newsletter that talks about assessments is not one for the owner (#556).
      const request = terminal || isBulkMail(message) ? undefined : extractAssessment(text, assessmentContext);
      const deadlines = terminal ? [] : extractDeadlines(text, message.receivedAt)
        .filter(deadline => deadline.kind !== "assessment" || request);
      const outcome = classifiedOutcome === "other" && request ? "assessment" : classifiedOutcome;
      const at = new Date(message.receivedAt).toISOString();
      let gig: Gig | undefined;
      if (outcome !== "other") {
        gig = matchMailOutcome(message, gigs);
      } else if (classification.kind === "waiting-on-me" || deadlines.length > 0 || request) {
        gig = deadlines.length > 0 || request ? matchMailOutcome(message, gigs) : matchGig(message, gigs);
      }
      if (!gig && (outcome !== "other" || classification.kind === "waiting-on-me" || deadlines.length > 0 || request)) {
        const thread = threadGigs.all(mailbox, message.threadId) as { gig_key: string }[];
        const [priorMatch] = thread;
        if (priorMatch && thread.length === 1) {
          const prior = gigsByKey.get(priorMatch.gig_key);
          const senderMatches = prior && trustedThreadSender.get(mailbox, message.threadId, prior.key, domain ?? null);
          if (prior && ((outcome === "other" && deadlines.length === 0 && !request) || senderMatches)) {
            gig = prior;
          }
        }
      }
      let candidateKeys: string[] | undefined;
      if (!gig && outcome !== "other") {
        const candidates = appliedMailCandidates(message, applied);
        if (candidates.length === 1) gig = candidates[0];
        if (candidates.length > 1) candidateKeys = candidates.map(gig => gig.key).sort();
      }
      const label = screen(message.sender, currentMessageBody(message), gig?.company, gig?.key);
      if (label !== "likely-scam" && sourceId && !terminal && !message.calendar && isSchedulingRequest(text)) {
        recordSchedulingRequest({
          channel: "mail", account: mailbox, threadId: message.threadId, messageId: message.id,
          gigKey: gig?.key, sourceId, sender: message.sender, receivedAt: message.receivedAt, text,
        }, { db });
      }
      if (!terminal && !message.calendar) {
        recordUnscheduledCallPlaceholderSync({
          channel: "mail",
          threadId: message.threadId,
          messageId: message.id,
          sourceUrl: mailThreadUrl(mailbox, message.threadId),
          contactHandle: message.sender,
          subject: message.subject,
          text,
          gigKey: gig?.key,
          organization: gig?.company ?? undefined,
          receivedAt: message.receivedAt,
          mailingList: message.mailingList,
        }, { db });
      }
      const needsSubject = classification.kind === "waiting-on-me" || (outcome !== "other" && !gig);
      const saved = save.run(mailbox, message.id, message.threadId,
        needsSubject ? message.subject.slice(0, 250) : null,
        message.receivedAt, classification.kind, classification.action, gig?.key ?? null, outcome,
        outcome === "other" && deadlines.length === 0 && !request ? null : domain ?? null);
      if (candidateKeys) saveCandidates.run(JSON.stringify(candidateKeys), mailbox, message.id);
      db.prepare("UPDATE inbox_followups SET recruiter_label=? WHERE mailbox=? AND message_id=?").run(label, mailbox, message.id);
      const notice = saved.changes && detectApplicationCapEmail(message);
      if (notice) {
        const company = gig?.company || matchGig(message, gigs)?.company || capEmployer(message);
        const hold = company && freezeCompany(company, notice, JSON.stringify([mailbox, message.id]), message.receivedAt, { db });
        if (hold) {
          void raiseIssue({
            source: 'company-cap:' + hold.companyKey, severity: "warning", title: "Employer application limit",
            message: hold.companyName + " applications paused until " + hold.holdUntil,
          }, { db, now: at }).catch(error => console.error("Company limit warning failed", error));
        }
      }
      if (sourceId !== undefined) {
        const lead = label !== "likely-scam" && outcome === "other" ? extractInboxLead(message, sourceId) : undefined;
        saveSweepFields.run(classification.kind === "waiting-on-me" ? message.sender.slice(0, 250) : null,
          lead ? JSON.stringify(lead) : null, lead ? "pending" : null, mailbox, message.id);
      }
      // Interview rounds (#298): a calendar invite creates or updates its
      // round; an interview mail without one records an unscheduled round.
      // Only for a gig with an application on file, and only the first time
      // the message is recorded, so a re-read never undoes the owner's edits.
      const invite = message.calendar ? parseCalendarInvite(message.calendar, { exclude: [mailbox] }) : undefined;
      if (invite && invite.startsAt && !invite.cancelled) {
        reconcileCalendarInviteSync({
          uid: invite.uid ?? `mail-cal:${message.id}`,
          startsAt: invite.startsAt,
          summary: invite.summary ?? message.subject,
          organizer: message.sender,
          attendees: invite.people?.map((p) => p.email || p.name).filter((v): v is string => Boolean(v)),
          gigKey: gig?.key,
          threadId: message.threadId,
        }, { db });
      }
      if (saved.changes && (invite || outcome === "interview")) {
        let roundGig = gig;
        if (!roundGig && invite) {
          roundGig = matchGig({ ...message, subject: `${message.subject} ${invite.summary ?? ""}` }, gigs);
          const thread = threadGigs.all(mailbox, message.threadId) as { gig_key: string }[];
          if (!roundGig && thread.length === 1) roundGig = gigsByKey.get(thread[0]!.gig_key);
        }
        if (roundGig && application.get(roundGig.key)) {
          ingestInvite(roundGig.key, invite ?? inviteFromMail(message), {
            source: invite ? "calendar" : "mail", evidence: `mail:${message.id}`, stageSource: "mail",
            at: new Date(message.receivedAt).toISOString(), threadUid: `mail-thread:${message.threadId}`,
            // An interview mail's stage change is made below, under the mail sweep's own rules.
            followStage: outcome !== "interview",
          }, { db });
          if (invite?.startsAt && invite.link && !invite.cancelled) {
            finishSchedulingThread(mailbox, message.threadId, message.receivedAt, { db });
          }
        }
      }
      if (request) {
        const evidence = JSON.stringify([mailbox, message.id]);
        const earlyStage = hasEarlyStage(gig?.key, at, { db });
        const details = earlyStage ? extractAssessment(text, { ...assessmentContext, earlyStage }) ?? request : request;
        // A deadline-only update with no identifying details follows the mail thread.
        const deadlineOnly = details.deadline && !details.format && !details.platform && details.minutes === null
          && details.attemptLimit === null && !details.tests && !details.languages && !details.proctoring && !details.rules;
        const key = deadlineOnly ? JSON.stringify([mailbox, "thread", message.threadId]) : evidence;
        saveAssessmentRequest({
          source: "mail", key, gigKey: gig?.key, evidence, observedAt: at, details,
          mail: { sourceId, account: mailbox, threadId: message.threadId, messageId: message.id, sender: message.sender, receivedAt: message.receivedAt },
        }, { db });
      }
      try {
        const verification = verifyCounterpartySync(
          {
            sender: message.sender,
            subject: message.subject,
            body: message.body,
          },
          { db },
        );
        if (
          (verification.verdict === "caution" || verification.verdict === "high_risk") &&
          verification.userDisposition !== "dismissed"
        ) {
          saveScamAlert.run(JSON.stringify(toScamAlertSummary(verification)), mailbox, message.id);
        }
      } catch {
        // Scam alert checks must never crash an inbox sweep.
      }
      markChecked.run(mailbox, message.id);
      // Receipt filing (#295): the body is not kept, so whether this is only a receipt is decided now.
      saveReceipt.run(Number(classifyReceipt(message).receipt), mailbox, message.id);
      if (!gig) continue;
      const current = gigStatus.get(gig.key);
      const beforeSubmission = current?.date_known === 1 && typeof current.submitted_at === "string" && at < current.submitted_at;
      if (current?.submitted_at && !beforeSubmission && current.status !== "ignored") {
        for (const deadline of deadlines) {
          saveApplicationDeadline(gig.key, { ...deadline, source: "mail", evidence: JSON.stringify([mailbox, message.id]), observedAt: at }, { db });
        }
      }
      if (outcome === "other" || !saved.changes) continue;
      if (outcome === "confirmation" && !application.get(gig.key)) {
        recordApplication({
          gigKey: gig.key, channel: "mail", resumeUsed: null, answersUsed: null, confirmation: null,
          submittedAt: new Date(message.receivedAt).toISOString(),
          // The confirmation came to this mailbox, so that is the address it was sent from.
          sentFrom: mailbox,
        }, { db, allowInFlight: true, preserveGigStatus: true, learnedFrom: "mail", evidence: `mail:${message.id}` });
      } else if (outcome === "confirmation") {
        // PANT-3180: the employer's receipt is evidence the application went
        // out, so a row still parked as filled-but-unsent is closed with it.
        closeApplyItemsForRecordedSubmission(gig.key, {
          submittedAt: typeof current?.submitted_at === "string" ? current.submitted_at : at,
          evidence: `mail:${message.id}`,
        }, { db });
      }
      const scanExpiry = (current?.stage === "expired" && current.stage_source === "scan") ||
        (typeof current?.outcome_note === "string" && current.outcome_note.startsWith("Listing disappeared from "));
      if (current?.status === "ignored" || (current?.outcome_reason === "withdrawn" && !(scanExpiry && terminal))) continue;
      if (beforeSubmission) continue;

      if (outcome === "confirmation") {
        if (current?.status === "new" || current?.outcome_reason === "expired_unapplied") {
          setStatus(gig.key, "applied", { db });
          setOutcome(gig.key, null, null, { db });
        }
      } else if (!newerDecision.get(gig.key, message.receivedAt, Number(outcome === "rejection"), message.id, mailbox)) {
        const learned = { db, learnedFrom: "mail" as const, evidence: `mail:${message.id}`, at };
        if (outcome === "assessment" || outcome === "offer") {
          if (current?.stage && (outcome === "offer" || ["applied", "viewed", "assessment", "ghosted"].includes(String(current.stage)))) {
            setApplicationStage(gig.key, outcome, { source: "mail", evidence: learned.evidence, at }, { db });
          }
          continue;
        }
        if (outcome === "closed" && classification.kind === "closed") {
          // Legacy rows have no outcome_source. Require the original label in
          // history, or a reclassification of this exact message.
          if (current?.outcome_source === "manual") continue;
          if (current?.stage === "rejected") {
            const coarse = current.stage_source === "tracker" && /^not selected(?: \(|$)/i.test(String(current.stage_evidence));
            const sameMail = current.stage_source === "mail" && current.stage_evidence === learned.evidence;
            if ((!coarse && !sameMail) || db.prepare(
              "SELECT 1 FROM inbox_followups WHERE gig_key = ? AND mail_outcome = 'rejection' LIMIT 1",
            ).get(gig.key)) continue;
          }
          if (!current?.stage) recordUndatedApplication(db, gig.key, { source: "mail", evidence: learned.evidence, at });
          setStatus(gig.key, "archived", learned);
          setOutcome(gig.key, classification.reason, learned.evidence, learned);
          continue;
        }
        if (outcome === "rejection") {
          const meta = { source: "mail" as const, evidence: learned.evidence, at };
          if (!current?.stage) recordUndatedApplication(db, gig.key, meta);
          const change = setApplicationStage(gig.key, "rejected", meta, { db });
          // A tracker may already have recorded the stage. The explicit
          // decline still supersedes its coarse "not selected" evidence.
          if (!change.changed) setOutcome(gig.key, "rejected", learned.evidence, learned);
          continue;
        }
        setStatus(gig.key, "interview", learned);
        setOutcome(gig.key, null, null, learned);
      }
    }
  });
  // The unified inbox reads what the sweep decided above and changes none of it (PANT-3193).
  // A failure there must not fail the sweep; the next sweep projects again.
  try {
    projectMailOutcomes({ mailbox, messages }, { db });
  } catch (e) {
    console.warn(`unified inbox: mail projection failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export function listInboxFollowups(gigs: Gig[], includeUnlinked = true, opts: DbOption = {}) {
  const db = opts.db ?? getDb();
  const byKey = new Map(gigs.map((gig) => [gig.key, gig]));
  const rows = db.prepare(`
    SELECT f.mailbox, f.message_id, f.thread_id, f.subject, f.received_at, f.action, f.gig_key, f.sender, f.recruiter_label AS recruiterLabel
    FROM inbox_followups f
    WHERE f.kind = 'waiting-on-me' AND NOT EXISTS (
      SELECT 1 FROM inbox_followups later
      WHERE later.kind <> 'pitch-or-scam'
      AND ((later.mailbox = f.mailbox AND later.thread_id = f.thread_id)
        OR (later.gig_key = f.gig_key AND later.kind = 'decline'))
      AND (later.received_at, later.message_id) > (f.received_at, f.message_id)
    )
    ORDER BY f.received_at DESC, f.message_id DESC
  `).all() as { mailbox: string; message_id: string; thread_id: string; subject: string | null; received_at: number; action: string; recruiterLabel: string | null; gig_key: string | null; sender: string | null }[];

  return rows.flatMap((row) => {
    const gig = row.gig_key ? byKey.get(row.gig_key) : undefined;
    if ((row.gig_key && !gig) || (!row.gig_key && !includeUnlinked) || gig?.outcomeReason === "rejected" || (gig?.status === "archived" && gig.outcomeSource === "email")) return [];
    return [{
      subject: row.subject,
      sender: row.sender,
      receivedAt: new Date(row.received_at).toISOString(),
      action: row.action,
      recruiterLabel: row.recruiterLabel,
      gigKey: gig?.key ?? null,
      title: gig?.title ?? null,
      company: gig?.company ?? null,
      gmailUrl: mailThreadUrl(row.mailbox, row.thread_id),
    }];
  });
}

export function listMailOutcomeHistory(gigKey: string, opts: DbOption = {}) {
  const db = opts.db ?? getDb();
  return db.prepare(`
    SELECT message_id AS messageId, mail_outcome AS outcome, received_at AS receivedAt
    FROM inbox_followups WHERE gig_key = ? AND mail_outcome IN ('confirmation', 'closed', 'rejection', 'interview', 'assessment', 'offer')
    ORDER BY received_at, message_id, mailbox
  `).all(gigKey) as { messageId: string; outcome: MailOutcome; receivedAt: number }[];
}

export function listUnmatchedMailOutcomes(opts: DbOption = {}) {
  return listInboxOutcomes(opts, true).map(({ gigKey: _gigKey, ...item }) => item);
}

export function listInboxOutcomes(opts: DbOption = {}, unmatchedOnly = false) {
  const db = opts.db ?? getDb();
  const rows = db.prepare(`
    SELECT mailbox, message_id, thread_id, subject, mail_outcome, sender_domain, received_at, gig_key, candidate_gig_keys, scam_alert_json
    FROM inbox_followups WHERE (? = 0 OR gig_key IS NULL) AND mail_outcome IN ('confirmation', 'closed', 'rejection', 'interview', 'assessment', 'offer')
    ORDER BY received_at DESC, message_id DESC, mailbox
  `).all(Number(unmatchedOnly)) as {
    gig_key: string | null; mailbox: string; message_id: string; thread_id: string; subject: string | null;
    mail_outcome: MailOutcome; sender_domain: string | null; received_at: number; candidate_gig_keys: string | null; scam_alert_json: string | null;
  }[];
  return rows.map((row) => {
    const scamAlert = row.scam_alert_json ? (JSON.parse(row.scam_alert_json) as ScamAlertSummary) : undefined;
    return {
      id: JSON.stringify([row.mailbox, row.message_id]),
      subject: row.subject,
      outcome: row.mail_outcome,
      senderDomain: row.sender_domain,
      gigKey: row.gig_key,
      receivedAt: new Date(row.received_at).toISOString(),
      gmailUrl: mailThreadUrl(row.mailbox, row.thread_id),
      ...(row.candidate_gig_keys ? { candidateGigKeys: JSON.parse(row.candidate_gig_keys) as string[] } : {}),
      ...(scamAlert ? { scamAlert } : {}),
    };
  });
}


type LeadState = "pending" | "queued" | "filtered" | "duplicate";

export function listInboxLeads(opts: DbOption = {}, pendingOnly = false) {
  const db = opts.db ?? getDb();
  const rows = db.prepare(`
    SELECT mailbox, message_id, thread_id, received_at, lead, lead_state
    FROM inbox_followups WHERE lead IS NOT NULL AND (? = 0 OR lead_state = 'pending')
    ORDER BY received_at DESC, message_id DESC, mailbox
  `).all(Number(pendingOnly)) as {
    mailbox: string; message_id: string; thread_id: string; received_at: number; lead: string; lead_state: LeadState;
  }[];
  return rows.map((row) => ({
    mailbox: row.mailbox,
    messageId: row.message_id,
    receivedAt: new Date(row.received_at).toISOString(),
    gig: JSON.parse(row.lead) as LeadGig,
    state: row.lead_state,
    gmailUrl: mailThreadUrl(row.mailbox, row.thread_id),
  }));
}

export function isInboxLeadPending(lead: { mailbox: string; messageId: string }, opts: DbOption): boolean {
  const db = opts.db ?? getDb();
  return Boolean(db.prepare(`
    SELECT 1 FROM inbox_followups WHERE mailbox = ? AND message_id = ? AND lead_state = 'pending'
  `).get(lead.mailbox, lead.messageId));
}

export function finishInboxLead(
  lead: { mailbox: string; messageId: string },
  state: Exclude<LeadState, "pending">,
  opts: DbOption,
): boolean {
  const db = opts.db ?? getDb();
  return db.prepare(`
    UPDATE inbox_followups SET lead_state = ?
    WHERE mailbox = ? AND message_id = ? AND lead_state = 'pending'
  `).run(state, lead.mailbox, lead.messageId).changes > 0;
}

/** Historical replies include threads since answered. Exclude message content and mailbox identifiers. */
export function listDayMailEvents(start: string, end: string, opts: DbOption = {}) {
  const db = opts.db ?? getDb();
  return db.prepare(`SELECT gig_key AS gigKey, received_at AS receivedAt,
      CASE WHEN mail_outcome IN ('interview','closed','rejection') THEN mail_outcome ELSE 'reply' END AS outcome
    FROM inbox_followups WHERE received_at >= ? AND received_at < ? AND gig_key IS NOT NULL
      AND (mail_outcome IN ('interview','closed','rejection','assessment','offer')
        OR (kind='waiting-on-me' AND coalesce(mail_outcome,'') <> 'confirmation'))
    ORDER BY received_at, gig_key`).all(Date.parse(start), Date.parse(end)) as {
      gigKey: string; receivedAt: number; outcome: "interview" | "closed" | "rejection" | "reply";
    }[];
}
