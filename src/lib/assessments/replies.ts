import { blockedReply } from "../forensics/screen.js";
// Sending the drafted reply to a declined assessment invite (PANT-1966).
// Gated exactly like a scheduling reply: the reply approval policy
// (`Config.schedulingPolicy`) and the kill switch decide, the owner approves
// the exact draft on Today ("on-approval"), and "auto" sends only to listed
// senders or at listed stages. Replies go back in the invite's own Gmail
// thread; an IMAP invite keeps its draft for the owner to send by hand.
import { loadConfig } from "../config/load.js";
import { readDailyConfig } from "../daily/settings.js";
import { recordApplicationEvent, setApplicationStage } from "../store/applications.js";
import { assessmentRequestId, listAssessmentRequests, type AssessmentRequestRow } from "../store/assessments.js";
import { getDb, withTransaction } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import type { Config } from "../types.js";
import { replyHold, shouldResume, wasRefused, type OutreachRow, type OutreachState } from "../outreach/approval.js";
import { approvalOn, approvalStill } from "../outreach/marker.js";
import { replyApproval, sendReleased, type ReplyOutcome } from "../outreach/reply.js";
import { mailboxAddress } from "../outbound/recipient.js";
import { prepareGmailDelivery, readGmailSchedulingThread, type GmailReplyTarget } from "../scheduling/gmail.js";

/** `resume` goes on with a reply that was put up for approval before, also when the conversation changed since. */
export type AssessmentSendIntent = { mode: "on-approval"; approvedDraft: string; resume?: boolean } | { mode: "auto" };
export type AssessmentSendResult = "sent" | "unavailable" | "draft-changed" | "policy" | "answered" | "check-send" | "not-released" | "held" | "dropped" | OutreachState;

export interface AssessmentReplyOptions extends DbOption {
  getConfig?: () => Config;
  readThread?: typeof readGmailSchedulingThread;
  prepareDelivery?: typeof prepareGmailDelivery;
}

function findRequest(requestId: string, config: Config, opts: DbOption): AssessmentRequestRow | undefined {
  const { timezone } = readDailyConfig(config);
  return listAssessmentRequests({ db: opts.db, policy: config.assessmentPolicy, timezone })
    .find((row) => assessmentRequestId(row.source, row.key) === requestId);
}

/** Undefined also when the sender is not exactly one address: nobody can say who would get the reply. */
function target(request: AssessmentRequestRow): GmailReplyTarget | undefined {
  const { mailAccount, threadId, messageId, sender, receivedAt, draft } = request;
  if (request.source !== "mail" || !mailAccount || !threadId || !messageId || !sender || receivedAt === null || !draft || !mailboxAddress(sender)) return undefined;
  return { account: mailAccount, threadId, messageId, sender, receivedAt, draft };
}

/** Whether the reply approval policy lets this reply go now. */
function policyAllows(config: Config, intent: AssessmentSendIntent, request: AssessmentRequestRow, sourceId: string): boolean {
  if (config.autoFire?.killSwitch || !config.sources.some((s) => s.id === sourceId && s.enabled && s.kind === "gmail-digest")) return false;
  const policy = config.schedulingPolicy;
  if (intent.mode === "on-approval") return policy?.mode !== "manual";
  if (policy?.mode !== "auto") return false;
  const sender = request.sender ? mailboxAddress(request.sender) : undefined;
  return Boolean((sender && policy.autoSenders?.some((value) => value.toLowerCase() === sender)) ||
    (request.stage && policy.autoStages?.includes(request.stage)));
}

const WHERE = "source = ? AND request_key = ?";

/**
 * Sends the drafted reply for one declined invite. Returns why it did not
 * send otherwise: "unavailable" (no draft, no Gmail thread, already handled),
 * "draft-changed" (the approved text is no longer the draft), "policy",
 * "answered" (the owner already replied in the thread) or "check-send" (the
 * provider call failed after the claim; never resent automatically). While
 * outreach approval is on (PANT-3743) it returns the state of the owner's
 * request until that is approved, and "not-released" when Votum refused.
 * "held" and "dropped": it was put up for approval before that was switched
 * off, and the owner has not let it go, or never will. Throws when it can't
 * tell whether approval is on.
 */
