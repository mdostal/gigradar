// The owner's passkey approval for one outgoing message (PANT-3743).
//
//   request  file the exact message with Votum; the same draft gives the same row
//   release  Votum's permission to send it, once
//   finish   what came of it
//
// Each step reads and writes `outreach_messages`. A step that fails leaves the
// message unsent. A lost answer makes the row `unknown`, which is final.
import { hasNews, shorten, type Seen } from "./history.js";
import { getDb, withTransaction } from "../store/db.js";
import type { MessageAbout } from "../forensics/screen.js";
import type { DbOption } from "../store/gigs.js";
import type { Config } from "../types.js";
import {
  canonicalJson, checkMessage, NO_THREAD, openMessage, reportMessage, sha256, useMessage, waitForMessage, VotumError,
  type ApprovalState, type ContactType, type Conversation, type MessageOpening, type OutgoingMessage, type VotumSettings,
} from "../votum/client.js";

export type OutreachSource = "scheduling" | "assessment" | "draft";
export type OutreachState = "filing" | "waiting" | "approved" | "refused" | "ended" | "releasing" | "released" | "sent" | "failed" | "unknown";

export interface OutreachRow {
  id: number;
  draftKey: string;
  attempt: number;
  source: OutreachSource;
  sourceRef: string;
  mode: "on-approval" | "auto";
  opening: MessageOpening;
  /** Null for GigRadar's own replies, which are checked with their request. */
  about: MessageAbout | null;
  subjectHash: string | null;
  state: OutreachState;
  reason: string | null;
  reference: string | null;
  reported: number;
  ownerChoice: "release" | "drop" | null;
  createdAt: string;
  updatedAt: string;
}

export interface OutreachDraft {
  source: OutreachSource;
  /** What the message belongs to, such as a scheduling request's id. A newer text for it replaces the older request. */
  ref: string;
  mode: "on-approval" | "auto";
  message: OutgoingMessage;
  thread: Conversation | null;
  contactType: ContactType;
  why: string;
  /** What the history behind `why` was made from. When there is anything new, an open request is replaced by a new one. */
  seen?: Seen;
  about?: MessageAbout;
}

/** How long a release may take before its answer counts as lost. */
const RELEASE_MS = 120_000;

const SELECT = `SELECT id, draft_key AS draftKey, attempt, source, source_ref AS sourceRef, mode, opening, about, subject_hash AS subjectHash,
  state, reason, reference, reported, owner_choice AS ownerChoice, created_at AS createdAt, updated_at AS updatedAt FROM outreach_messages`;

function toRow(value: unknown): OutreachRow | undefined {
  if (!value) return undefined;
  const row = value as Omit<OutreachRow, "opening" | "about"> & { opening: string; about: string | null };
  return { ...row, opening: JSON.parse(row.opening) as MessageOpening, about: row.about ? JSON.parse(row.about) as MessageAbout : null };
}

export function getOutreach(id: number, { db = getDb() }: DbOption = {}): OutreachRow | undefined {
  return toRow(db.prepare(`${SELECT} WHERE id = ?`).get(id));
}

/** Whether to go on with a reply that was put up for approval: it still waits, or the conversation changed, so the owner has to see it again. */
export function shouldResume(source: OutreachSource, ref: string, opts: DbOption = {}): boolean {
  const last = latestFor(source, ref, opts);
  return last?.mode === "on-approval" && (["filing", "waiting", "approved"].includes(last.state) || (last.state === "ended" && last.reason === "thread-changed"));
}

/** A reply's request in short, for the lists. `needsAttention`: nothing more happens by itself. */
export function approvalNote(source: OutreachSource, ref: string, opts: DbOption = {}): { id: number; state: OutreachState; reason: string | null; needsAttention?: string } | undefined {
  const last = latestFor(source, ref, opts);
  if (!last) return undefined;
  const { id, state, reason, ownerChoice } = last;
  const needsAttention = ownerChoice === "drop" ? "The owner dropped this reply. GigRadar never sends it."
    : state === "ended" ? `The request to approve this reply ended without a release (${reason ?? "no reason given"}). Ask again, or answer by hand.`
    : state === "refused" ? `The owner refused this reply: ${reason ?? "no reason given"}`
    : state === "failed" ? "The reply was approved but not sent. Ask again, or answer by hand."
    : state === "unknown" ? "It is not known whether this reply was sent. Look in the mailbox."
    : reason === "check-failed" ? "Approved, but a check fails in Votum now. It goes out once that passes."
    : undefined;
  return { id, state, reason, ...(needsAttention ? { needsAttention } : {}) };
}

