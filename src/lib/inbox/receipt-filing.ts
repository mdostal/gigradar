// Receipt filing (#295): takes automatic "application received" mail out
// of an inbox and puts it under a label, so the mail that needs a person
// is not buried. Off unless the mailbox's owner turns it on.
//
// What may move is decided elsewhere and earlier: `classifyReceipt` judges
// each message when the sweep reads it, and `listReceiptCandidates` offers
// only receipts matched to an application. This module moves those and
// nothing else, logs every move in `mail_moves`, and can put one back.
// It never deletes mail. No error or log row it writes carries a
// credential or text a mail server sent.
import { GMAIL_MODIFY_SCOPE, GMAIL_PROVIDER } from "../auth/oauth-providers/gmail.js";
import { loadTokenSet } from "../auth/oauth2.js";
import { sessionBackendFrom } from "../auth/session-backend.js";
import { GmailApiError, getGmailAccessToken, gmailApiFetch, gmailApiPost } from "../sources/gmail-digest-source.js";
import { getDb } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import {
  getMailMove, listMailMoves, listReceiptCandidates, markMailMoveUndone, noteMailMoveProblem, recordMailMove, wasMovedBefore,
  type MailMoveRecord, type MailMoveState, type ReceiptCandidate,
} from "../store/mail-moves.js";
import type { SourceConfig } from "../types.js";
import { ImapCannotMoveError, withImap, type ImapConnection } from "./imap-client.js";
import { imapConnectionFrom } from "./imap-sweep.js";

export const DEFAULT_RECEIPT_LABEL = "Application receipts";

export interface ReceiptFilingSettings {
  /** `settings.fileReceipts === true`. Anything else is off. */
  enabled: boolean;
  /** `settings.fileReceiptsDryRun === true`: list what would move, change nothing. */
  dryRun: boolean;
  /** `settings.receiptLabel`, or the default. */
  label: string;
}

/** Reads a mailbox's filing settings. Works on the raw or the resolved source: none of the three is a secret. */
export function receiptFilingSettings(source: Pick<SourceConfig, "settings">): ReceiptFilingSettings {
  const label = typeof source.settings?.receiptLabel === "string" ? source.settings.receiptLabel.trim() : "";
  return {
    enabled: source.settings?.fileReceipts === true,
    dryRun: source.settings?.fileReceiptsDryRun === true,
    label: label || DEFAULT_RECEIPT_LABEL,
  };
}

/** Why a label name cannot be used for this kind of mailbox; undefined when it can. */
export function receiptLabelProblem(kind: string, label: string): string | undefined {
  const name = label.trim();
  if (!name) return "Give the label a name.";
  if (name.length > 100) return "The label name is too long (100 characters at most).";
  if (/[\x00-\x1f\x7f]/.test(name)) return "The label name has a character that cannot be used.";
  if (/^inbox$/i.test(name)) return "The label cannot be the inbox itself.";
  if (kind === "imap-mailbox" && /[^\x20-\x7e]/.test(name)) return "For an IMAP mailbox the folder name can only use plain ASCII letters, digits and punctuation.";
  return undefined;
}

export interface FilingResult {
  moved: number;
  /** Listed by a dry run. */
  wouldMove: number;
  failed: number;
  /** Why nothing (more) could be moved from this mailbox; a src/lib-authored message. */
  error?: string;
  /**
   * Gmail only (#487): the grant lacks `gmail.modify`, so filing was skipped
   * before any write. Only the owner can fix it, by connecting again.
   */
  needsModifyScope?: true;
}

export interface GmailAccess { token: string; scope: string }

export type FilingOptions = DbOption & {
  now?: number;
  connect?: ImapConnection["connect"];
  /** How to get this mailbox's Gmail grant. Default: the resolved source's own (`loadConfig()`). */
  gmailAccess?: (source: SourceConfig) => Promise<GmailAccess>;
};

