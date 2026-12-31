// The only sender of popups (PANT-4782). A tick, about once a minute, looks
// at what happened since the last one and at the person's settings, and
// sends at most a few popups and one daily summary. Events are claimed in a
// transaction before anything is sent, so two processes never tell the same
// thing twice, and a crash loses a popup rather than repeating it.
import crypto from "node:crypto";
import { localDay, localDayStartMs } from "../daily/settings.js";
import { isAutomatedSender, senderDisplayName } from "../inbox/automated-sender.js";
import { upcomingCalls } from "../scheduling/next-call.js";
import { getDb, withTransaction } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import type { SourceConfig } from "../types.js";
import { sendDesktopNotification, type DesktopNotification } from "./desktop.js";
import { recordNotificationEvent, type EventRow } from "./events.js";
import { reportLastingOutages, type OutageChannel } from "./outages.js";
import {
  effectiveSummaryTime, isQuiet, KIND_INFO, NOTIFICATION_KINDS, notificationSettings, plainText,
  type NotificationKind, type NotificationSettings, type NotificationSettingsInput,
} from "./policy.js";

export interface DeliveryConfig {
  notify?: NotificationSettingsInput;
  notifyOnGreenMatch?: boolean;
  profile?: { timezone?: string };
  sources?: Pick<SourceConfig, "id" | "enabled">[];
}

export interface DeliveryOptions extends DbOption {
  now?: Date;
  timeZone: string;
  /** Whose search this is, when it is not the owner's own. Starts each title. */
  forPerson?: string;
  send?: (notification: DesktopNotification) => Promise<void>;
}

const HOUR = 3_600_000;
/** A reply older than this when it is first seen is history, not news. Long enough for a mailbox that was down for days. */
const REPLY_FRESH_MS = 7 * 24 * HOUR;
/** Jobs due at the summary time (follow-ups at 09:00) record first, so their line is in today's summary. */
const SUMMARY_GRACE_MS = 2 * 60_000;
const REPLY_BASELINE = "replies-since";
const SUMMARY_DAY = "summary-day";
const SUMMARY_LINES = 4;

export function dashboardUrl(page: string, env: Record<string, string | undefined> = process.env): string {
  const port = Number(env.GIGRADAR_PORT || env.GIGRADAR_DASHBOARD_PORT || env.PORT) || 3000;
  return `http://127.0.0.1:${port}${page.startsWith("/") ? page : `/${page}`}`;
}

function localTime(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
}

type Db = NonNullable<DbOption["db"]>;

function state(db: Db, key: string): string | undefined {
  return (db.prepare("SELECT value FROM notification_state WHERE key = ?").get(key) as { value: string } | undefined)?.value;
}

