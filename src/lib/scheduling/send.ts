import { blockedReply } from "../forensics/screen.js";
import { readImapSchedulingReply } from "../inbox/imap-sweep.js";
import { loadConfig } from "../config/load.js";
import { getDb, withTransaction } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import type { Config } from "../types.js";
import { mailboxAddress, prepareGmailDelivery, readGmailSchedulingThread } from "./gmail.js";
import { getSchedulingRequest, hasSchedulingReply, listSchedulingRequests, markSchedulingAnswered, prepareSchedulingRequests } from "./requests.js";

type SendIntent = { mode: "on-approval"; approvedDraft: string } | { mode: "auto" };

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
  if (intent.mode === "on-approval" && intent.approvedDraft !== request.draft) return "draft-changed";
  const source = config().sources.find((s) => s.id === request.sourceId && s.enabled && s.kind === "gmail-digest");
  if (!source) return "unavailable";

  const allowed = () => {
    if (blockedReply({ db }, request.sender ?? "", request.gigKey, request)) return false;
    const latest = config();
    if (latest.autoFire?.killSwitch || !latest.sources.some((s) => s.id === source.id && s.enabled && s.kind === source.kind)) return false;
    const policy = latest.schedulingPolicy;
    if (intent.mode === "on-approval") return policy?.mode !== "manual";
    if (policy?.mode !== "auto" || !request.gigKey) return false;
    const application = db.prepare("SELECT stage FROM applications WHERE gig_key = ?").get(request.gigKey);
    const sender = mailboxAddress(request.sender);
    return Boolean((sender && policy.autoSenders?.some((value) => value.toLowerCase() === sender)) ||
      (typeof application?.stage === "string" && policy.autoStages?.includes(application.stage)));
  };
  if (!allowed()) return "policy";

  const signal = AbortSignal.timeout(25_000);
  const thread = await (opts.readThread ?? readGmailSchedulingThread)(source, request, signal);
  if (thread.replied || hasSchedulingReply(request, { db })) {
    markSchedulingAnswered(id, { db });
    return "answered";
  }
  const deliver = await (opts.prepareDelivery ?? prepareGmailDelivery)(source, request, thread.original, signal, config().outbound?.asciiOnlyDomains);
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

  let deliveryRef: string;
  try {
    deliveryRef = await deliver();
  } catch {
    withTransaction(db, () => {
      db.prepare("UPDATE scheduling_requests SET state = 'check-send' WHERE id = ?").run(id);
      db.prepare("UPDATE scheduling_send_log SET result = 'check-send' WHERE id = ?").run(logId);
    });
    return "check-send";
  }
  withTransaction(db, () => {
    db.prepare("UPDATE scheduling_requests SET state = 'sent', delivery_ref = ? WHERE id = ?").run(deliveryRef, id);
    db.prepare("UPDATE scheduling_send_log SET result = 'sent' WHERE id = ?").run(logId);
  });
  return "sent";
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
  if (config.schedulingPolicy?.mode !== "auto" || config.autoFire?.killSwitch) return;
  for (const request of listSchedulingRequests(opts)) {
    try {
      await sendSchedulingReply(request.id, { mode: "auto" }, opts);
    } catch {
      // A read or send-consent failure leaves the draft available to the applicant.
    }
  }
}
