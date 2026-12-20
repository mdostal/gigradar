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
import { mailboxAddress, prepareGmailDelivery, readGmailSchedulingThread, type GmailReplyTarget } from "../scheduling/gmail.js";

export type AssessmentSendIntent = { mode: "on-approval"; approvedDraft: string } | { mode: "auto" };
export type AssessmentSendResult = "sent" | "unavailable" | "draft-changed" | "policy" | "answered" | "check-send";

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

function target(request: AssessmentRequestRow): GmailReplyTarget | undefined {
  const { mailAccount, threadId, messageId, sender, receivedAt, draft } = request;
  if (request.source !== "mail" || !mailAccount || !threadId || !messageId || !sender || receivedAt === null || !draft) return undefined;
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
 * provider call failed after the claim; never resent automatically).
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
  const allowed = () => {
    if (blockedReply({ db }, request.sender ?? "", request.gigKey, to)) return false;
    const latest = config();
    const current = findRequest(requestId, latest, { db });
    return Boolean(current && current.draft === to.draft && !current.replyState && policyAllows(latest, intent, current, sourceId));
  };
  if (!allowed()) return "policy";

  const signal = AbortSignal.timeout(25_000);
  const thread = await (opts.readThread ?? readGmailSchedulingThread)(source, to, signal);
  if (thread.replied) {
    db.prepare(`UPDATE assessment_requests SET reply_state = 'answered' WHERE ${WHERE} AND reply_state IS NULL`)
      .run(request.source, request.key);
    return "answered";
  }
  const deliver = await (opts.prepareDelivery ?? prepareGmailDelivery)(source, to, thread.original, signal, config().outbound?.asciiOnlyDomains);
  const attemptedAt = new Date().toISOString();
  const claimed = withTransaction(db, () => {
    if (!allowed()) return false;
    return db.prepare(`UPDATE assessment_requests SET reply_state = 'sending', reply_draft = ?, reply_attempted_at = ?
      WHERE ${WHERE} AND reply_state IS NULL`).run(to.draft, attemptedAt, request.source, request.key).changes > 0;
  });
  if (!claimed) return "unavailable";

  let deliveryRef: string;
  try {
    deliveryRef = await deliver();
  } catch {
    db.prepare(`UPDATE assessment_requests SET reply_state = 'check-send' WHERE ${WHERE}`).run(request.source, request.key);
    return "check-send";
  }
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
  if (config.schedulingPolicy?.mode !== "auto" || config.autoFire?.killSwitch) return;
  const { timezone } = readDailyConfig(config);
  for (const request of listAssessmentRequests({ db, policy: config.assessmentPolicy, timezone })) {
    if (request.verdict.verdict !== "decline" || request.replyState || request.decision === "declined" || !target(request)) continue;
    try {
      await sendAssessmentReply(assessmentRequestId(request.source, request.key), { mode: "auto" }, { getConfig: () => config, ...opts, db });
    } catch {
      // A read or consent failure leaves the draft on Today for the owner.
    }
  }
}