export function latestFor(source: OutreachSource, ref: string, { db = getDb() }: DbOption = {}): OutreachRow | undefined {
  return toRow(db.prepare(`${SELECT} WHERE source = ? AND source_ref = ? ORDER BY id DESC LIMIT 1`).get(source, ref));
}

/** The owner said no to this text, so it is not asked again by itself. */
export function wasRefused(source: OutreachSource, ref: string, body: string, opts: DbOption = {}): boolean {
  const last = latestFor(source, ref, opts);
  return last?.state === "refused" && last.opening.message.body === body;
}

/**
 * A reply that was ever put up for approval doesn't go out just because the
 * setting is off: it is `held` until the owner releases or drops it. A
 * dropped one is never sent, on or off.
 */
export function replyHold(on: boolean, source: OutreachSource, ref: string, opts: DbOption = {}): "held" | "dropped" | null {
  const last = latestFor(source, ref, opts);
  if (last?.ownerChoice === "drop") return "dropped";
  return !last || on || last.ownerChoice === "release" ? null : "held";
}

/** Replies that were put up for approval, are not sent, and that the owner has not decided about. */
export function heldReplies({ db = getDb() }: DbOption = {}): OutreachRow[] {
  return db.prepare(`${SELECT} AS o WHERE owner_choice IS NULL
    AND id = (SELECT MAX(id) FROM outreach_messages WHERE source = o.source AND source_ref = o.source_ref)
    AND ((source = 'scheduling' AND EXISTS (SELECT 1 FROM scheduling_requests WHERE CAST(id AS TEXT) = o.source_ref AND state IN ('pending', 'drafted')))
      OR (source = 'assessment' AND EXISTS (SELECT 1 FROM assessment_requests
        WHERE json_array(source, request_key) = o.source_ref AND reply_state IS NULL AND decision IS NOT 'declined')))
    ORDER BY id`).all().map((row) => toRow(row)!);
}

/** The owner's word on one reply. Says what it means. */
export function chooseReply(id: number, choice: "release" | "drop", on: boolean, { db = getDb() }: DbOption = {}): string {
  return withTransaction(db, () => {
    const row = getOutreach(id, { db });
    if (!row || row.source === "draft" || latestFor(row.source, row.sourceRef, { db })?.id !== id) throw new Error(`There is no reply with the number ${id}. \`held\` lists them.`);
    if (on && choice === "release" && row.ownerChoice !== "drop") throw new Error("Outreach approval is on, so only your approval in Votum releases this reply.");
    db.prepare("UPDATE outreach_messages SET owner_choice = ? WHERE id = ?").run(on && choice === "release" ? null : choice, id);
    if (choice === "drop") return `Reply ${id} is dropped. GigRadar never sends it.`;
    return on ? `Reply ${id} is no longer dropped. It needs your approval in Votum.` : `Reply ${id} is released. The reply policy decides about it now.`;
  });
}

/** Null while the setting is off. */
export function approvalSettings(config: Pick<Config, "outreachApproval">) {
  return config.outreachApproval?.enabled ? config.outreachApproval : null;
}

function draftKey({ source, ref, message, thread }: OutreachDraft): string {
  return sha256(canonicalJson({ source, ref, message, threadId: thread?.id ?? null, threadState: thread?.state ?? NO_THREAD }));
}

function latest(key: string, opts: DbOption): OutreachRow | undefined {
  return toRow((opts.db ?? getDb()).prepare(`${SELECT} WHERE draft_key = ? ORDER BY attempt DESC LIMIT 1`).get(key));
}

function move(row: OutreachRow, from: OutreachState[], to: OutreachState, set: { reason?: string | null; subjectHash?: string; reference?: string | null } = {}, opts: DbOption = {}): boolean {
  const { reason = null, subjectHash = row.subjectHash, reference = row.reference } = set;
  return (opts.db ?? getDb()).prepare(`UPDATE outreach_messages SET state = ?, reason = ?, subject_hash = ?, reference = ?, updated_at = ?
    WHERE id = ? AND state IN (${from.map(() => "?").join(", ")})`)
    .run(to, reason, subjectHash, reference, new Date().toISOString(), row.id, ...from).changes > 0;
}

/** Everything that was ever named for one text counts, so filing it again without the company doesn't lose the company. */
function allNamed(before: MessageAbout | null | undefined, now: MessageAbout | undefined): MessageAbout | null {
  if (!before || !now) return now ?? before ?? null;
  return { companies: [...new Set([...before.companies, ...now.companies])], gigKeys: [...new Set([...before.gigKeys, ...now.gigKeys])] };
}