function setState(db: Db, key: string, value: string): void {
  db.prepare("INSERT INTO notification_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
}

/** Records an event for each new message a person wrote. */
function noticeReplies(db: Db, now: Date): void {
  const iso = now.toISOString();
  const since = state(db, REPLY_BASELINE);
  // What was already in the inbox when this began is not news.
  if (!since) { setState(db, REPLY_BASELINE, iso); return; }
  const floor = new Date(Math.max(Date.parse(since), now.getTime() - REPLY_FRESH_MS)).toISOString();
  const rows = db.prepare(`
    SELECT t.id, t.category, t.gig_key, t.sender, t.subject, t.last_inbound_at, g.title AS role, g.company
    FROM unified_inbox_threads t LEFT JOIN gigs g ON g.key = t.gig_key
    WHERE t.category IN ('direct-message', 'interview-scheduling') AND t.triage = 'needs-action'
      AND t.notification_of IS NULL AND julianday(t.last_inbound_at) >= julianday(?)
  `).all(floor) as unknown as { id: number; category: string; gig_key: string | null; sender: string; subject: string | null; last_inbound_at: string; role: string | null; company: string | null }[];
  // An invite is told as an interview; its mail is not a second popup. A message that came after it is news.
  const interview = db.prepare("SELECT 1 FROM notification_events WHERE kind = 'interview' AND page = ? AND julianday(created_at) >= julianday(?)");
  const toldAsInterview = (gigKey: string, received: string) => interview.get(`/gigs/${encodeURIComponent(gigKey)}/interview`, received) !== undefined;
  for (const row of rows) {
    if (isAutomatedSender(row.sender) || (row.category === "interview-scheduling" && row.gig_key && toldAsInterview(row.gig_key, row.last_inbound_at))) continue;
    const name = plainText(senderDisplayName(row.sender) ?? row.sender).slice(0, 60) || "someone";
    const about = plainText(row.role ? `${row.role}${row.company ? ` at ${row.company}` : ""}` : row.subject ?? "").slice(0, 90);
    recordNotificationEvent({
      key: `reply:${row.id}:${row.last_inbound_at}`, kind: "reply", threadId: row.id, subject: name,
      title: `${name} wrote to you`, body: about ? `About ${about}. They are waiting for your answer.` : "They are waiting for your answer.",
    }, { db, now: iso });
  }
}

function noticeCalls(db: Db, now: Date, leadMinutes: number): void {
  for (const call of upcomingCalls({ db, now: now.toISOString() })) {
    const minutes = Math.ceil((Date.parse(call.startsAt) - now.getTime()) / 60_000);
    if (!call.confirmed || minutes <= 0 || minutes > leadMinutes) continue;
    recordNotificationEvent({
      key: `call:${call.id}:${call.startsAt}`, kind: "call-soon", expiresAt: call.startsAt, subject: call.who,
      title: `${call.who}: call in ${minutes} ${minutes === 1 ? "minute" : "minutes"}`,
      body: "Your notes and the link are ready.",
      page: call.gigKey ? `/gigs/${encodeURIComponent(call.gigKey)}/interview` : "/",
      action: call.gigKey ? "Open interview notes" : "Open today",
    }, { db, now: now.toISOString() });
  }
}

/** False once the matter is settled or its time has passed. */
function stillTrue(db: Db, event: EventRow, nowMs: number): boolean {
  if (event.expires_at && Date.parse(event.expires_at) <= nowMs) return false;
  if (event.issue_id && db.prepare("SELECT 1 FROM issues WHERE id = ? AND resolved_at IS NOT NULL").get(event.issue_id)) return false;
  if (event.thread_id !== null && !db.prepare("SELECT 1 FROM unified_inbox_threads WHERE id = ? AND triage = 'needs-action'").get(event.thread_id)) return false;
  return true;
}

function names(events: EventRow[]): string {
  const all = [...new Set(events.map((e) => e.subject))];
  return all.length <= 3 ? all.join(", ") : `${all.slice(0, 2).join(", ")} and ${all.length - 2} more`;
}

function popupFor(kind: NotificationKind, events: EventRow[]): DesktopNotification {
  const [first] = events;
  if (events.length === 1 && first) return { title: first.title, body: first.body, action: { label: first.action, url: dashboardUrl(first.page) } };
  const info = KIND_INFO[kind];
  return { title: info.several(events.length), body: `${names(events)}. ${info.why}`, action: { label: info.action, url: dashboardUrl(info.page) } };
}

/** One line per thing: the same title twice is one line with a count. */
export function summaryLines(events: Pick<EventRow, "title">[]): string[] {
  const counts = new Map<string, number>();
  for (const { title } of events) counts.set(title, (counts.get(title) ?? 0) + 1);
  return [...counts].map(([title, count]) => (count > 1 ? `${title} (${count} times)` : title));
}

function decide(db: Db, settings: NotificationSettings, now: Date, timeZone: string): DesktopNotification[] {
  const iso = now.toISOString();
  const nowMs = now.getTime();
  const day = localDay(now, timeZone);
  const time = localTime(now, timeZone);
  const quiet = isQuiet(time, settings.quietHours);
  const out: DesktopNotification[] = [];
  const settle = db.prepare("UPDATE notification_events SET outcome = ?, reason = ?, popup_id = ?, decided_at = ? WHERE id = ?");

  const popups = new Map<NotificationKind, EventRow[]>();
  const pending = db.prepare("SELECT * FROM notification_events WHERE outcome = 'pending' ORDER BY id").all() as unknown as EventRow[];
  for (const event of pending) {
    const kind = event.kind as NotificationKind;
    const mode = settings.kinds[kind];
    if (!stillTrue(db, event, nowMs)) settle.run("dropped", null, null, iso, event.id);
    else if (mode !== "on") settle.run(mode, null, null, iso, event.id);
    else if (quiet && !(kind === "call-soon" && settings.callsInQuietHours)) settle.run("summary", "quiet-hours", null, iso, event.id);
    else popups.set(kind, [...(popups.get(kind) ?? []), event]);
  }

  let sent = Number((db.prepare("SELECT COUNT(DISTINCT popup_id) AS n FROM notification_events WHERE popup_id IS NOT NULL AND decided_at >= ?")
    .get(new Date(localDayStartMs(day, timeZone)).toISOString()) as { n: number }).n);
  for (const kind of NOTIFICATION_KINDS) {
    const events = popups.get(kind);
    if (!events) continue;
    // A call cannot wait for the summary, so the maximum never holds it back.
    if (sent >= settings.maxPerDay && kind !== "call-soon") {
      for (const event of events) settle.run("summary", "daily-maximum", null, iso, event.id);
      continue;
    }
    const popupId = crypto.randomUUID();
    for (const event of events) settle.run("popup", null, popupId, iso, event.id);
    out.push(popupFor(kind, events));
    sent++;
  }

  // When quiet hours begin within the grace, now is today's last chance.
  const lastChance = isQuiet(localTime(new Date(nowMs + SUMMARY_GRACE_MS), timeZone), settings.quietHours);
  const summaryAt = lastChance ? now : new Date(nowMs - SUMMARY_GRACE_MS);
  const summaryDay = localDay(summaryAt, timeZone);
  if (!quiet && localTime(summaryAt, timeZone) >= effectiveSummaryTime(settings) && state(db, SUMMARY_DAY) !== summaryDay) {
    setState(db, SUMMARY_DAY, summaryDay);
    const waiting = db.prepare("SELECT * FROM notification_events WHERE outcome = 'summary' AND summarized_at IS NULL ORDER BY id").all() as unknown as EventRow[];
    const kept: EventRow[] = [];
    for (const event of waiting) {
      if (stillTrue(db, event, nowMs)) kept.push(event);
      else settle.run("dropped", null, null, iso, event.id);
    }
    db.prepare("UPDATE notification_events SET summarized_at = ? WHERE outcome = 'summary' AND summarized_at IS NULL").run(iso);
    kept.sort((a, b) => NOTIFICATION_KINDS.indexOf(a.kind as NotificationKind) - NOTIFICATION_KINDS.indexOf(b.kind as NotificationKind));
    const lines = summaryLines(kept);
    if (lines.length > 0) {
      const shown = lines.slice(0, SUMMARY_LINES).map((line) => (line.length > 60 ? `${line.slice(0, 59)}…` : line));
      out.push({
        title: "Your daily summary",
        body: `${shown.join(" · ")}${lines.length > shown.length ? ` · and ${lines.length - shown.length} more` : ""}`,
        // A single matter keeps its own button; several are read together.
        action: lines.length === 1 && kept[0]
          ? { label: kept[0].action, url: dashboardUrl(kept[0].page) }
          : { label: "Read it", url: dashboardUrl("/settings/notifications#recent") },
      });
    }
  }
  return out;
}

/** Trackers belong to a board whose id is not always a source's; only a source turned off here is silent. */
function activeSource(config: DeliveryConfig): (id: string, channel: OutageChannel) => boolean {
  const sources = config.sources ?? [];
  return (id, channel) => {
    const source = sources.find((s) => s.id === id);
    return source ? source.enabled : channel === "tracker";
  };
}

/** One tick. Returns what was sent. */
export async function deliverNotifications(config: DeliveryConfig, opts: DeliveryOptions): Promise<DesktopNotification[]> {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date();
  const settings = notificationSettings(config);
  const decided = withTransaction(db, () => {
    noticeReplies(db, now);
    noticeCalls(db, now, settings.callLeadMinutes);
    reportLastingOutages(settings, activeSource(config), { db, now: now.toISOString() });
    return decide(db, settings, now, opts.timeZone);
  });
  const messages = opts.forPerson ? decided.map((m) => ({ ...m, title: `${opts.forPerson}: ${m.title}` })) : decided;
  for (const message of messages) await (opts.send ?? sendDesktopNotification)(message);
  return messages;
}