async function resolvedGmailAccess(source: SourceConfig): Promise<GmailAccess> {
  // The token first: reading it may refresh the stored grant.
  const token = await getGmailAccessToken(source);
  const { scope } = await loadTokenSet(GMAIL_PROVIDER, source.id, sessionBackendFrom(source));
  return { token, scope };
}

/** Only a message this code base wrote is repeated; anything else (a network error, a server's words) becomes a fixed sentence. */
function sayable(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return /^(?:gigradar|gmail-digest|oauth2)\b/.test(message) ? message : "The mailbox could not be reached.";
}

const NO_PERMISSION = "This Gmail connection can only read mail. Open Mail settings and connect this mailbox to Google again to let gigradar label and archive receipts.";

/** Thrown when this mailbox's Gmail grant cannot write: a read-only grant, or a write Gmail refused for lack of permission. */
class GmailNoPermissionError extends Error {
  constructor() {
    super(`gigradar receipts: ${NO_PERMISSION}`);
  }
}

/** Thrown when Gmail rate-limits a write: the rest of the batch waits for the next sweep, uncounted. */
class GmailRateLimitedError extends Error {
  constructor() {
    super("gigradar receipts: Gmail asked gigradar to slow down. The remaining receipts will be filed at the next sweep.");
  }
}

/**
 * True for a Gmail 403 that says the grant lacks a scope. A rate limit or
 * another refusal (`forbidden`, a domain policy) is not: connecting again
 * would not fix those, so they keep Google's reason instead.
 */
function isNoPermission(error: unknown): boolean {
  return error instanceof GmailApiError && error.httpStatus === 403 && !error.rateLimited &&
    (error.reason === undefined || error.reason === "insufficientPermissions");
}

function hasModifyScope(access: GmailAccess): boolean {
  return access.scope.split(/\s+/).includes(GMAIL_MODIFY_SCOPE);
}

async function gmailLabelId(token: string, label: string, signal: AbortSignal): Promise<string> {
  const { labels } = await gmailApiFetch("/labels", token, signal) as { labels?: { id?: string; name?: string }[] };
  const existing = labels?.find((l) => l.name?.toLowerCase() === label.toLowerCase())?.id;
  if (existing) return existing;
  const created = await gmailApiPost("/labels", token, { name: label, labelListVisibility: "labelShow", messageListVisibility: "show" }, signal) as { id?: string };
  if (!created.id) throw new Error("gigradar receipts: Gmail did not create the label.");
  return created.id;
}

/** Runs a Gmail write and turns "not allowed" into the sentence that says how to fix it. */
async function withGmailPermission<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (isNoPermission(e)) throw new GmailNoPermissionError();
    throw e;
  }
}

interface Batch {
  source: SourceConfig;
  label: string;
  /** Records one message's outcome and counts it. */
  note: (candidate: ReceiptCandidate, outcome: Pick<MailMoveRecord, "state" | "locator" | "detail" | "countAttempt">) => void;
}

async function fileGmail(batch: Batch, candidates: readonly ReceiptCandidate[], opts: FilingOptions): Promise<void> {
  const access = await (opts.gmailAccess ?? resolvedGmailAccess)(batch.source);
  // Checked before any write, so a read-only grant never sends one (#487).
  if (!hasModifyScope(access)) throw new GmailNoPermissionError();
  const signal = AbortSignal.timeout(60_000);
  const labelId = await withGmailPermission(() => gmailLabelId(access.token, batch.label, signal));
  for (const candidate of candidates) {
    try {
      await gmailApiPost(`/messages/${encodeURIComponent(candidate.messageId)}/modify`, access.token, { addLabelIds: [labelId], removeLabelIds: ["INBOX"] }, signal);
      batch.note(candidate, { state: "moved", locator: labelId });
    } catch (e) {
      if (isNoPermission(e)) throw new GmailNoPermissionError();
      // Gmail asked to slow down: nothing is wrong with this message or the
      // ones after it. Stop here so none of them loses an attempt (#751).
      if (e instanceof GmailApiError && e.rateLimited) throw new GmailRateLimitedError();
      if (e instanceof GmailApiError && e.httpStatus === 404) batch.note(candidate, { state: "kept", detail: "The message is no longer in the mailbox." });
      else batch.note(candidate, { state: "failed", detail: sayable(e), countAttempt: true });
    }
  }
}

