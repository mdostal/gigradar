// The unified inbox store (PANT-3193, #601): one queue for email and every
// portal's messages, project invites and status changes, read by the
// dashboard, the MCP tools and the Daily Brief.
//
// Writes come from two places. A platform inbox adapter's read
// (`recordPlatformInboxSweep()`), and the mail sweep's existing outcomes in
// `inbox_followups`, projected here as `source: 'email'` threads
// (`projectMailOutcomes()`) without changing what the sweep decides.
//
// Secrets: no cookie, token or storageState value is ever written or
// returned. Only the fields below are stored (never an adapter's raw
// result), deep links lose credential-bearing query parameters, email links
// are kept as origin + path only, any text that carries a value from the
// session the adapter read with is redacted, and a cursor that looks like a
// secret is not kept.
import { getPlatform } from "../accounts/platforms.js";
import type { StorageState } from "../auth/browser-session.js";
import { currentMessageBody, type InboxMessage } from "../inbox/classify.js";
import type { PlatformInboxResult } from "../inbox/platform-adapter.js";
import {
  baseDomain, matchNotificationEmail, type NotificationMatch, type PlatformThreadRef,
} from "../inbox/platform-dedupe.js";
import type {
  PlatformInvite, UnifiedInboxCategory, UnifiedInboxMessage, UnifiedInboxThread, UnifiedInboxTriage, UnifiedInboxUrgency,
} from "../types.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";
import { mailThreadUrl } from "./inbox-followups.js";

export const REDACTED = "[redacted]";

// ---------------------------------------------------------------------------
// Secret scrubbing

/**
 * Query parameter names that carry credentials in a link: any name containing
 * one of the long words, or a short word as the whole name or its last
 * `_`/`-` part (`auth`, `x-auth`, but not Gmail's `authuser`).
 */
const SECRET_PARAM_WORD = /(?:token|secret|passw|signature|session|cookie|jwt|apikey|api_key|credential)/i;
const SECRET_PARAM_NAME = /^(?:.*[_-])?(?:auth|sid|sess|sig|key|code|otp|magic|access|refresh|nonce|ticket|hash|pwd)$/i;
const isSecretParam = (name: string): boolean => SECRET_PARAM_WORD.test(name) || SECRET_PARAM_NAME.test(name);
const JWT = /\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{6,}/;

/** Every cookie and storage value in a session, for `sessionSecrets`. Values shorter than 8 characters are too common to redact on. */
export function sessionSecretValues(state: StorageState | undefined): string[] {
  if (!state) return [];
  const values = [
    ...state.cookies.map((cookie) => cookie.value),
    ...state.origins.flatMap((origin) => origin.localStorage.map((item) => item.value)),
  ];
  return [...new Set(values.filter((value) => typeof value === "string" && value.length >= 8))];
}

function carriesSecret(value: string, secrets: readonly string[]): boolean {
  return JWT.test(value) || secrets.some((secret) => value.includes(secret));
}

function scrubText(value: string | undefined, secrets: readonly string[]): string | undefined {
  if (value === undefined || value === null) return undefined;
  return carriesSecret(value, secrets) ? REDACTED : value;
}

/** An http(s) link without credential-bearing query parameters or fragment; undefined when it is not a link. */
export function sanitizeDeepLink(link: string | undefined, secrets: readonly string[] = []): string | undefined {
  if (!link) return undefined;
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return undefined;
  }
  // Mail references (`mail:<mailbox>/<thread>`, from `mailThreadUrl()`) name an IMAP thread; keep them unless they carry a secret.
  if (url.protocol === "mail:") return carriesSecret(link, secrets) ? undefined : link;
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  url.username = "";
  url.password = "";
  for (const name of [...url.searchParams.keys()]) {
    const value = url.searchParams.get(name) ?? "";
    if (isSecretParam(name) || carriesSecret(value, secrets)) url.searchParams.delete(name);
  }
  if (url.hash.includes("=") || carriesSecret(url.hash, secrets)) url.hash = "";
  const out = url.toString();
  return carriesSecret(out, secrets) ? undefined : out;
}

/** A cursor that could be a credential (long, a JWT, or a session value) is not kept. */
function safeCursor(cursor: string | undefined, secrets: readonly string[]): string | null {
  if (!cursor || cursor.length > 256 || carriesSecret(cursor, secrets)) return null;
  return cursor;
}

