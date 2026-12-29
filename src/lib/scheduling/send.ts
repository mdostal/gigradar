import { blockedReply } from "../forensics/screen.js";
import { readImapSchedulingReply } from "../inbox/imap-sweep.js";
import { loadConfig } from "../config/load.js";
import { getDb, withTransaction } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import type { Config } from "../types.js";
import { replyHold, shouldResume, wasRefused, type OutreachRow } from "../outreach/approval.js";
import { approvalOn, approvalStill } from "../outreach/marker.js";
import { replyApproval, sendReleased, type ReplyOutcome } from "../outreach/reply.js";
import { mailboxAddress } from "../outbound/recipient.js";
import { prepareGmailDelivery, readGmailSchedulingThread } from "./gmail.js";
import { getSchedulingRequest, hasSchedulingReply, listSchedulingRequests, markSchedulingAnswered, prepareSchedulingRequests } from "./requests.js";

/** `resume` goes on with a reply that was put up for approval before, also when the conversation changed since. */
type SendIntent = { mode: "on-approval"; approvedDraft: string; resume?: boolean } | { mode: "auto" };

interface Options extends DbOption {
  getConfig?: () => Config;
  readThread?: typeof readGmailSchedulingThread;
  prepareDelivery?: typeof prepareGmailDelivery;
}

export async function sendSchedulingReply(id: number, intent: SendIntent, opts: Options = {}) {
  const db = opts.db ?? getDb();
  const config = opts.getConfig ?? loadConfig;
  const request = getSchedulingRequest(id, { db });
  if (!request || request.state !== "drafted" || !request.draft || request.channel !== "mail") return "unavailable";
  // Without exactly one address nobody can say who would get the reply. The owner answers by hand.
  const sender = mailboxAddress(request.sender ?? "");
  if (!sender) return "unavailable";
  if (intent.mode === "on-approval" && intent.approvedDraft !== request.draft) return "draft-changed";
  const source = config().sources.find((s) => s.id === request.sourceId && s.enabled && s.kind === "gmail-digest");
  if (!source) return "unavailable";

  const needsOwner = approvalOn(config(), { db });
  const hold = () => replyHold(needsOwner, "scheduling", String(id), { db });
  const allowed = () => {
    if (blockedReply({ db }, sender, request.gigKey, request)) return false;
    const latest = config();
    if (!approvalStill(needsOwner, latest, { db }) || hold()) return false;
    if (latest.autoFire?.killSwitch || !latest.sources.some((s) => s.id === source.id && s.enabled && s.kind === source.kind)) return false;
    const policy = latest.schedulingPolicy;
    if (intent.mode === "on-approval") return policy?.mode !== "manual";
    if (policy?.mode !== "auto" || !request.gigKey) return false;
    const application = db.prepare("SELECT stage FROM applications WHERE gig_key = ?").get(request.gigKey);
    return Boolean(policy.autoSenders?.some((value) => value.toLowerCase() === sender) ||
      (typeof application?.stage === "string" && policy.autoStages?.includes(application.stage)));
  };
  const held = hold();
  if (held) return held;
  if (!allowed()) return "policy";
  if (needsOwner && intent.mode === "auto" && wasRefused("scheduling", String(id), request.draft, { db })) return "refused";

  const signal = AbortSignal.timeout(needsOwner ? 90_000 : 25_000);
  const readThread = () => (opts.readThread ?? readGmailSchedulingThread)(source, request, signal, ...(needsOwner ? [true] as const : []));
  const answered = (replied: boolean) => {
    if (!replied && !hasSchedulingReply(request, { db })) return false;
    markSchedulingAnswered(id, { db });
    return true;
  };
  let thread = await readThread();
  if (answered(thread.replied)) return "answered";
  let approval: OutreachRow | undefined;
  if (needsOwner) {
    approval = await replyApproval(config(), {
      source: "scheduling", ref: String(id), mode: intent.mode,
      why: `${sender} asked for a time to talk. This is the reply GigRadar drafted.`,
    }, request, thread, { db, again: intent.mode === "on-approval" && !intent.resume });
    if (approval.state !== "approved") return approval.state;
  }
  const deliver = await (opts.prepareDelivery ?? prepareGmailDelivery)(source, request, thread.original, signal, config().outbound?.asciiOnlyDomains);
  if (approval) {
    thread = await readThread();
    if (answered(thread.replied)) return "answered";
  }
  const attemptedAt = new Date().toISOString();
  const logId = withTransaction(db, () => {
    if (!allowed() || hasSchedulingReply(request, { db })) return;
    const claimed = db.prepare("UPDATE scheduling_requests SET state = 'sending' WHERE id = ? AND state = 'drafted' AND draft = ?")
      .run(id, request.draft);
    if (!claimed.changes) return;
    return db.prepare("INSERT INTO scheduling_send_log (request_id, attempted_at, mode, result) VALUES (?, ?, ?, 'sending')")
      .run(id, attemptedAt, intent.mode).lastInsertRowid;
  });
  if (logId === undefined) return "unavailable";

  let outcome: ReplyOutcome;
  try {
    outcome = approval
      ? await sendReleased(config, approval, request, thread, deliver, allowed, { db })
      : { result: "sent", reference: await deliver() };
  } catch {
    outcome = { result: "check-send" };
  }
  withTransaction(db, () => {
    if (outcome.result === "sent") {
      db.prepare("UPDATE scheduling_requests SET state = 'sent', delivery_ref = ? WHERE id = ?").run(outcome.reference, id);
    } else {
      db.prepare("UPDATE scheduling_requests SET state = ? WHERE id = ?").run(outcome.result === "check-send" ? "check-send" : "drafted", id);
    }
    db.prepare("UPDATE scheduling_send_log SET result = ? WHERE id = ?")
      .run(outcome.result === "not-released" ? `not-released: ${outcome.code}` : outcome.result, logId);
  });
  return outcome.result;
}