const IMAP_ID = /^imap-(\d+)-(\d+)$/;

async function fileImap(batch: Batch, candidates: readonly ReceiptCandidate[], opts: FilingOptions): Promise<void> {
  const db = opts.db ?? getDb();
  await withImap({ ...imapConnectionFrom(batch.source), connect: opts.connect }, async (session) => {
    const { uidValidity } = await session.select("INBOX");
    const inInbox: { candidate: ReceiptCandidate; uid: number }[] = [];
    for (const candidate of candidates) {
      const parsed = IMAP_ID.exec(candidate.messageId);
      if (parsed && Number(parsed[1]) === uidValidity) inInbox.push({ candidate, uid: Number(parsed[2]) });
      // The server renumbered the mailbox: this id no longer names a message.
      else batch.note(candidate, { state: "kept", detail: "The mailbox was renumbered since this message was read, so it can no longer be found by its number." });
    }
    const messageIds = await session.messageIds(inInbox.map((m) => m.uid));
    let folderReady = false;
    for (const { candidate, uid } of inInbox) {
      const messageId = messageIds.get(uid);
      if (!messageId) {
        // Without a Message-ID the message could not be found again to undo the move.
        batch.note(candidate, { state: "kept", detail: "The message is no longer in the inbox, or has no Message-ID to find it by again." });
        continue;
      }
      if (wasMovedBefore(candidate.mailbox, messageId, { db })) {
        batch.note(candidate, { state: "kept", locator: messageId, detail: "This message was filed before and is back in the inbox." });
        continue;
      }
      if (!folderReady) {
        await session.ensureFolder(batch.label);
        folderReady = true;
      }
      try {
        await session.move([uid], batch.label);
        batch.note(candidate, { state: "moved", locator: messageId });
      } catch (e) {
        if (e instanceof ImapCannotMoveError) throw e;
        // The connection may be gone; the rest waits for the next sweep.
        batch.note(candidate, { state: "failed", detail: sayable(e), countAttempt: true });
        return;
      }
    }
  });
}

/**
 * Files one mailbox's receipts, if its owner turned filing on. Call it
 * after a read of the mailbox worked. `source` must come from
 * `loadConfig()` unless `gmailAccess` is given. Never throws.
 *
 * A dry run contacts no server: it lists the candidates as `would-move`.
 */
export async function fileReceipts(source: SourceConfig, mailbox: string, opts: FilingOptions = {}): Promise<FilingResult> {
  const result: FilingResult = { moved: 0, wouldMove: 0, failed: 0 };
  const settings = receiptFilingSettings(source);
  if (!settings.enabled) return result;
  const db = opts.db ?? getDb();
  const at = new Date(opts.now ?? Date.now()).toISOString();
  try {
    const candidates = listReceiptCandidates(mailbox, { db });
    if (candidates.length === 0) return result;
    const done = new Set<ReceiptCandidate>();
    const note: Batch["note"] = (candidate, outcome) => {
      done.add(candidate);
      recordMailMove({ sourceId: source.id, candidate, label: settings.label, at, ...outcome }, { db });
      if (outcome.state === "moved") result.moved++;
      else if (outcome.state === "would-move") result.wouldMove++;
      else if (outcome.state === "failed") result.failed++;
    };
    if (settings.dryRun) {
      for (const candidate of candidates) note(candidate, { state: "would-move" });
      return result;
    }
    try {
      const problem = receiptLabelProblem(source.kind ?? "", settings.label);
      if (problem) throw new Error(`gigradar receipts: ${problem}`);
      await (source.kind === "imap-mailbox" ? fileImap : fileGmail)({ source, label: settings.label, note }, candidates, opts);
    } catch (e) {
      // Nothing about these messages failed: the mailbox could not be changed at all.
      result.error = sayable(e);
      if (e instanceof GmailNoPermissionError) result.needsModifyScope = true;
      for (const candidate of candidates) if (!done.has(candidate)) note(candidate, { state: "failed", detail: result.error });
    }
  } catch (e) {
    result.error = sayable(e);
  }
  return result;
}