const reread = (row: OutreachRow, opts: DbOption) => getOutreach(row.id, opts)!;

/**
 * Files the draft, or finds the request it already has, and brings it up to
 * date. `again` allows a new request after one that ended without an answer
 * or failed. When the conversation went back to how it was, the old answer
 * doesn't count, so that is a new request too. A new request ends the open one before it: that one was about
 * another text or another state of the conversation.
 */
export async function requestApproval(config: Pick<Config, "outreachApproval">, draft: OutreachDraft,
  opts: DbOption & { again?: boolean } = {}): Promise<OutreachRow> {
  const settings = approvalSettings(config);
  if (!settings) throw new Error("Outreach approval is off.");
  const db = opts.db ?? getDb();
  const key = draftKey(draft);
  /** The owner still sees, or approved, a request that doesn't have everything there is to know now. */
  const outdated = (row: OutreachRow) => ["filing", "waiting", "approved"].includes(row.state)
    && Boolean(draft.seen && row.opening.seen && hasNews(row.opening.seen, draft.seen));
  const open = latest(key, { db });
  let refused = false;
  if (open && (open.state === "filing" || outdated(open))) {
    try {
      // The owner may have answered by now. A refusal is never asked again.
      await refreshApproval(config, open, { db });
    } catch (e) {
      // Votum itself never took it as it was written then, such as with a hidden character in the reason. Sent as it is written now, it may.
      const rewritten = canonicalJson([open.opening.why, open.opening.thread]) !== canonicalJson([draft.why, draft.thread]);
      if (!(e instanceof VotumError && e.kind === "refused" && rewritten)) throw e;
      refused = move(open, ["filing"], "ended", { reason: e.code }, { db });
    }
  }
  const row = withTransaction(db, () => {
    const last = latest(key, { db });
    const about = allNamed(last?.about, draft.about);
    const aboutJson = about && JSON.stringify(about);
    if (last) {
      // Another request came after it, or Votum saw another conversation: things changed and are now back as they were.
      const cameBack = latestFor(draft.source, draft.ref, { db })!.id !== last.id || last.reason === "thread-changed";
      const over = last.state === "ended" || last.state === "failed";
      if (!(over && (opts.again || cameBack || refused)) && !outdated(last)) {
        db.prepare("UPDATE outreach_messages SET about = ? WHERE id = ?").run(aboutJson, last.id);
        return { ...last, about };
      }
    }
    const attempt = (last?.attempt ?? 0) + 1;
    const opening: MessageOpening = {
      ballotId: `gigradar-${key.slice(0, 40)}-${attempt}`,
      // An assessment's ref holds the request's key. Votum shows this id and logs it, so it gets a hash.
      subjectId: `gigradar:${draft.source}:${draft.source === "assessment" ? sha256(draft.ref).slice(0, 24) : draft.ref}`,
      message: draft.message, thread: draft.thread, contactType: draft.contactType, why: draft.why,
      ...(draft.seen ? { seen: draft.seen } : {}),
    };
    const now = new Date().toISOString();
    db.prepare(`UPDATE outreach_messages SET state = 'ended', reason = 'superseded', updated_at = ?
      WHERE source = ? AND source_ref = ? AND state IN ('filing', 'waiting', 'approved')`).run(now, draft.source, draft.ref);
    const { lastInsertRowid } = db.prepare(`INSERT INTO outreach_messages
      (draft_key, attempt, source, source_ref, mode, opening, about, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'filing', ?, ?)`)
      .run(key, attempt, draft.source, draft.ref, draft.mode, JSON.stringify(opening), aboutJson, now, now);
    return getOutreach(Number(lastInsertRowid), { db })!;
  });
  return refreshApproval(config, row, { db });
}