export async function sendAssessmentReply(requestId: string, intent: AssessmentSendIntent,
  opts: AssessmentReplyOptions = {}): Promise<AssessmentSendResult> {
  const db = opts.db ?? getDb();
  const config = opts.getConfig ?? loadConfig;
  const request = findRequest(requestId, config(), { db });
  if (!request || request.verdict.verdict !== "decline" || request.replyState || request.decision === "declined") return "unavailable";
  const to = target(request);
  if (!to || !request.mailSourceId) return "unavailable";
  if (intent.mode === "on-approval" && intent.approvedDraft !== to.draft) return "draft-changed";
  const sourceId = request.mailSourceId;
  const source = config().sources.find((s) => s.id === sourceId && s.enabled && s.kind === "gmail-digest");
  if (!source) return "unavailable";
  const needsOwner = approvalOn(config(), { db });
  const hold = () => replyHold(needsOwner, "assessment", requestId, { db });
  const allowed = (claimed = false) => {
    if (blockedReply({ db }, to.sender, request.gigKey, to)) return false;
    const latest = config();
    if (!approvalStill(needsOwner, latest, { db }) || hold()) return false;
    const current = findRequest(requestId, latest, { db });
    return Boolean(current && current.draft === to.draft && current.replyState === (claimed ? "sending" : null) && policyAllows(latest, intent, current, sourceId));
  };
  const held = hold();
  if (held) return held;
  if (!allowed()) return "policy";
  if (needsOwner && intent.mode === "auto" && wasRefused("assessment", requestId, to.draft!, { db })) return "refused";

  const signal = AbortSignal.timeout(needsOwner ? 90_000 : 25_000);
  const readThread = () => (opts.readThread ?? readGmailSchedulingThread)(source, to, signal, ...(needsOwner ? [true] as const : []));
  const markAnswered = () => {
    db.prepare(`UPDATE assessment_requests SET reply_state = 'answered' WHERE ${WHERE} AND reply_state IS NULL`)
      .run(request.source, request.key);
    return "answered" as const;
  };
  let thread = await readThread();
  if (thread.replied) return markAnswered();
  let approval: OutreachRow | undefined;
  if (needsOwner) {
    approval = await replyApproval(config(), {
      source: "assessment", ref: requestId, mode: intent.mode,
      why: `${mailboxAddress(to.sender) ?? "Somebody"} sent an assessment that your rules decline. This is the reply GigRadar drafted.`,
    }, to, thread, { db, again: intent.mode === "on-approval" && !intent.resume });
    if (approval.state !== "approved") return approval.state;
  }
  const deliver = await (opts.prepareDelivery ?? prepareGmailDelivery)(source, to, thread.original, signal, config().outbound?.asciiOnlyDomains);
  if (approval) {
    thread = await readThread();
    if (thread.replied) return markAnswered();
  }
  const attemptedAt = new Date().toISOString();
  const claimed = withTransaction(db, () => {
    if (!allowed()) return false;
    return db.prepare(`UPDATE assessment_requests SET reply_state = 'sending', reply_draft = ?, reply_attempted_at = ?
      WHERE ${WHERE} AND reply_state IS NULL`).run(to.draft, attemptedAt, request.source, request.key).changes > 0;
  });
  if (!claimed) return "unavailable";

  let outcome: ReplyOutcome;
  try {
    outcome = approval
      ? await sendReleased(config, approval, to, thread, deliver, () => allowed(true), { db })
      : { result: "sent", reference: await deliver() };
  } catch {
    outcome = { result: "check-send" };
  }
  if (outcome.result !== "sent") {
    db.prepare(`UPDATE assessment_requests SET reply_state = ? WHERE ${WHERE}`)
      .run(outcome.result === "check-send" ? "check-send" : null, request.source, request.key);
    return outcome.result;
  }
  const deliveryRef = outcome.reference;
  const reply = request.verdict.reply;
  withTransaction(db, () => {
    db.prepare(`UPDATE assessment_requests SET reply_state = 'sent', delivery_ref = ?,
      decision = CASE WHEN ? = 'weekday' THEN decision ELSE 'declined' END,
      decided_at = CASE WHEN ? = 'weekday' THEN decided_at ELSE ? END
      WHERE ${WHERE}`).run(deliveryRef, reply ?? null, reply ?? null, attemptedAt, request.source, request.key);
    if (!request.gigKey) return;
    const meta = { source: "manual" as const, evidence: `assessment reply ${deliveryRef}`, at: attemptedAt };
    try {
      if (reply === "withdraw") setApplicationStage(request.gigKey, "withdrawn", meta, { db });
      else recordApplicationEvent(request.gigKey, reply === "weekday" ? "asked for a weekday assessment window" : "declined assessment", meta, { db });
    } catch {
      // No application recorded for this gig: the reply itself is still recorded on the request.
    }
  });
  return "sent";
}

/**
 * The scheduler's pass: a send left in "sending" for over two minutes is
 * marked "check-send" (never resent), then, under the "auto" reply policy,
 * each declined invite's reply is offered to `sendAssessmentReply`, which
 * still checks the listed senders or stages.
 */
export async function runAssessmentReplies(config: Config, opts: AssessmentReplyOptions = {}, now = Date.now()): Promise<void> {
  const db = opts.db ?? getDb();
  db.prepare("UPDATE assessment_requests SET reply_state = 'check-send' WHERE reply_state = 'sending' AND reply_attempted_at < ?")
    .run(new Date(now - 120_000).toISOString());
  if (config.autoFire?.killSwitch) return;
  let needsOwner: boolean;
  try {
    needsOwner = approvalOn(config, { db });
  } catch (e) {
    console.warn(`assessment replies: ${e instanceof Error ? e.message : e}`);
    return;
  }
  const auto = config.schedulingPolicy?.mode === "auto";
  const { timezone } = readDailyConfig(config);
  for (const request of listAssessmentRequests({ db, policy: config.assessmentPolicy, timezone })) {
    if (request.verdict.verdict !== "decline" || request.replyState || request.decision === "declined" || !target(request)) continue;
    const id = assessmentRequestId(request.source, request.key);
    const resume = needsOwner && request.draft && shouldResume("assessment", id, { db });
    if (!resume && !auto) continue;
    try {
      await sendAssessmentReply(id, resume ? { mode: "on-approval", approvedDraft: request.draft!, resume: true } : { mode: "auto" }, { getConfig: () => config, ...opts, db });
    } catch {
      // A read or consent failure leaves the draft on Today for the owner.
    }
  }
}