export type UndoResult = { ok: true } | { ok: false; error: string };

/**
 * Puts a moved message back in its inbox and takes the label off. `source`
 * is the mailbox the move was made in, resolved the way `fileReceipts`
 * needs it. Never throws; a failure is written to the row and returned.
 */
export async function undoMailMove(source: SourceConfig, moveId: number, opts: FilingOptions = {}): Promise<UndoResult> {
  const db = opts.db ?? getDb();
  const move = getMailMove(moveId, { db });
  if (!move || move.sourceId !== source.id) return { ok: false, error: "That move is not in the log for this mailbox." };
  if (move.state !== "moved") return { ok: false, error: move.state === "undone" ? "That message was already put back." : "That message was never moved." };
  try {
    if (!move.locator) throw new Error("gigradar receipts: the log does not say where this message went.");
    if (source.kind === "imap-mailbox") {
      const locator = move.locator;
      await withImap({ ...imapConnectionFrom(source), connect: opts.connect }, async (session) => {
        await session.select(move.label);
        const uids = await session.findByMessageId(locator);
        if (uids.length === 0) throw new Error(`gigradar receipts: the message is not in "${move.label}" any more. It may have been moved or deleted by hand.`);
        await session.move(uids, "INBOX");
      });
    } else {
      const access = await (opts.gmailAccess ?? resolvedGmailAccess)(source);
      if (!hasModifyScope(access)) throw new GmailNoPermissionError();
      const labelId = move.locator;
      await withGmailPermission(() => gmailApiPost(
        `/messages/${encodeURIComponent(move.messageId)}/modify`, access.token, { addLabelIds: ["INBOX"], removeLabelIds: [labelId] }, AbortSignal.timeout(30_000),
      ));
    }
  } catch (e) {
    const error = sayable(e);
    noteMailMoveProblem(moveId, `Undo did not work: ${error}`, { db });
    return { ok: false, error };
  }
  markMailMoveUndone(moveId, { db, at: new Date(opts.now ?? Date.now()).toISOString() });
  return { ok: true };
}

/** One line of the move log as the dashboard shows it. It carries ids and names only, never mail text. */
export interface FiledReceipt {
  id: number;
  sourceId: string;
  mailbox: string;
  /** The id the mailbox knows the message by. */
  messageId: string;
  label: string;
  state: Exclude<MailMoveState, "kept">;
  /** The application the receipt is for. */
  title: string | null;
  company: string | null;
  detail: string | null;
  /** When it was moved, listed, put back or last tried: ISO time. */
  at: string;
}

export interface ReceiptFilingOverview {
  /** Each mailbox's filing choice, by source id. */
  mailboxes: Record<string, ReceiptFilingSettings>;
  /** The move log, newest first. */
  moves: FiledReceipt[];
  /** Messages now filed under a label and out of an inbox. */
  moved: number;
}

/** What the dashboard needs to show receipt filing: every mailbox's setting and the log. `sources` may be the raw rows. */
export function receiptFilingOverview(sources: readonly SourceConfig[], opts: DbOption = {}): ReceiptFilingOverview {
  const mailboxes: Record<string, ReceiptFilingSettings> = {};
  for (const source of sources) {
    if (source.kind === "gmail-digest" || source.kind === "imap-mailbox") mailboxes[source.id] = receiptFilingSettings(source);
  }
  const moves = listMailMoves(opts).map((move): FiledReceipt => ({
    id: move.id, sourceId: move.sourceId, mailbox: move.mailbox, messageId: move.messageId, label: move.label,
    state: move.state as FiledReceipt["state"], title: move.title, company: move.company, detail: move.detail,
    at: move.undoneAt ?? move.movedAt ?? move.recordedAt,
  }));
  return { mailboxes, moves, moved: moves.filter((m) => m.state === "moved").length };
}