/** Finishes a filing that was cut off, asks Votum for the answer, and delivers a result it did not get yet. */
export async function refreshApproval(config: Pick<Config, "outreachApproval">, row: OutreachRow, opts: DbOption & { waitMs?: number } = {}): Promise<OutreachRow> {
  if (row.state === "releasing" && Date.now() - Date.parse(row.updatedAt) > RELEASE_MS) {
    move(row, ["releasing"], "unknown", { reason: "The release was cut off." }, opts);
    row = reread(row, opts);
  }
  const settings = approvalSettings(config);
  if (!settings) return row;
  if (row.state === "sent" || row.state === "failed" || row.state === "unknown") {
    await deliverResult(settings, row, opts);
    return row;
  }
  if (row.state === "filing") {
    try {
      const { subjectHash } = await openMessage(settings, row.opening, { person: settings.person, seat: settings.seat ?? "owner" });
      move(row, ["filing"], "waiting", { subjectHash }, opts);
    } catch (e) {
      // Filed before under another token, so this row can't follow it. The next request gets a new round.
      if (!(e instanceof VotumError && e.code === "ballot-exists")) throw e;
      move(row, ["filing"], "ended", { reason: e.code }, opts);
    }
    row = reread(row, opts);
  }
  if ((row.state === "waiting" || row.state === "approved") && row.subjectHash) {
    const answer: ApprovalState = opts.waitMs
      ? await waitForMessage(settings, row.opening.ballotId, row.subjectHash, opts.waitMs)
      : await checkMessage(settings, row.opening.ballotId, row.subjectHash);
    move(row, ["waiting", "approved"], answer.state, { reason: ("reason" in answer && answer.reason) || null }, opts);
    row = reread(row, opts);
  }
  return row;
}

export type Release =
  | { ok: true; message: OutgoingMessage; threadId: string | null; usedAt: string }
  /** `lost`: whether Votum gave the permission is not known. Final, like a send with a lost answer. */
  | { ok: false; code: string; lost: boolean };

/**
 * Takes the permission, once. `threadState` is what the conversation is right
 * now, or `none`. Only `ok` allows sending, and only the message in it.
 */
export async function releaseApproval(config: Pick<Config, "outreachApproval">, row: OutreachRow, threadState: string, opts: DbOption = {}): Promise<Release> {
  const settings = approvalSettings(config);
  if (!settings) return { ok: false, code: "off", lost: false };
  if (!row.subjectHash || !move(row, ["approved"], "releasing", {}, opts)) return { ok: false, code: reread(row, opts).state, lost: false };
  const { ballotId, message, thread } = row.opening;
  try {
    const used = await useMessage(settings, ballotId, row.subjectHash, threadState, { message, threadId: thread?.id ?? null });
    // A row that was given up as lost meanwhile stays lost.
    if (!move(row, ["releasing"], "released", {}, opts)) return { ok: false, code: "unknown", lost: true };
    return { ok: true, ...used };
  } catch (e) {
    const { kind, code } = e instanceof VotumError ? e : { kind: "unknown", code: "error" };
    // Nobody else uses this ballot, so "already used" means an earlier answer got lost.
    if (kind === "unknown" || code === "already-used") {
      move(row, ["releasing"], "unknown", { reason: code }, opts);
      await deliverResult(settings, reread(row, opts), opts);
      return { ok: false, code, lost: true };
    }
    const over = ["shadow-mode", "thread-changed", "approval-expired", "not-approved"].includes(code);
    move(row, ["releasing"], over ? "ended" : "approved", { reason: code }, opts);
    return { ok: false, code, lost: false };
  }
}

/** Records what came of a released message, here first, then in Votum. */
export async function finishOutreach(config: Pick<Config, "outreachApproval">, row: OutreachRow, outcome: "sent" | "failed" | "unknown",
  detail: { reference?: string; note?: string } = {}, opts: DbOption = {}): Promise<OutreachRow> {
  const now = reread(row, opts);
  if (!move(now, ["released"], outcome, { reason: detail.note ?? null, reference: detail.reference ?? null }, opts) && now.state !== outcome) {
    throw new Error(`This message is ${now.state}, so ${outcome} can't be recorded.`);
  }
  const settings = approvalSettings(config);
  if (settings) await deliverResult(settings, reread(row, opts), opts);
  return reread(row, opts);
}

/** Votum only keeps the result as a record, so a failure here changes nothing about the send. The next refresh tries again. */
async function deliverResult(settings: VotumSettings, row: OutreachRow, { db = getDb() }: DbOption): Promise<void> {
  if (row.reported) return;
  try {
    await reportMessage(settings, row.opening.ballotId, {
      outcome: row.state as "sent" | "failed" | "unknown",
      ...(row.reference ? { reference: row.reference } : {}),
      ...(row.reason ? { note: shorten(row.reason, 1_000) } : {}),
    });
  } catch (e) {
    if (!(e instanceof VotumError && (e.code === "not-used" || e.code === "has-result"))) return;
  }
  db.prepare("UPDATE outreach_messages SET reported = 1 WHERE id = ?").run(row.id);
}