/** Origin + path of every link in a mail's own text, including links wrapped in click-tracking redirects. */
export function mailLinkPaths(links: readonly string[]): string[] {
  const out = new Set<string>();
  const visit = (link: string, depth: number) => {
    let url: URL;
    try {
      url = new URL(link);
    } catch {
      return;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return;
    out.add(`${url.origin}${url.pathname}`);
    if (depth < 2) for (const value of url.searchParams.values()) if (/^https?:\/\//i.test(value)) visit(value, depth + 1);
  };
  for (const link of links) visit(link, 0);
  return [...out];
}

function linksIn(message: InboxMessage): string[] {
  return Array.from(currentMessageBody(message).matchAll(/https?:\/\/[^\s<>"')\]]+/g), ([raw]) => raw.replace(/[.,;:!?]+$/, ""));
}

// ---------------------------------------------------------------------------
// Triage

const ACTIONABLE: ReadonlySet<UnifiedInboxCategory> = new Set(["direct-message", "project-invite", "interview-scheduling"]);

/** Where a new thread, or a done thread a newer message reopened, starts in the queue. */
export function initialTriage(category: UnifiedInboxCategory, lastDirection: "inbound" | "outbound"): UnifiedInboxTriage {
  if (lastDirection === "outbound") return "waiting";
  return ACTIONABLE.has(category) ? "needs-action" : "waiting";
}

// ---------------------------------------------------------------------------
// Writing

interface ThreadRow {
  id: number;
  triage: UnifiedInboxTriage;
  last_message_at: string;
  last_inbound_at: string | null;
}

interface WriteThread {
  source: string;
  accountId: string;
  externalThreadId: string;
  sender: string;
  subject?: string;
  category: UnifiedInboxCategory;
  urgency: UnifiedInboxUrgency;
  unread: boolean;
  deepLink: string;
  gigKey?: string;
  applicationId?: string;
  personId?: string;
  messages: Array<UnifiedInboxMessage & { linkPaths?: string[] }>;
}

export interface InboxWriteSummary {
  threads: number;
  newThreads: number;
  newMessages: number;
  /** Threads marked done that a newer inbound message put back in the queue. */
  reopened: number;
}

function iso(value: string): string {
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw new Error(`unified inbox: not a date: ${JSON.stringify(value)}`);
  return new Date(time).toISOString();
}

function maxIso(values: Array<string | null | undefined>): string | null {
  let best: string | null = null;
  for (const value of values) if (value && (best === null || value > best)) best = value;
  return best;
}

function writeThreads(threads: readonly WriteThread[], now: string, secrets: readonly string[], db: ReturnType<typeof getDb>): InboxWriteSummary {
  // newMessages is filled in by the caller, which counts rows before and after.
  const summary: InboxWriteSummary = { threads: 0, newThreads: 0, newMessages: 0, reopened: 0 };
  const find = db.prepare(`
    SELECT id, triage, last_message_at, last_inbound_at FROM unified_inbox_threads
    WHERE source = ? AND account_id = ? AND external_thread_id = ?
  `);
  const insertThread = db.prepare(`
    INSERT INTO unified_inbox_threads
      (source, account_id, external_thread_id, sender, subject, category, urgency, unread, triage, deep_link,
       last_message_at, last_inbound_at, gig_key, application_id, person_id, first_seen_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  // The owner's triage is left alone here; reopening is decided below.
  const updateThread = db.prepare(`
    UPDATE unified_inbox_threads SET
      sender = ?, subject = COALESCE(?, subject), category = ?, urgency = ?, unread = ?, deep_link = ?,
      last_message_at = ?, last_inbound_at = ?, gig_key = COALESCE(?, gig_key),
      application_id = COALESCE(?, application_id), person_id = COALESCE(?, person_id), updated_at = ?
    WHERE id = ?
  `);
  const reopen = db.prepare(`
    UPDATE unified_inbox_threads SET triage = ?, snoozed_until = NULL, triaged_at = ? WHERE id = ?
  `);
  const insertMessage = db.prepare(`
    INSERT INTO unified_inbox_messages
      (thread_id, source, account_id, external_thread_id, external_message_id, sender, sent_at, direction, excerpt, deep_link, link_paths)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source, account_id, external_thread_id, external_message_id) DO UPDATE SET
      link_paths = COALESCE(excluded.link_paths, unified_inbox_messages.link_paths)
  `);

  for (const input of threads) {
    const source = input.source;
    if (carriesSecret(source, secrets)) throw new Error("Inbox source carries a session value");
    const linkId = (value?: string) => value && !carriesSecret(value, secrets) ? value : null;
    const accountId = input.accountId;
    const externalThreadId = input.externalThreadId;
    if (carriesSecret(externalThreadId, secrets) || carriesSecret(accountId, secrets)) {
      throw new Error(`unified inbox: ${source} thread id carries a session value; refusing to store it`);
    }
    const deepLink = sanitizeDeepLink(input.deepLink, secrets) ?? "";
    const messages = input.messages.map((message) => {
      if (carriesSecret(message.externalMessageId, secrets)) {
        throw new Error(`unified inbox: ${source} message id carries a session value; refusing to store it`);
      }
      return {
        ...message,
        sentAt: iso(message.sentAt),
        sender: scrubText(message.sender, secrets) ?? "",
        excerpt: scrubText(message.excerpt, secrets),
        deepLink: sanitizeDeepLink(message.deepLink, secrets),
        linkPaths: message.linkPaths?.map((path) => sanitizeDeepLink(path, secrets)).filter((path): path is string => !!path),
      };
    });
    const lastMessageAt = maxIso(messages.map((message) => message.sentAt));
    const lastInboundAt = maxIso(messages.filter((message) => message.direction === "inbound").map((message) => message.sentAt));
    const lastDirection = messages.find((message) => message.sentAt === lastMessageAt)?.direction ?? "inbound";
    const sender = scrubText(input.sender, secrets) ?? "";
    const subject = scrubText(input.subject, secrets);

    const existing = find.get(source, accountId, externalThreadId) as ThreadRow | undefined;
    let id: number;
    if (!existing) {
      const last = lastMessageAt ?? now;
      const result = insertThread.run(
        source, accountId, externalThreadId, sender, subject ?? null, input.category, input.urgency, input.unread ? 1 : 0,
        initialTriage(input.category, lastDirection), deepLink, last, lastInboundAt, linkId(input.gigKey),
        linkId(input.applicationId), linkId(input.personId), now, now,
      );
      id = Number(result.lastInsertRowid);
      summary.newThreads += 1;
    } else {
      id = existing.id;
      const newerInbound = lastInboundAt !== null && (existing.last_inbound_at === null || lastInboundAt > existing.last_inbound_at);
      updateThread.run(
        sender, subject ?? null, input.category, input.urgency, input.unread ? 1 : 0, deepLink,
        maxIso([existing.last_message_at, lastMessageAt]) ?? existing.last_message_at,
        maxIso([existing.last_inbound_at, lastInboundAt]), linkId(input.gigKey), linkId(input.applicationId),
        linkId(input.personId), now, id,
      );
      if (existing.triage === "done" && newerInbound) {
        reopen.run(initialTriage(input.category, "inbound"), now, id);
        summary.reopened += 1;
      }
    }
    summary.threads += 1;
    for (const message of messages) {
      insertMessage.run(
        id, source, accountId, externalThreadId, message.externalMessageId, message.sender, message.sentAt, message.direction,
        message.excerpt ?? null, message.deepLink ?? null, message.linkPaths?.length ? JSON.stringify(message.linkPaths) : null,
      );
    }
  }
  return summary;
}

function countMessages(db: ReturnType<typeof getDb>): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM unified_inbox_messages").get() as { n: number }).n;
}

/** An invite becomes a `project-invite` thread with one message, keyed `invite:<id>`. */
function inviteThread(platformId: string, accountId: string, invite: PlatformInvite): WriteThread {
  const sender = invite.sender ?? invite.company ?? platformId;
  const title = invite.company ? `${invite.title} (${invite.company})` : invite.title;
  return {
    source: platformId,
    accountId,
    externalThreadId: `invite:${invite.externalInviteId}`,
    sender,
    subject: title,
    category: "project-invite",
    urgency: invite.urgency ?? "high",
    unread: invite.unread ?? true,
    deepLink: invite.deepLink,
    gigKey: invite.gigKey,
    messages: [{
      externalMessageId: `invite:${invite.externalInviteId}`,
      sender,
      sentAt: invite.receivedAt,
      direction: "inbound",
      excerpt: invite.respondBy ? `${title}; respond by ${invite.respondBy}` : title,
      deepLink: invite.deepLink,
    }],
  };
}

export interface PlatformSweepInput {
  platformId: string;
  accountId: string;
  result: PlatformInboxResult;
  /** The session the adapter read with; its values are redacted wherever they appear. Never stored. */
  storageState?: StorageState;
  /** ISO time of the sweep (tests). */
  now?: string;
}

/**
 * Stores one adapter read: its threads, messages and invites, and the
 * cursor to resume from. Idempotent on (platform, account, external thread
 * id, external message id). A read whose session expired or met a challenge
 * records that and keeps the previous cursor.
 */
export function recordPlatformInboxSweep(input: PlatformSweepInput, opts: DbOption = {}): InboxWriteSummary {
  const db = opts.db ?? getDb();
  const now = input.now ?? new Date().toISOString();
  const secrets = sessionSecretValues(input.storageState);
  const { platformId, accountId, result } = input;
  if (platformId === "email") throw new Error("unified inbox: 'email' is not a platform id");
  for (const thread of result.threads) {
    if (thread.source !== platformId) {
      throw new Error(`unified inbox: a ${platformId} read returned a thread from ${JSON.stringify(thread.source)}`);
    }
  }
  return withTransaction(db, () => {
    const before = countMessages(db);
    const summary = writeThreads([
      ...result.threads.map((thread): WriteThread => ({ ...thread, accountId })),
      ...result.invites.map((invite) => inviteThread(platformId, accountId, invite)),
    ], now, secrets, db);
    summary.newMessages = countMessages(db) - before;
    const cursor = result.authState === "ok" ? safeCursor(result.nextCursor, secrets) : undefined;
    db.prepare(`
      INSERT INTO platform_inbox_cursors (platform_id, account_id, cursor, auth_state, swept_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(platform_id, account_id) DO UPDATE SET
        cursor = CASE WHEN excluded.auth_state = 'ok' THEN excluded.cursor ELSE platform_inbox_cursors.cursor END,
        auth_state = excluded.auth_state, swept_at = excluded.swept_at
    `).run(platformId, accountId, cursor ?? null, result.authState, now);
    linkNotificationEmailsIn(db, opts);
    return summary;
  });
}

export interface PlatformInboxCursor {
  cursor?: string;
  authState: "ok" | "expired" | "challenge";
  sweptAt: string;
}

export function getPlatformInboxCursor(platformId: string, accountId: string, opts: DbOption = {}): PlatformInboxCursor | undefined {
  const db = opts.db ?? getDb();
  const row = db.prepare(
    "SELECT cursor, auth_state, swept_at FROM platform_inbox_cursors WHERE platform_id = ? AND account_id = ?",
  ).get(platformId, accountId) as { cursor: string | null; auth_state: PlatformInboxCursor["authState"]; swept_at: string } | undefined;
  return row ? { ...(row.cursor ? { cursor: row.cursor } : {}), authState: row.auth_state, sweptAt: row.swept_at } : undefined;
}

// ---------------------------------------------------------------------------
// Mail outcomes -> email threads

interface FollowupRow {
  mailbox: string;
  message_id: string;
  thread_id: string;
  subject: string | null;
  received_at: number;
  kind: string;
  mail_outcome: string | null;
  sender: string | null;
  sender_domain: string | null;
  gig_key: string | null;
}

const OUTCOME_CATEGORY: Record<string, UnifiedInboxCategory> = {
  interview: "interview-scheduling",
  assessment: "interview-scheduling",
  offer: "status-update",
  rejection: "status-update",
  closed: "status-update",
  confirmation: "status-update",
};

const CATEGORY_RANK: Record<UnifiedInboxCategory, number> = {
  "interview-scheduling": 5, "project-invite": 4, "direct-message": 3, "status-update": 2, "board-listing": 1, fyi: 0,
};

function mailCategory(row: FollowupRow): UnifiedInboxCategory | undefined {
  if (row.mail_outcome && OUTCOME_CATEGORY[row.mail_outcome]) return OUTCOME_CATEGORY[row.mail_outcome];
  if (row.kind === "waiting-on-me") return "direct-message";
  return undefined;
}

function mailUrgency(rows: readonly FollowupRow[]): UnifiedInboxUrgency {
  if (rows.some((row) => ["offer", "interview", "assessment"].includes(row.mail_outcome ?? ""))) return "high";
  if (rows.some((row) => row.kind === "waiting-on-me")) return "normal";
  return "low";
}

export interface MailProjectionInput {
  /** The sweep's raw messages for one mailbox, when the caller has them: their links feed the notification dedupe. */
  mailbox?: string;
  messages?: readonly InboxMessage[];
}

/**
 * Projects the mail sweep's outcomes (`inbox_followups`: interviews,
 * assessments, offers, rejections, closures, receipts, and mail waiting on
 * the owner) into the unified inbox as `source: 'email'` threads, one per
 * mail thread. Reads what the sweep already decided and changes none of it.
 * Pitches, scams and unclassified mail are not projected.
 */
export function projectMailOutcomes(input: MailProjectionInput = {}, opts: DbOption & { now?: string } = {}): InboxWriteSummary {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  const links = new Map<string, string[]>();
  if (input.mailbox && input.messages) {
    for (const message of input.messages) links.set(message.id, mailLinkPaths(linksIn(message)));
  }
  return withTransaction(db, () => {
    const rows = db.prepare(`
      SELECT mailbox, message_id, thread_id, subject, received_at, kind, mail_outcome, sender, sender_domain, gig_key
      FROM inbox_followups
      WHERE kind <> 'sent' AND (kind = 'waiting-on-me' OR mail_outcome IN ('interview', 'assessment', 'offer', 'rejection', 'closed', 'confirmation'))
        ${input.mailbox ? "AND mailbox = ?" : ""}
      ORDER BY mailbox, thread_id, received_at
    `).all(...(input.mailbox ? [input.mailbox] : [])) as unknown as FollowupRow[];
    const byThread = new Map<string, FollowupRow[]>();
    for (const row of rows) {
      const key = JSON.stringify([row.mailbox, row.thread_id]);
      byThread.set(key, [...(byThread.get(key) ?? []), row]);
    }
    const threads: WriteThread[] = [];
    for (const group of byThread.values()) {
      const categories = group.map(mailCategory).filter((category): category is UnifiedInboxCategory => !!category);
      if (categories.length === 0) continue;
      const category = categories.reduce((best, next) => (CATEGORY_RANK[next] > CATEGORY_RANK[best] ? next : best));
      const latest = group[group.length - 1]!;
      const deepLink = mailThreadUrl(latest.mailbox, latest.thread_id);
      threads.push({
        source: "email",
        accountId: latest.mailbox,
        externalThreadId: latest.thread_id,
        sender: latest.sender ?? latest.sender_domain ?? "",
        subject: latest.subject ?? undefined,
        category,
        urgency: mailUrgency(group),
        unread: false,
        deepLink,
        gigKey: [...group].reverse().find((row) => row.gig_key)?.gig_key ?? undefined,
        messages: group.map((row) => ({
          externalMessageId: row.message_id,
          sender: row.sender ?? row.sender_domain ?? "",
          sentAt: new Date(row.received_at).toISOString(),
          direction: "inbound" as const,
          excerpt: row.subject ?? undefined,
          deepLink,
          linkPaths: links.get(row.message_id),
        })),
      });
    }
    const before = countMessages(db);
    const summary = writeThreads(threads, now, [], db);
    summary.newMessages = countMessages(db) - before;
    linkNotificationEmailsIn(db, opts);
    return summary;
  });
}

// ---------------------------------------------------------------------------
// Notification dedupe

/** Mail and web domains of each platform with threads in the store, from its descriptor. */
function platformDomains(platformIds: Iterable<string>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const id of platformIds) {
    const descriptor = getPlatform(id);
    const urls = descriptor ? [descriptor.home] : [];
    const domains = new Set<string>();
    for (const url of urls) {
      try {
        domains.add(baseDomain(new URL(url).hostname));
      } catch {
        // A descriptor without a usable home contributes nothing.
      }
    }
    out[id] = [...domains];
  }
  return out;
}

/**
 * Links every unlinked email thread that is a platform thread's notification
 * to that thread (`notification_of`). Run after every write; also callable
 * on its own. Returns how many email threads were linked.
 */
export function linkNotificationEmails(opts: DbOption = {}): number {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => linkNotificationEmailsIn(db, opts));
}

function linkNotificationEmailsIn(db: ReturnType<typeof getDb>, _opts: DbOption): number {
  const platformRows = db.prepare(`
    SELECT id, source, external_thread_id, deep_link, subject, sender FROM unified_inbox_threads WHERE source <> 'email'
  `).all() as Array<{ id: number; source: string; external_thread_id: string; deep_link: string; subject: string | null; sender: string }>;
  if (platformRows.length === 0) return 0;
  const times = db.prepare("SELECT sent_at FROM unified_inbox_messages WHERE thread_id = ?");
  const threads: PlatformThreadRef[] = platformRows.map((row) => ({
    key: String(row.id),
    platformId: row.source,
    externalThreadId: row.external_thread_id,
    deepLink: row.deep_link,
    subject: row.subject ?? undefined,
    sender: row.sender,
    messageTimes: (times.all(row.id) as Array<{ sent_at: string }>).map((m) => Date.parse(m.sent_at)),
  }));
  const domains = platformDomains(new Set(threads.map((thread) => thread.platformId)));

  const emails = db.prepare(`
    SELECT id FROM unified_inbox_threads WHERE source = 'email' AND notification_of IS NULL
  `).all() as Array<{ id: number }>;
  const messagesOf = db.prepare(`
    SELECT external_message_id, sender, sent_at, excerpt, link_paths FROM unified_inbox_messages WHERE thread_id = ? ORDER BY sent_at
  `);
  const link = db.prepare("UPDATE unified_inbox_threads SET notification_of = ?, notification_match = ? WHERE id = ?");
  let linked = 0;
  for (const email of emails) {
    const messages = messagesOf.all(email.id) as Array<{ external_message_id: string; sender: string; sent_at: string; excerpt: string | null; link_paths: string | null }>;
    let found: { threadKey: string; match: NotificationMatch } | undefined;
    for (const message of messages) {
      found = matchNotificationEmail({
        id: message.external_message_id,
        sender: message.sender,
        subject: message.excerpt ?? "",
        receivedAt: Date.parse(message.sent_at),
        links: message.link_paths ? (JSON.parse(message.link_paths) as string[]) : [],
      }, threads, { platformDomains: domains });
      if (found) break;
    }
    if (found) {
      link.run(Number(found.threadKey), found.match, email.id);
      linked += 1;
    }
  }
  return linked;
}

// ---------------------------------------------------------------------------
// Reading and triage

export interface StoredInboxNotification {
  id: number;
  accountId: string;
  externalThreadId: string;
  deepLink: string;
  match: NotificationMatch;
}

export interface StoredInboxThread extends UnifiedInboxThread {
  id: number;
  /** The triage state as of `now`: an expired snooze reads as `needs-action`. */
  triage: UnifiedInboxTriage;
  snoozedUntil?: string;
  lastMessageAt: string;
  /** Notification emails folded into this thread. */
  notifications: StoredInboxNotification[];
}

interface StoredThreadRow {
  id: number;
  source: string;
  account_id: string;
  external_thread_id: string;
  sender: string;
  subject: string | null;
  category: UnifiedInboxCategory;
  urgency: UnifiedInboxUrgency;
  unread: number;
  triage: UnifiedInboxTriage;
  snoozed_until: string | null;
  deep_link: string;
  last_message_at: string;
  gig_key: string | null;
  application_id: string | null;
  person_id: string | null;
}

export interface UnifiedInboxFilter {
  id?: number;
  /** Skip message and notification queries for compact pages. */
  summaryOnly?: boolean;
  triage?: readonly UnifiedInboxTriage[];
  source?: string;
  /** ISO time to evaluate snoozes against (tests). */
  now?: string;
}

const URGENCY_RANK: Record<UnifiedInboxUrgency, number> = { high: 0, normal: 1, low: 2 };

/**
 * The queue: every thread that is not another thread's notification, most
 * urgent first, then newest first. Only stored fields are returned.
 */
export function listUnifiedInbox(filter: UnifiedInboxFilter = {}, opts: DbOption = {}): StoredInboxThread[] {
  const db = opts.db ?? getDb();
  const now = filter.now ?? new Date().toISOString();
  const rows = db.prepare(`
    SELECT id, source, account_id, external_thread_id, sender, subject, category, urgency, unread, triage, snoozed_until,
      deep_link, last_message_at, gig_key, application_id, person_id
    FROM unified_inbox_threads WHERE notification_of IS NULL AND (? IS NULL OR source = ?) AND (? IS NULL OR id = ?)
  `).all(filter.source ?? null, filter.source ?? null, filter.id ?? null, filter.id ?? null) as unknown as StoredThreadRow[];
  const messagesOf = db.prepare(`
    SELECT external_message_id, sender, sent_at, direction, excerpt, deep_link FROM unified_inbox_messages WHERE thread_id = ? ORDER BY sent_at
  `);
  const notificationsOf = db.prepare(`
    SELECT id, account_id, external_thread_id, deep_link, notification_match FROM unified_inbox_threads WHERE notification_of = ? ORDER BY id
  `);
  const out = rows.map((row): StoredInboxThread => {
    const snoozeOver = row.triage === "snoozed" && (!row.snoozed_until || row.snoozed_until <= now);
    const messages = (filter.summaryOnly ? [] : messagesOf.all(row.id) as Array<{
      external_message_id: string; sender: string; sent_at: string; direction: "inbound" | "outbound"; excerpt: string | null; deep_link: string | null;
    }>).map((m): UnifiedInboxMessage => ({
      externalMessageId: m.external_message_id,
      sender: m.sender,
      sentAt: m.sent_at,
      direction: m.direction,
      ...(m.excerpt ? { excerpt: m.excerpt } : {}),
      ...(m.deep_link ? { deepLink: m.deep_link } : {}),
    }));
    return {
      id: row.id,
      source: row.source,
      accountId: row.account_id,
      externalThreadId: row.external_thread_id,
      sender: row.sender,
      ...(row.subject ? { subject: row.subject } : {}),
      category: row.category,
      urgency: row.urgency,
      unread: row.unread === 1,
      triage: snoozeOver ? "needs-action" : row.triage,
      ...(row.snoozed_until && !snoozeOver ? { snoozedUntil: row.snoozed_until } : {}),
      deepLink: row.deep_link,
      lastMessageAt: row.last_message_at,
      messages,
      ...(row.gig_key ? { gigKey: row.gig_key } : {}),
      ...(row.application_id ? { applicationId: row.application_id } : {}),
      ...(row.person_id ? { personId: row.person_id } : {}),
      notifications: (filter.summaryOnly ? [] : notificationsOf.all(row.id) as Array<{
        id: number; account_id: string; external_thread_id: string; deep_link: string; notification_match: NotificationMatch;
      }>).map((n) => ({
        id: n.id, accountId: n.account_id, externalThreadId: n.external_thread_id, deepLink: n.deep_link, match: n.notification_match,
      })),
    };
  });
  const wanted = filter.triage ? new Set(filter.triage) : undefined;
  return out
    .filter((thread) => !wanted || wanted.has(thread.triage))
    .sort((a, b) => URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency] || b.lastMessageAt.localeCompare(a.lastMessageAt) || a.id - b.id);
}

/** Sets the owner's triage state on a thread. `snoozed` needs `snoozedUntil`. Returns false when no such thread exists. */
export function setUnifiedInboxTriage(
  id: number,
  triage: UnifiedInboxTriage,
  options: { snoozedUntil?: string; now?: string } = {},
  opts: DbOption = {},
): boolean {
  const db = opts.db ?? getDb();
  if (triage === "snoozed" && !options.snoozedUntil) throw new Error("unified inbox: snoozing needs snoozedUntil");
  const until = triage === "snoozed" ? iso(options.snoozedUntil!) : null;
  const result = db.prepare(`
    UPDATE unified_inbox_threads SET triage = ?, snoozed_until = ?, triaged_at = ? WHERE id = ?
  `).run(triage, until, options.now ?? new Date().toISOString(), id);
  return Number(result.changes) > 0;
}