export async function runSchedulingReview(config: Config, opts: Options = {}, now = Date.now()) {
  const db = opts.db ?? getDb();
  // A process can exit after claiming a send. Keep that attempt visible and
  // never resend it automatically, even when the provider response was lost.
  const staleBefore = new Date(now - 120_000).toISOString();
  withTransaction(db, () => {
    db.prepare(`UPDATE scheduling_requests SET state = 'check-send'
      WHERE state = 'sending' AND id IN (
        SELECT request_id FROM scheduling_send_log WHERE result = 'sending' AND attempted_at < ?
      )`).run(staleBefore);
    db.prepare("UPDATE scheduling_send_log SET result = 'check-send' WHERE result = 'sending' AND attempted_at < ?")
      .run(staleBefore);
  });
  const checkedMail = new Set<number>();
  for (const request of listSchedulingRequests(opts)) {
    if (request.channel !== "mail" || request.state === "sending") continue;
    const source = config.sources.find((s) => s.id === request.sourceId && s.enabled);
    if (!source) continue;
    try {
      const replied = source.kind === "gmail-digest"
        ? (await (opts.readThread ?? readGmailSchedulingThread)(source, request, AbortSignal.timeout(15_000))).replied
        : source.kind === "imap-mailbox" ? await readImapSchedulingReply(source, request) : undefined;
      if (replied !== undefined) checkedMail.add(request.id);
      if (replied) markSchedulingAnswered(request.id, opts);
    } catch {
      // Leave this request visible for review. Sending independently requires a fresh thread read.
    }
  }
  prepareSchedulingRequests(config, opts, now, checkedMail);
  if (config.autoFire?.killSwitch) return;
  let needsOwner: boolean;
  try {
    needsOwner = approvalOn(config, { db });
  } catch (e) {
    console.warn(`scheduling replies: ${e instanceof Error ? e.message : e}`);
    return;
  }
  const auto = config.schedulingPolicy?.mode === "auto";
  for (const request of listSchedulingRequests(opts)) {
    // Votum's answer comes later than the approval on Today, so the review sends what the owner approved meanwhile.
    const resume = needsOwner && request.draft && shouldResume("scheduling", String(request.id), opts);
    if (!resume && !auto) continue;
    try {
      await sendSchedulingReply(request.id, resume ? { mode: "on-approval", approvedDraft: request.draft!, resume: true } : { mode: "auto" }, opts);
    } catch {
      // A read or send-consent failure leaves the draft available to the applicant.
    }
  }
}
