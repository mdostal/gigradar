import crypto from "node:crypto";
import { hasNewsletterFooter, isAutomatedSender, senderDisplayName } from "../inbox/automated-sender.js";
import { directUrl } from "../plugins/local-app.js";
import { getDb, withTransaction } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import type { Config } from "../types.js";

export const GIGRADAR_HOLD_PREFIX = "[GigRadar Hold]";
export const CARDEA_HANDOFF_SCHEMA_VERSION = "1.0";

export type PlaceholderStatus =
  | "proposed"
  | "active"
  | "confirmed"
  | "reconciled"
  | "dismissed"
  | "handed_to_cardea";

export type SignalChannel = "mail" | "dm" | "tracker" | "interview" | "manual";
export type SignalKind = "call" | "message" | "check_in";
export type WindowKind = "explicit" | "vague";

export interface CalendarWritePolicy {
  mode?: "propose" | "dry-run" | "auto";
  calendarId?: string;
  defaultDurationMinutes?: number;
  autoHandoffToCardea?: boolean;
}

export interface CalendarEventSummary {
  id?: string;
  uid?: string;
  summary?: string;
  startsAt: string;
  endsAt?: string;
  attendees?: string[];
  organizer?: string;
  extendedProperties?: Record<string, string>;
}

export interface UnscheduledCallSignalInput {
  text: string;
  subject?: string;
  contactName?: string;
  contactHandle?: string;
  organization?: string;
  channel: SignalChannel;
  threadId?: string;
  messageId?: string;
  sourceUrl?: string;
  gigKey?: string;
  prepContext?: string;
  opener?: string;
  receivedAt?: number | string;
  timeZone?: string;
  hasCalendarInvite?: boolean;
  /** The mail came through a list (it has a `List-Unsubscribe` header). */
  mailingList?: boolean;
}

export interface DetectedCallSignal {
  signalKind: SignalKind;
  windowKind: WindowKind;
  windowLabel: string;
  startsAt: string;
  endsAt: string;
  timeZone: string;
  contactName: string;
  contactHandle?: string;
  organization?: string;
  rawExcerpt: string;
}

export interface CalendarPlaceholder {
  id: string;
  dedupeKey: string;
  status: PlaceholderStatus;
  contactName: string;
  contactHandle: string | null;
  organization: string | null;
  signalKind: SignalKind;
  windowKind: WindowKind;
  windowLabel: string;
  startsAt: string;
  endsAt: string;
  timeZone: string | null;
  busyHold: boolean;
  sourceChannel: SignalChannel;
  sourceThreadId: string | null;
  sourceMessageId: string | null;
  sourceUrl: string | null;
  gigKey: string | null;
  prepContext: string | null;
  opener: string | null;
  rawExcerpt: string | null;
  calendarId: string | null;
  calendarEventId: string | null;
  calendarHtmlLink: string | null;
  gigradarManaged: boolean;
  reconciledEventUid: string | null;
  cardeaHandoffId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CalendarPlaceholderAuditEntry {
  id: number;
  placeholderId: string;
  action: string;
  dryRun: boolean;
  actor: string;
  detail: string | null;
  createdAt: string;
}

export interface CardeaPlaceholderHandoffPayload {
  schemaVersion: typeof CARDEA_HANDOFF_SCHEMA_VERSION;
  eventType:
    | "gigradar.calendar_placeholder.handoff"
    | "gigradar.calendar_placeholder.reconciled"
    | "gigradar.calendar_placeholder.cleared";
  emittedAt: string;
  placeholderId: string;
  status: PlaceholderStatus;
  contact: {
    name: string;
    handle: string | null;
    organization: string | null;
  };
  window: {
    kind: WindowKind;
    label: string;
    startsAt: string;
    endsAt: string;
    timeZone: string | null;
  };
  busyHold: boolean;
  prepContext: string | null;
  opener: string | null;
  gigKey: string | null;
  sourceRef: {
    channel: SignalChannel;
    threadId: string | null;
    messageId: string | null;
    url: string | null;
  };
  calendarRef: {
    calendarId: string | null;
    eventId: string | null;
  };
  requestedCapabilities: ("cross_calendar_block" | "receptionist_answer")[];
}

export interface CardeaHandoffEventRecord {
  id: string;
  placeholderId: string;
  eventType: string;
  payload: CardeaPlaceholderHandoffPayload;
  deliveryState: "queued" | "delivered" | "failed";
  deliveryError: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

export interface GigRadarCalendarEventPayload {
  calendarId: string;
  summary: string;
  description: string;
  startsAt: string;
  endsAt: string;
  timeZone?: string;
  transparency: "opaque";
  extendedProperties: {
    gigradar_managed: "true";
    gigradar_placeholder_id: string;
    gigradar_source_channel: SignalChannel;
    gigradar_gig_key?: string;
  };
}

export interface CalendarWriteAdapter {
  createEvent(payload: GigRadarCalendarEventPayload): Promise<{ eventId: string; htmlLink?: string }>;
  getEvent(
    calendarId: string,
    eventId: string,
  ): Promise<{ eventId: string; summary?: string; extendedProperties?: Record<string, string> } | null>;
  deleteEvent(calendarId: string, eventId: string): Promise<void>;
}

const CALL_SIGNAL_RE =
  /\b(?:(?:i['’]?ll|we['’]?ll|will|going to|gonna|expect(?:ing)?)\s+(?:a\s+)?(?:call|ring|phone\s+call|quick\s+call|check[- ]?in)|give\s+you\s+a\s+(?:call|ring)|call\s+you\b|calling\s+you\b|call\s+from\b|expect\s+a\s+(?:call|message|ping|text|dm)\b)\b/i;

const MESSAGE_SIGNAL_RE =
  /\b(?:(?:i['’]?ll|we['’]?ll|will|going to|expect(?:ing)?)\s+(?:a\s+)?(?:message|ping|dm|text|whatsapp|reach\s+out)|message\s+from\b|ping\s+you\b|dm\s+you\b|text\s+you\b)\b/i;

const CHECKIN_SIGNAL_RE = /\b(?:check[- ]?in|touch\s+base|quick\s+sync|follow[- ]?up\s+call)\b/i;

const EXPLICIT_TIME_RE =
  /\b(?:(?:(today|tomorrow)\s+)?at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b|\b(\d{1,2}):(\d{2})\s*(am|pm)\b)/i;

const RELATIVE_TIME_RE = /\bin\s+(\d{1,3})\s+(min(?:ute)?s?|hr?s?|hours?)\b/i;

const VAGUE_WINDOW_RE =
  /\b(this\s+morning|this\s+afternoon|this\s+evening|tonight|tomorrow\s+morning|tomorrow\s+afternoon|tomorrow\s+evening|later\s+today|shortly|in\s+a\s+bit|soon|today|tomorrow)\b/i;

const FROM_CONTACT_RE =
  /\b(?:call|message|ping|text|dm|check[- ]?in)\s+from\s+([A-Z][A-Za-z0-9._-]*(?:\s+[A-Z][A-Za-z0-9._-]*)?)/;

const SUBJECT_CONTACT_RE =
  /\b([A-Z][A-Za-z0-9._-]*(?:\s+[A-Z][A-Za-z0-9._-]*)?)\s+(?:will|is\s+going\s+to)\s+(?:call|message|ping|ring|text|dm|reach\s+out)/;

function normalizeToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function parseReferenceTime(receivedAt?: number | string): Date {
  if (typeof receivedAt === "number" && Number.isFinite(receivedAt)) return new Date(receivedAt);
  if (typeof receivedAt === "string") {
    const parsed = Date.parse(receivedAt);
    if (Number.isFinite(parsed)) return new Date(parsed);
  }
  return new Date();
}

function extractContactName(input: UnscheduledCallSignalInput, combined: string): string {
  if (input.contactName?.trim()) return input.contactName.trim();
  const fromMatch = combined.match(FROM_CONTACT_RE);
  if (fromMatch?.[1]) return fromMatch[1].trim();
  const subjMatch = combined.match(SUBJECT_CONTACT_RE);
  if (subjMatch?.[1]) return subjMatch[1].trim();
  if (input.contactHandle?.trim()) {
    const handle = input.contactHandle.trim();
    const displayName = senderDisplayName(handle);
    if (displayName) return displayName;
    const address = handle.replace(/^<|>$/g, "");
    const beforeAt = address.includes("@") ? address.split("@")[0] : address;
    if (beforeAt) return beforeAt;
  }
  return "External Contact";
}

/**
 * Scans incoming email/DM/tracker/interview text for an upcoming or promised
 * call, message, or check-in that has no formal calendar invite. Mail no
 * person wrote (a no-reply or notification address, a mailing list, a
 * newsletter) is never a signal (#464).
 */
export function detectUnscheduledCallSignal(
  input: UnscheduledCallSignalInput,
  defaultDurationMinutes = 30,
): DetectedCallSignal | null {
  if (input.hasCalendarInvite) return null;
  if (input.mailingList || isAutomatedSender(input.contactHandle)) return null;
  if (input.channel === "mail" && hasNewsletterFooter(input.text)) return null;
  const combined = `${input.subject ?? ""} ${input.text}`.replace(/\s+/g, " ").trim();
  if (!combined) return null;

  let signalKind: SignalKind | null = null;
  if (CALL_SIGNAL_RE.test(combined)) signalKind = "call";
  else if (MESSAGE_SIGNAL_RE.test(combined)) signalKind = "message";
  else if (CHECKIN_SIGNAL_RE.test(combined)) signalKind = "check_in";

  if (!signalKind) return null;

  const ref = parseReferenceTime(input.receivedAt);
  const timeZone = input.timeZone?.trim() || "UTC";
  const durationMs = Math.max(15, Math.min(240, defaultDurationMinutes)) * 60_000;

  let windowKind: WindowKind | null = null;
  let windowLabel = "";
  let startMs: number | null = null;
  let endMs: number | null = null;

  // 1. Relative time ("in 30 minutes", "in 2 hours")
  const relMatch = combined.match(RELATIVE_TIME_RE);
  if (relMatch) {
    const qty = Number(relMatch[1]);
    const unit = relMatch[2]!.toLowerCase();
    const offsetMs = unit.startsWith("h") ? qty * 3_600_000 : qty * 60_000;
    startMs = ref.getTime() + offsetMs;
    endMs = startMs + durationMs;
    windowKind = "explicit";
    windowLabel = relMatch[0];
  }

  // 2. Explicit clock time ("at 3pm", "tomorrow at 10:30 AM", "14:00")
  if (startMs === null) {
    const timeMatch = combined.match(EXPLICIT_TIME_RE);
    if (timeMatch) {
      const dayWord = timeMatch[1]?.toLowerCase();
      const rawHour = Number(timeMatch[2] ?? timeMatch[5]);
      const rawMinute = Number(timeMatch[3] ?? timeMatch[6] ?? 0);
      const meridiem = (timeMatch[4] ?? timeMatch[7])?.toLowerCase();
      if (rawHour >= 0 && rawHour <= 23 && rawMinute >= 0 && rawMinute <= 59) {
        let hour = rawHour;
        if (meridiem === "pm" && hour < 12) hour += 12;
        if (meridiem === "am" && hour === 12) hour = 0;
        const start = new Date(ref.getTime());
        if (dayWord === "tomorrow") start.setUTCDate(start.getUTCDate() + 1);
        start.setUTCHours(hour, rawMinute, 0, 0);
        if (!dayWord && start.getTime() < ref.getTime() - 15 * 60_000) {
          start.setUTCDate(start.getUTCDate() + 1);
        }
        startMs = start.getTime();
        endMs = startMs + durationMs;
        windowKind = "explicit";
        windowLabel = timeMatch[0].trim();
      }
    }
  }

  // 3. Vague window ("this afternoon", "tomorrow morning", "later today", "shortly")
  if (startMs === null) {
    const vagueMatch = combined.match(VAGUE_WINDOW_RE);
    if (vagueMatch) {
      const phrase = vagueMatch[1]!.toLowerCase().replace(/\s+/g, " ");
      const base = new Date(ref.getTime());
      windowKind = "vague";
      windowLabel = vagueMatch[1]!;

      if (phrase === "this morning") {
        base.setUTCHours(9, 0, 0, 0);
        startMs = Math.max(base.getTime(), ref.getTime());
        const end = new Date(ref.getTime());
        end.setUTCHours(12, 0, 0, 0);
        endMs = Math.max(end.getTime(), startMs + durationMs);
      } else if (phrase === "this afternoon") {
        base.setUTCHours(13, 0, 0, 0);
        startMs = Math.max(base.getTime(), ref.getTime());
        const end = new Date(ref.getTime());
        end.setUTCHours(16, 0, 0, 0);
        endMs = Math.max(end.getTime(), startMs + durationMs);
      } else if (phrase === "this evening" || phrase === "tonight") {
        base.setUTCHours(17, 0, 0, 0);
        startMs = Math.max(base.getTime(), ref.getTime());
        const end = new Date(ref.getTime());
        end.setUTCHours(19, 30, 0, 0);
        endMs = Math.max(end.getTime(), startMs + durationMs);
      } else if (phrase === "tomorrow morning") {
        base.setUTCDate(base.getUTCDate() + 1);
        base.setUTCHours(9, 0, 0, 0);
        startMs = base.getTime();
        endMs = startMs + 2 * 3_600_000;
      } else if (phrase === "tomorrow afternoon") {
        base.setUTCDate(base.getUTCDate() + 1);
        base.setUTCHours(13, 0, 0, 0);
        startMs = base.getTime();
        endMs = startMs + 3 * 3_600_000;
      } else if (phrase === "tomorrow evening") {
        base.setUTCDate(base.getUTCDate() + 1);
        base.setUTCHours(17, 0, 0, 0);
        startMs = base.getTime();
        endMs = startMs + 2 * 3_600_000;
      } else if (phrase === "later today") {
        startMs = ref.getTime() + 60 * 60_000;
        endMs = startMs + 2 * 3_600_000;
      } else if (phrase === "shortly" || phrase === "in a bit" || phrase === "soon") {
        startMs = ref.getTime() + 15 * 60_000;
        endMs = startMs + durationMs;
      } else if (phrase === "tomorrow") {
        base.setUTCDate(base.getUTCDate() + 1);
        base.setUTCHours(10, 0, 0, 0);
        startMs = base.getTime();
        endMs = startMs + durationMs;
      } else {
        // "today"
        startMs = ref.getTime() + 30 * 60_000;
        endMs = startMs + durationMs;
      }
    }
  }

  if (startMs === null || endMs === null || windowKind === null) return null;

  return {
    signalKind,
    windowKind,
    windowLabel,
    startsAt: new Date(startMs).toISOString(),
    endsAt: new Date(endMs).toISOString(),
    timeZone,
    contactName: extractContactName(input, combined),
    contactHandle: input.contactHandle?.trim() || undefined,
    organization: input.organization?.trim() || undefined,
    rawExcerpt: combined.slice(0, 280),
  };
}

/**
 * Checks whether an existing calendar event (from a synced calendar feed or
 * local `interview_rounds`) already covers the detected call/ping window.
 */
export function hasMatchingCalendarEvent(
  signal: Pick<DetectedCallSignal, "startsAt" | "endsAt" | "contactName" | "contactHandle" | "organization">,
  existingEvents: CalendarEventSummary[] = [],
  opts: DbOption & { gigKey?: string } = {},
): CalendarEventSummary | null {
  const sigStart = Date.parse(signal.startsAt);
  const sigEnd = Date.parse(signal.endsAt);
  const bufferMs = 60 * 60_000; // ±60 min tolerance
  const contactTokens = [signal.contactName, signal.contactHandle, signal.organization]
    .filter((v): v is string => Boolean(v && v.trim().length >= 2))
    .map(normalizeToken);

  const matchesEvent = (ev: CalendarEventSummary): boolean => {
    if (ev.extendedProperties?.gigradar_managed === "true") return false;
    const evStart = Date.parse(ev.startsAt);
    if (!Number.isFinite(evStart)) return false;
    const evEnd = ev.endsAt && Number.isFinite(Date.parse(ev.endsAt)) ? Date.parse(ev.endsAt) : evStart + 30 * 60_000;
    const overlaps = evStart <= sigEnd + bufferMs && evEnd >= sigStart - bufferMs;
    if (!overlaps) return false;
    const haystack = normalizeToken(
      [ev.summary ?? "", ev.organizer ?? "", ...(ev.attendees ?? [])].join(" "),
    );
    return contactTokens.some((tok) => tok && haystack.includes(tok));
  };

  for (const ev of existingEvents) {
    if (matchesEvent(ev)) return ev;
  }

  // Also check local scheduled interview_rounds in SQLite
  const db = opts.db ?? getDb();
  const rows = db
    .prepare(
      `SELECT id, gig_key, type, starts_at, external_uid, people FROM interview_rounds
       WHERE starts_at IS NOT NULL AND (outcome IS NULL OR outcome != 'cancelled')`,
    )
    .all() as {
    id: number;
    gig_key: string;
    type: string;
    starts_at: string;
    external_uid: string | null;
    people: string | null;
  }[];

  for (const row of rows) {
    const evStart = Date.parse(row.starts_at);
    if (!Number.isFinite(evStart)) continue;
    const evEnd = evStart + 45 * 60_000;
    const overlaps = evStart <= sigEnd + bufferMs && evEnd >= sigStart - bufferMs;
    if (!overlaps) continue;
    if (opts.gigKey && row.gig_key === opts.gigKey) {
      return { uid: row.external_uid ?? `round:${row.id}`, summary: row.type, startsAt: row.starts_at };
    }
    const peopleText = normalizeToken(row.people ?? "");
    if (contactTokens.some((tok) => tok && peopleText.includes(tok))) {
      return { uid: row.external_uid ?? `round:${row.id}`, summary: row.type, startsAt: row.starts_at };
    }
  }

  return null;
}

/**
 * Strict ownership guard: GigRadar only ever modifies or deletes calendar
 * events that carry explicit GigRadar-managed metadata.
 */
export function isGigRadarManagedEvent(
  event: { summary?: string; extendedProperties?: Record<string, string> } | null | undefined,
  expectedPlaceholderId?: string,
): boolean {
  if (!event) return false;
  const props = event.extendedProperties ?? {};
  if (props.gigradar_managed !== "true") return false;
  if (expectedPlaceholderId && props.gigradar_placeholder_id && props.gigradar_placeholder_id !== expectedPlaceholderId) {
    return false;
  }
  return true;
}

export function buildCalendarEventPayload(
  placeholder: CalendarPlaceholder,
  calendarId = "primary",
): GigRadarCalendarEventPayload {
  const who = placeholder.organization
    ? `${placeholder.contactName} (${placeholder.organization})`
    : placeholder.contactName;
  const kindLabel =
    placeholder.signalKind === "call"
      ? "Expected Call"
      : placeholder.signalKind === "message"
        ? "Expected Message"
        : "Expected Check-in";
  const summary = `${GIGRADAR_HOLD_PREFIX} ${kindLabel}: ${who}`;

  const descLines = [
    `Auto-created busy hold by GigRadar (${placeholder.windowKind} window: ${placeholder.windowLabel}).`,
    `Contact: ${who}${placeholder.contactHandle ? ` <${placeholder.contactHandle}>` : ""}`,
    `Source: ${placeholder.sourceChannel}${placeholder.sourceUrl ? ` (${placeholder.sourceUrl})` : ""}`,
    placeholder.gigKey ? `Gig: ${placeholder.gigKey}` : null,
    placeholder.prepContext ? `Prep context: ${placeholder.prepContext}` : null,
    placeholder.opener ? `Opener: ${placeholder.opener}` : null,
    `Placeholder ID: ${placeholder.id}`,
  ].filter(Boolean);

  return {
    calendarId,
    summary,
    description: descLines.join("\n"),
    startsAt: placeholder.startsAt,
    endsAt: placeholder.endsAt,
    timeZone: placeholder.timeZone ?? undefined,
    transparency: "opaque",
    extendedProperties: {
      gigradar_managed: "true",
      gigradar_placeholder_id: placeholder.id,
      gigradar_source_channel: placeholder.sourceChannel,
      ...(placeholder.gigKey ? { gigradar_gig_key: placeholder.gigKey } : {}),
    },
  };
}

/**
 * Google Calendar v3 adapter with `sendUpdates=none`, `transparency=opaque`,
 * and strict GigRadar metadata verification on delete.
 */
export function createGoogleCalendarAdapter(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): CalendarWriteAdapter {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
  };
  return {
    async createEvent(payload) {
      const calId = encodeURIComponent(payload.calendarId);
      const url = `https://www.googleapis.com/calendar/v3/calendars/${calId}/events?sendUpdates=none`;
      const resp = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          summary: payload.summary,
          description: payload.description,
          start: { dateTime: payload.startsAt, ...(payload.timeZone ? { timeZone: payload.timeZone } : {}) },
          end: { dateTime: payload.endsAt, ...(payload.timeZone ? { timeZone: payload.timeZone } : {}) },
          transparency: payload.transparency,
          extendedProperties: { private: payload.extendedProperties },
        }),
      });
      if (!resp.ok) throw new Error(`Google Calendar create returned HTTP ${resp.status}.`);
      const data = (await resp.json()) as { id: string; htmlLink?: string };
      return { eventId: data.id, htmlLink: data.htmlLink };
    },
    async getEvent(calendarId, eventId) {
      const calId = encodeURIComponent(calendarId);
      const evId = encodeURIComponent(eventId);
      const url = `https://www.googleapis.com/calendar/v3/calendars/${calId}/events/${evId}`;
      const resp = await fetchImpl(url, { headers });
      if (resp.status === 404 || resp.status === 410) return null;
      if (!resp.ok) throw new Error(`Google Calendar read returned HTTP ${resp.status}.`);
      const data = (await resp.json()) as {
        id: string;
        summary?: string;
        extendedProperties?: { private?: Record<string, string> };
      };
      return {
        eventId: data.id,
        summary: data.summary,
        extendedProperties: data.extendedProperties?.private ?? {},
      };
    },
    async deleteEvent(calendarId, eventId) {
      const calId = encodeURIComponent(calendarId);
      const evId = encodeURIComponent(eventId);
      const url = `https://www.googleapis.com/calendar/v3/calendars/${calId}/events/${evId}?sendUpdates=none`;
      const resp = await fetchImpl(url, { method: "DELETE", headers });
      if (resp.status === 404 || resp.status === 410) return;
      if (!resp.ok) throw new Error(`Google Calendar delete returned HTTP ${resp.status}.`);
    },
  };
}

function mapPlaceholderRow(row: Record<string, unknown>): CalendarPlaceholder {
  return {
    id: String(row.id),
    dedupeKey: String(row.dedupe_key),
    status: row.status as PlaceholderStatus,
    contactName: String(row.contact_name),
    contactHandle: (row.contact_handle as string | null) ?? null,
    organization: (row.organization as string | null) ?? null,
    signalKind: row.signal_kind as SignalKind,
    windowKind: row.window_kind as WindowKind,
    windowLabel: String(row.window_label),
    startsAt: String(row.starts_at),
    endsAt: String(row.ends_at),
    timeZone: (row.time_zone as string | null) ?? null,
    busyHold: Number(row.busy_hold) === 1,
    sourceChannel: row.source_channel as SignalChannel,
    sourceThreadId: (row.source_thread_id as string | null) ?? null,
    sourceMessageId: (row.source_message_id as string | null) ?? null,
    sourceUrl: (row.source_url as string | null) ?? null,
    gigKey: (row.gig_key as string | null) ?? null,
    prepContext: (row.prep_context as string | null) ?? null,
    opener: (row.opener as string | null) ?? null,
    rawExcerpt: (row.raw_excerpt as string | null) ?? null,
    calendarId: (row.calendar_id as string | null) ?? null,
    calendarEventId: (row.calendar_event_id as string | null) ?? null,
    calendarHtmlLink: (row.calendar_html_link as string | null) ?? null,
    gigradarManaged: Number(row.gigradar_managed) === 1,
    reconciledEventUid: (row.reconciled_event_uid as string | null) ?? null,
    cardeaHandoffId: (row.cardea_handoff_id as string | null) ?? null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function appendAuditLog(
  placeholderId: string,
  action: string,
  opts: { dryRun?: boolean; actor?: string; detail?: string; db?: ReturnType<typeof getDb>; now?: string },
): void {
  const db = opts.db ?? getDb();
  db.prepare(
    `INSERT INTO calendar_placeholder_audit_log (placeholder_id, action, dry_run, actor, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    placeholderId,
    action,
    opts.dryRun ? 1 : 0,
    opts.actor ?? "gigradar",
    opts.detail ?? null,
    opts.now ?? new Date().toISOString(),
  );
}

function computeDedupeKey(input: UnscheduledCallSignalInput, detected: DetectedCallSignal): string {
  const day = detected.startsAt.slice(0, 10);
  const contact = normalizeToken(detected.contactName || input.contactHandle || "unknown");
  if (input.threadId) {
    return `${input.channel}:thread:${input.threadId}:${day}`;
  }
  return `${contact}:${day}:${detected.signalKind}`;
}

export function getCalendarPlaceholder(id: string, { db = getDb() }: DbOption = {}): CalendarPlaceholder | undefined {
  const row = db.prepare("SELECT * FROM calendar_placeholders WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapPlaceholderRow(row) : undefined;
}

function hasEnded(ph: Pick<CalendarPlaceholder, "endsAt">, nowMs: number): boolean {
  return Date.parse(ph.endsAt) < nowMs;
}

/**
 * Why a `proposed` hold is not worth showing: its window is over, or its
 * sender is automated. Undefined for a hold the owner or a calendar has
 * already acted on, and for a live one.
 */
function staleReason(ph: CalendarPlaceholder, nowMs: number): "expired" | "automated" | undefined {
  if (ph.status !== "proposed") return undefined;
  if (hasEnded(ph, nowMs)) return "expired";
  return isAutomatedSender(ph.contactHandle) ? "automated" : undefined;
}

/**
 * Placeholders, soonest first. `activeOnly` gives the holds that still mean
 * something at `now`: open, not over, and not proposed from an automated
 * sender's mail (#464). `includeExpired` keeps the ones that are over or
 * automated, for matching a late calendar invite against them.
 */
export function listCalendarPlaceholders(
  opts: DbOption & { activeOnly?: boolean; includeExpired?: boolean; gigKey?: string; limit?: number; now?: string } = {},
): CalendarPlaceholder[] {
  const db = opts.db ?? getDb();
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (opts.activeOnly) {
    clauses.push("status IN ('proposed', 'active', 'confirmed', 'handed_to_cardea')");
  }
  if (opts.gigKey) {
    clauses.push("gig_key = ?");
    params.push(opts.gigKey);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(`SELECT * FROM calendar_placeholders ${where} ORDER BY starts_at ASC, created_at DESC`)
    .all(...params) as Record<string, unknown>[];
  const nowMs = opts.now ? Date.parse(opts.now) : Date.now();
  let placeholders = rows.map(mapPlaceholderRow);
  if (opts.activeOnly && !opts.includeExpired) {
    placeholders = placeholders.filter((ph) => !hasEnded(ph, nowMs) && !staleReason(ph, nowMs));
  }
  return opts.limit ? placeholders.slice(0, Math.max(1, Math.min(200, Math.floor(opts.limit)))) : placeholders;
}

export interface StaleHoldCounts {
  /** `proposed` holds whose window is over. */
  expired: number;
  /** `proposed` holds still ahead that came from an automated sender. */
  automated: number;
}

function staleHolds(db: ReturnType<typeof getDb>, now: string) {
  const rows = db.prepare("SELECT * FROM calendar_placeholders WHERE status = 'proposed'").all() as Record<string, unknown>[];
  return rows.map(mapPlaceholderRow).flatMap((placeholder) => {
    const reason = staleReason(placeholder, Date.parse(now));
    return reason ? [{ placeholder, reason }] : [];
  });
}

function countHolds(holds: { reason: "expired" | "automated" }[]): StaleHoldCounts {
  const expired = holds.filter(({ reason }) => reason === "expired").length;
  return { expired, automated: holds.length - expired };
}

/** How many holds dismissStaleCalendarPlaceholders() would clear. */
export function countStaleCalendarPlaceholders(
  { db = getDb(), now = new Date().toISOString() }: DbOption & { now?: string } = {},
): StaleHoldCounts {
  return countHolds(staleHolds(db, now));
}

/**
 * Dismisses every `proposed` hold that is over or came from an automated
 * sender, with one audit row each (#464). Only `proposed` rows: they were
 * never written to a calendar, so nothing outside gigradar changes, and a
 * hold the owner confirmed or handed to Cardea is never touched.
 */
export function dismissStaleCalendarPlaceholders(
  { db = getDb(), now = new Date().toISOString(), actor = "owner" }: DbOption & { now?: string; actor?: string } = {},
): StaleHoldCounts {
  return withTransaction(db, () => {
    const holds = staleHolds(db, now);
    const dismiss = db.prepare("UPDATE calendar_placeholders SET status = 'dismissed', updated_at = ? WHERE id = ?");
    for (const { placeholder, reason } of holds) {
      dismiss.run(now, placeholder.id);
      appendAuditLog(placeholder.id, "dismissed", {
        actor,
        detail: reason === "expired" ? "Stale hold: its window is over" : "Proposed from an automated sender's mail",
        db,
        now,
      });
    }
    return countHolds(holds);
  });
}

export function listCalendarPlaceholderAuditLog(
  placeholderId?: string,
  { db = getDb(), limit = 50 }: DbOption & { limit?: number } = {},
): CalendarPlaceholderAuditEntry[] {
  const cap = Math.max(1, Math.min(200, Math.floor(limit)));
  const rows = placeholderId
    ? (db
        .prepare(
          `SELECT id, placeholder_id, action, dry_run, actor, detail, created_at
           FROM calendar_placeholder_audit_log WHERE placeholder_id = ? ORDER BY id DESC LIMIT ?`,
        )
        .all(placeholderId, cap) as Record<string, unknown>[])
    : (db
        .prepare(
          `SELECT id, placeholder_id, action, dry_run, actor, detail, created_at
           FROM calendar_placeholder_audit_log ORDER BY id DESC LIMIT ?`,
        )
        .all(cap) as Record<string, unknown>[]);
  return rows.map((r) => ({
    id: Number(r.id),
    placeholderId: String(r.placeholder_id),
    action: String(r.action),
    dryRun: Number(r.dry_run) === 1,
    actor: String(r.actor),
    detail: (r.detail as string | null) ?? null,
    createdAt: String(r.created_at),
  }));
}

export function listCardeaHandoffEvents(
  placeholderId?: string,
  { db = getDb() }: DbOption = {},
): CardeaHandoffEventRecord[] {
  const rows = placeholderId
    ? (db
        .prepare("SELECT * FROM cardea_handoff_events WHERE placeholder_id = ? ORDER BY created_at DESC")
        .all(placeholderId) as Record<string, unknown>[])
    : (db.prepare("SELECT * FROM cardea_handoff_events ORDER BY created_at DESC").all() as Record<string, unknown>[]);
  return rows.map((r) => ({
    id: String(r.id),
    placeholderId: String(r.placeholder_id),
    eventType: String(r.event_type),
    payload: JSON.parse(String(r.payload)) as CardeaPlaceholderHandoffPayload,
    deliveryState: r.delivery_state as "queued" | "delivered" | "failed",
    deliveryError: (r.delivery_error as string | null) ?? null,
    createdAt: String(r.created_at),
    deliveredAt: (r.delivered_at as string | null) ?? null,
  }));
}

export interface CreatePlaceholderOptions extends DbOption {
  config?: Pick<Config, "calendarWritePolicy" | "autoFire">;
  existingCalendarEvents?: CalendarEventSummary[];
  calendarAdapter?: CalendarWriteAdapter;
  dryRun?: boolean;
  actor?: string;
  cardeaApiUrl?: string;
  fetchImpl?: typeof fetch;
  now?: string;
}

export type CreatePlaceholderResult =
  | { action: "ignored_no_signal" }
  | { action: "ignored_past_window"; endsAt: string }
  | { action: "skipped_existing_event"; matchedEvent: CalendarEventSummary }
  | {
      action: "created" | "updated" | "dry_run";
      placeholder: CalendarPlaceholder;
      calendarSynced: boolean;
      cardeaHandoff?: CardeaHandoffEventRecord;
    };

/**
 * End-to-end detector + idempotent placeholder/blocker creator.
 * Respects `calendarWritePolicy`, `autoFire.killSwitch`, and `dryRun`.
 */
export async function createOrUpdateCalendarPlaceholder(
  input: UnscheduledCallSignalInput,
  opts: CreatePlaceholderOptions = {},
): Promise<CreatePlaceholderResult> {
  const db = opts.db ?? getDb();
  const policy = opts.config?.calendarWritePolicy ?? {};
  const detected = detectUnscheduledCallSignal(input, policy.defaultDurationMinutes ?? 30);
  if (!detected) return { action: "ignored_no_signal" };

  const matched = hasMatchingCalendarEvent(detected, opts.existingCalendarEvents ?? [], {
    db,
    gigKey: input.gigKey,
  });
  if (matched) return { action: "skipped_existing_event", matchedEvent: matched };

  const now = opts.now ?? new Date().toISOString();
  // Mail read days late can promise a call that is already over.
  if (hasEnded(detected, Date.parse(now))) return { action: "ignored_past_window", endsAt: detected.endsAt };
  const dedupeKey = computeDedupeKey(input, detected);
  const existingRow = db
    .prepare("SELECT * FROM calendar_placeholders WHERE dedupe_key = ?")
    .get(dedupeKey) as Record<string, unknown> | undefined;

  const isDryRun = Boolean(opts.dryRun || policy.mode === "dry-run");
  const killSwitch = Boolean(opts.config?.autoFire?.killSwitch);
  const calendarId = policy.calendarId ?? "primary";

  if (isDryRun && !existingRow) {
    const previewId = `dryrun-${crypto.randomUUID().slice(0, 8)}`;
    const preview: CalendarPlaceholder = {
      id: previewId,
      dedupeKey,
      status: "proposed",
      contactName: detected.contactName,
      contactHandle: detected.contactHandle ?? null,
      organization: detected.organization ?? null,
      signalKind: detected.signalKind,
      windowKind: detected.windowKind,
      windowLabel: detected.windowLabel,
      startsAt: detected.startsAt,
      endsAt: detected.endsAt,
      timeZone: detected.timeZone,
      busyHold: true,
      sourceChannel: input.channel,
      sourceThreadId: input.threadId ?? null,
      sourceMessageId: input.messageId ?? null,
      sourceUrl: input.sourceUrl ?? null,
      gigKey: input.gigKey ?? null,
      prepContext: input.prepContext ?? null,
      opener: input.opener ?? null,
      rawExcerpt: detected.rawExcerpt,
      calendarId,
      calendarEventId: null,
      calendarHtmlLink: null,
      gigradarManaged: true,
      reconciledEventUid: null,
      cardeaHandoffId: null,
      createdAt: now,
      updatedAt: now,
    };
    appendAuditLog(previewId, "dry_run_propose", {
      dryRun: true,
      actor: opts.actor,
      detail: `Would create placeholder for ${detected.contactName} (${detected.windowLabel})`,
      db,
      now,
    });
    return { action: "dry_run", placeholder: preview, calendarSynced: false };
  }

  let placeholderId: string;
  let resultAction: "created" | "updated";

  if (existingRow) {
    placeholderId = String(existingRow.id);
    resultAction = "updated";
    db.prepare(
      `UPDATE calendar_placeholders SET
         contact_name = ?, contact_handle = coalesce(?, contact_handle),
         organization = coalesce(?, organization),
         window_kind = ?, window_label = ?, starts_at = ?, ends_at = ?, time_zone = ?,
         source_url = coalesce(?, source_url), gig_key = coalesce(?, gig_key),
         prep_context = coalesce(?, prep_context), opener = coalesce(?, opener),
         raw_excerpt = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      detected.contactName,
      detected.contactHandle ?? null,
      detected.organization ?? null,
      detected.windowKind,
      detected.windowLabel,
      detected.startsAt,
      detected.endsAt,
      detected.timeZone,
      input.sourceUrl ?? null,
      input.gigKey ?? null,
      input.prepContext ?? null,
      input.opener ?? null,
      detected.rawExcerpt,
      now,
      placeholderId,
    );
    appendAuditLog(placeholderId, "updated", {
      actor: opts.actor,
      detail: `Updated window to ${detected.windowLabel} (${detected.startsAt})`,
      db,
      now,
    });
  } else {
    placeholderId = `ph-${crypto.randomUUID()}`;
    resultAction = "created";
    db.prepare(
      `INSERT INTO calendar_placeholders (
         id, dedupe_key, status, contact_name, contact_handle, organization,
         signal_kind, window_kind, window_label, starts_at, ends_at, time_zone,
         busy_hold, source_channel, source_thread_id, source_message_id, source_url,
         gig_key, prep_context, opener, raw_excerpt, calendar_id, gigradar_managed,
         created_at, updated_at
       ) VALUES (?, ?, 'proposed', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(
      placeholderId,
      dedupeKey,
      detected.contactName,
      detected.contactHandle ?? null,
      detected.organization ?? null,
      detected.signalKind,
      detected.windowKind,
      detected.windowLabel,
      detected.startsAt,
      detected.endsAt,
      detected.timeZone,
      input.channel,
      input.threadId ?? null,
      input.messageId ?? null,
      input.sourceUrl ?? null,
      input.gigKey ?? null,
      input.prepContext ?? null,
      input.opener ?? null,
      detected.rawExcerpt,
      calendarId,
      now,
      now,
    );
    appendAuditLog(placeholderId, "created", {
      actor: opts.actor,
      detail: `Detected ${detected.signalKind} from ${detected.contactName} (${detected.windowLabel})`,
      db,
      now,
    });
  }

  let placeholder = getCalendarPlaceholder(placeholderId, { db })!;
  let calendarSynced = false;

  if (policy.mode === "auto" && !isDryRun && !killSwitch && opts.calendarAdapter && !placeholder.calendarEventId) {
    const payload = buildCalendarEventPayload(placeholder, calendarId);
    const created = await opts.calendarAdapter.createEvent(payload);
    db.prepare(
      `UPDATE calendar_placeholders
       SET status = 'active', calendar_id = ?, calendar_event_id = ?, calendar_html_link = ?, updated_at = ?
       WHERE id = ?`,
    ).run(calendarId, created.eventId, created.htmlLink ?? null, now, placeholderId);
    appendAuditLog(placeholderId, "calendar_synced", {
      actor: opts.actor,
      detail: `Created tagged busy hold ${created.eventId} on ${calendarId}`,
      db,
      now,
    });
    placeholder = getCalendarPlaceholder(placeholderId, { db })!;
    calendarSynced = true;
  } else if (policy.mode === "auto" && killSwitch) {
    appendAuditLog(placeholderId, "calendar_sync_blocked_kill_switch", {
      actor: opts.actor,
      detail: "Skipped external calendar write because autoFire.killSwitch is enabled",
      db,
      now,
    });
  }

  let cardeaHandoff: CardeaHandoffEventRecord | undefined;
  if (policy.autoHandoffToCardea && !isDryRun && !killSwitch && !placeholder.cardeaHandoffId) {
    const handoff = await handPlaceholderToCardea(placeholderId, {
      db,
      actor: opts.actor,
      cardeaApiUrl: opts.cardeaApiUrl,
      fetchImpl: opts.fetchImpl,
      now,
    });
    cardeaHandoff = handoff.event;
    placeholder = handoff.placeholder;
  }

  return { action: resultAction, placeholder, calendarSynced, cardeaHandoff };
}

/**
 * Safely deletes a GigRadar-owned calendar event, refusing to touch any event
 * that does not carry explicit GigRadar-managed metadata.
 */
async function safeDeleteGigRadarCalendarEvent(
  placeholder: CalendarPlaceholder,
  calendarAdapter: CalendarWriteAdapter,
  opts: { db: ReturnType<typeof getDb>; actor?: string; now: string },
): Promise<void> {
  if (!placeholder.calendarEventId) return;
  const calendarId = placeholder.calendarId ?? "primary";
  const remote = await calendarAdapter.getEvent(calendarId, placeholder.calendarEventId);
  if (!remote) return;
  if (!isGigRadarManagedEvent(remote, placeholder.id)) {
    appendAuditLog(placeholder.id, "calendar_delete_refused_unmanaged", {
      actor: opts.actor,
      detail: `Refused to delete non-GigRadar calendar event ${placeholder.calendarEventId}`,
      db: opts.db,
      now: opts.now,
    });
    throw new Error(
      `Refused to delete calendar event ${placeholder.calendarEventId}: event is not tagged as GigRadar-managed.`,
    );
  }
  await calendarAdapter.deleteEvent(calendarId, placeholder.calendarEventId);
  appendAuditLog(placeholder.id, "calendar_event_deleted", {
    actor: opts.actor,
    detail: `Deleted GigRadar-managed event ${placeholder.calendarEventId} from ${calendarId}`,
    db: opts.db,
    now: opts.now,
  });
}

/**
 * Reconciles a subsequent formal calendar invite against active GigRadar
 * placeholders so the real invite replaces the placeholder without duplicates.
 */
export async function reconcileCalendarInvite(
  invite: {
    uid: string;
    startsAt: string;
    endsAt?: string;
    summary?: string;
    organizer?: string;
    attendees?: string[];
    gigKey?: string;
    threadId?: string;
  },
  opts: DbOption & { calendarAdapter?: CalendarWriteAdapter; actor?: string; now?: string } = {},
): Promise<CalendarPlaceholder[]> {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  const inviteStart = Date.parse(invite.startsAt);
  if (!Number.isFinite(inviteStart)) return [];
  const inviteEnd =
    invite.endsAt && Number.isFinite(Date.parse(invite.endsAt)) ? Date.parse(invite.endsAt) : inviteStart + 45 * 60_000;
  const windowToleranceMs = 2 * 3_600_000; // ±2 hours for vague windows

  const haystack = normalizeToken(
    [invite.summary ?? "", invite.organizer ?? "", ...(invite.attendees ?? [])].join(" "),
  );

  const candidates = listCalendarPlaceholders({ db, activeOnly: true, includeExpired: true });
  const reconciled: CalendarPlaceholder[] = [];

  for (const ph of candidates) {
    const phStart = Date.parse(ph.startsAt);
    const phEnd = Date.parse(ph.endsAt);
    const timeOverlaps = inviteStart <= phEnd + windowToleranceMs && inviteEnd >= phStart - windowToleranceMs;
    if (!timeOverlaps) continue;

    const contactTokens = [ph.contactName, ph.contactHandle, ph.organization]
      .filter((v): v is string => Boolean(v && v.trim().length >= 2))
      .map(normalizeToken);
    const matchesContact = contactTokens.some((tok) => tok && haystack.includes(tok));
    const matchesGig = Boolean(invite.gigKey && ph.gigKey && invite.gigKey === ph.gigKey);
    const matchesThread = Boolean(invite.threadId && ph.sourceThreadId && invite.threadId === ph.sourceThreadId);

    if (!matchesContact && !matchesGig && !matchesThread) continue;

    if (ph.calendarEventId && opts.calendarAdapter) {
      await safeDeleteGigRadarCalendarEvent(ph, opts.calendarAdapter, { db, actor: opts.actor, now });
    }

    db.prepare(
      `UPDATE calendar_placeholders
       SET status = 'reconciled', reconciled_event_uid = ?, calendar_event_id = NULL, updated_at = ?
       WHERE id = ?`,
    ).run(invite.uid, now, ph.id);

    appendAuditLog(ph.id, "reconciled", {
      actor: opts.actor,
      detail: `Replaced by formal calendar invite ${invite.uid}`,
      db,
      now,
    });

    const updated = getCalendarPlaceholder(ph.id, { db })!;
    if (ph.cardeaHandoffId) {
      recordCardeaEvent(updated, "gigradar.calendar_placeholder.reconciled", { db, now });
    }
    reconciled.push(updated);
  }

  return reconciled;
}

/**
 * Confirms a placeholder (and optionally writes it to the external calendar if
 * an adapter is provided and it hasn't been synced yet).
 */
export async function confirmCalendarPlaceholder(
  id: string,
  opts: DbOption & { calendarAdapter?: CalendarWriteAdapter; actor?: string; now?: string } = {},
): Promise<CalendarPlaceholder> {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  const existing = getCalendarPlaceholder(id, { db });
  if (!existing) throw new Error(`Calendar placeholder not found: ${id}`);

  let calendarEventId = existing.calendarEventId;
  let calendarHtmlLink = existing.calendarHtmlLink;
  const calendarId = existing.calendarId ?? "primary";

  if (!calendarEventId && opts.calendarAdapter) {
    const payload = buildCalendarEventPayload(existing, calendarId);
    const created = await opts.calendarAdapter.createEvent(payload);
    calendarEventId = created.eventId;
    calendarHtmlLink = created.htmlLink ?? null;
  }

  db.prepare(
    `UPDATE calendar_placeholders
     SET status = 'confirmed', calendar_id = ?, calendar_event_id = ?, calendar_html_link = ?, updated_at = ?
     WHERE id = ?`,
  ).run(calendarId, calendarEventId, calendarHtmlLink, now, id);

  appendAuditLog(id, "confirmed", {
    actor: opts.actor ?? "owner",
    detail: calendarEventId ? `Confirmed with calendar event ${calendarEventId}` : "Confirmed locally",
    db,
    now,
  });

  return getCalendarPlaceholder(id, { db })!;
}

/**
 * Clean undo / dismiss: removes the GigRadar-owned calendar event (if any) and
 * marks the placeholder dismissed. Never edits or deletes non-GigRadar events.
 */
export async function removeCalendarPlaceholder(
  id: string,
  opts: DbOption & { calendarAdapter?: CalendarWriteAdapter; actor?: string; now?: string } = {},
): Promise<CalendarPlaceholder> {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  const existing = getCalendarPlaceholder(id, { db });
  if (!existing) throw new Error(`Calendar placeholder not found: ${id}`);

  if (existing.calendarEventId && opts.calendarAdapter) {
    await safeDeleteGigRadarCalendarEvent(existing, opts.calendarAdapter, { db, actor: opts.actor, now });
  }

  db.prepare(
    `UPDATE calendar_placeholders
     SET status = 'dismissed', calendar_event_id = NULL, updated_at = ?
     WHERE id = ?`,
  ).run(now, id);

  appendAuditLog(id, "dismissed", {
    actor: opts.actor ?? "owner",
    detail: "Placeholder cleared / undone",
    db,
    now,
  });

  const updated = getCalendarPlaceholder(id, { db })!;
  if (existing.cardeaHandoffId) {
    recordCardeaEvent(updated, "gigradar.calendar_placeholder.cleared", { db, now });
  }
  return updated;
}

function recordCardeaEvent(
  placeholder: CalendarPlaceholder,
  eventType: CardeaPlaceholderHandoffPayload["eventType"],
  opts: { db: ReturnType<typeof getDb>; now: string },
): CardeaHandoffEventRecord {
  const id = `ch-${crypto.randomUUID()}`;
  const payload: CardeaPlaceholderHandoffPayload = {
    schemaVersion: CARDEA_HANDOFF_SCHEMA_VERSION,
    eventType,
    emittedAt: opts.now,
    placeholderId: placeholder.id,
    status: placeholder.status,
    contact: {
      name: placeholder.contactName,
      handle: placeholder.contactHandle,
      organization: placeholder.organization,
    },
    window: {
      kind: placeholder.windowKind,
      label: placeholder.windowLabel,
      startsAt: placeholder.startsAt,
      endsAt: placeholder.endsAt,
      timeZone: placeholder.timeZone,
    },
    busyHold: placeholder.busyHold,
    prepContext: placeholder.prepContext,
    opener: placeholder.opener,
    gigKey: placeholder.gigKey,
    sourceRef: {
      channel: placeholder.sourceChannel,
      threadId: placeholder.sourceThreadId,
      messageId: placeholder.sourceMessageId,
      url: placeholder.sourceUrl,
    },
    calendarRef: {
      calendarId: placeholder.calendarId,
      eventId: placeholder.calendarEventId,
    },
    requestedCapabilities: ["cross_calendar_block", "receptionist_answer"],
  };

  opts.db
    .prepare(
      `INSERT INTO cardea_handoff_events (id, placeholder_id, event_type, payload, delivery_state, created_at)
       VALUES (?, ?, ?, ?, 'queued', ?)`,
    )
    .run(id, placeholder.id, eventType, JSON.stringify(payload), opts.now);

  return {
    id,
    placeholderId: placeholder.id,
    eventType,
    payload,
    deliveryState: "queued",
    deliveryError: null,
    createdAt: opts.now,
    deliveredAt: null,
  };
}

/**
 * Emits a structured GigRadar <-> Cardea handoff event (PANT-2598 / PANT-2553)
 * so Cardea can own cross-calendar blocking and answering/joining the call.
 */
export async function handPlaceholderToCardea(
  id: string,
  opts: DbOption & {
    actor?: string;
    cardeaApiUrl?: string;
    fetchImpl?: typeof fetch;
    now?: string;
  } = {},
): Promise<{ placeholder: CalendarPlaceholder; event: CardeaHandoffEventRecord }> {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  const existing = getCalendarPlaceholder(id, { db });
  if (!existing) throw new Error(`Calendar placeholder not found: ${id}`);

  const event = recordCardeaEvent(existing, "gigradar.calendar_placeholder.handoff", { db, now });
  const cardeaAddress = (opts.cardeaApiUrl ?? process.env.CARDEA_API_URL)?.trim();
  const cardeaUrl = cardeaAddress && (directUrl(cardeaAddress) ?? cardeaAddress);

  if (cardeaUrl) {
    const doFetch = opts.fetchImpl ?? fetch;
    try {
      const resp = await doFetch(`${cardeaUrl.replace(/\/+$/, "")}/api/handoffs/calendar-placeholder`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(event.payload),
      });
      if (resp.ok) {
        db.prepare(
          `UPDATE cardea_handoff_events SET delivery_state = 'delivered', delivered_at = ? WHERE id = ?`,
        ).run(now, event.id);
        event.deliveryState = "delivered";
        event.deliveredAt = now;
      } else {
        const err = `Cardea returned HTTP ${resp.status}`;
        db.prepare(`UPDATE cardea_handoff_events SET delivery_state = 'failed', delivery_error = ? WHERE id = ?`).run(
          err,
          event.id,
        );
        event.deliveryState = "failed";
        event.deliveryError = err;
      }
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      db.prepare(`UPDATE cardea_handoff_events SET delivery_state = 'failed', delivery_error = ? WHERE id = ?`).run(
        err,
        event.id,
      );
      event.deliveryState = "failed";
      event.deliveryError = err;
    }
  }

  db.prepare(
    `UPDATE calendar_placeholders SET status = 'handed_to_cardea', cardea_handoff_id = ?, updated_at = ? WHERE id = ?`,
  ).run(event.id, now, id);

  appendAuditLog(id, "handed_to_cardea", {
    actor: opts.actor ?? "owner",
    detail: `Emitted Cardea handoff ${event.id} (${event.deliveryState})`,
    db,
    now,
  });

  return {
    placeholder: getCalendarPlaceholder(id, { db })!,
    event,
  };
}

/**
 * Synchronous local-DB helper for `recordInboxMessages` (which runs inside a
 * synchronous SQLite transaction): detects an unscheduled call/ping signal in
 * an incoming email and records a deduped `proposed` placeholder if no
 * matching calendar event/round exists.
 */
export function recordUnscheduledCallPlaceholderSync(
  input: UnscheduledCallSignalInput,
  { db = getDb(), now = new Date().toISOString() }: DbOption & { now?: string } = {},
): CalendarPlaceholder | null {
  const detected = detectUnscheduledCallSignal(input);
  if (!detected || hasEnded(detected, Date.parse(now))) return null;
  if (hasMatchingCalendarEvent(detected, [], { db, gigKey: input.gigKey })) return null;

  const dedupeKey = computeDedupeKey(input, detected);
  const existingRow = db
    .prepare("SELECT id FROM calendar_placeholders WHERE dedupe_key = ?")
    .get(dedupeKey) as { id: string } | undefined;

  if (existingRow) {
    db.prepare(
      `UPDATE calendar_placeholders SET
         window_kind = ?, window_label = ?, starts_at = ?, ends_at = ?,
         gig_key = coalesce(?, gig_key), raw_excerpt = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      detected.windowKind,
      detected.windowLabel,
      detected.startsAt,
      detected.endsAt,
      input.gigKey ?? null,
      detected.rawExcerpt,
      now,
      existingRow.id,
    );
    return getCalendarPlaceholder(existingRow.id, { db }) ?? null;
  }

  const placeholderId = `ph-${crypto.randomUUID()}`;
  db.prepare(
    `INSERT INTO calendar_placeholders (
       id, dedupe_key, status, contact_name, contact_handle, organization,
       signal_kind, window_kind, window_label, starts_at, ends_at, time_zone,
       busy_hold, source_channel, source_thread_id, source_message_id, source_url,
       gig_key, prep_context, opener, raw_excerpt, calendar_id, gigradar_managed,
       created_at, updated_at
     ) VALUES (?, ?, 'proposed', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 'primary', 1, ?, ?)`,
  ).run(
    placeholderId,
    dedupeKey,
    detected.contactName,
    detected.contactHandle ?? null,
    detected.organization ?? null,
    detected.signalKind,
    detected.windowKind,
    detected.windowLabel,
    detected.startsAt,
    detected.endsAt,
    detected.timeZone,
    input.channel,
    input.threadId ?? null,
    input.messageId ?? null,
    input.sourceUrl ?? null,
    input.gigKey ?? null,
    input.prepContext ?? null,
    input.opener ?? null,
    detected.rawExcerpt,
    now,
    now,
  );
  appendAuditLog(placeholderId, "created_from_inbox", {
    actor: "inbox-sync",
    detail: `Detected ${detected.signalKind} from ${detected.contactName} (${detected.windowLabel})`,
    db,
    now,
  });
  return getCalendarPlaceholder(placeholderId, { db }) ?? null;
}

/**
 * Synchronous local-DB reconciliation helper for `recordInboxMessages`: when a
 * formal `.ics` calendar invite arrives, marks matching active placeholders
 * `reconciled` so duplicates are never left behind.
 */
export function reconcileCalendarInviteSync(
  invite: {
    uid: string;
    startsAt: string;
    endsAt?: string;
    summary?: string;
    organizer?: string;
    attendees?: string[];
    gigKey?: string;
    threadId?: string;
  },
  { db = getDb(), now = new Date().toISOString() }: DbOption & { now?: string } = {},
): CalendarPlaceholder[] {
  const inviteStart = Date.parse(invite.startsAt);
  if (!Number.isFinite(inviteStart)) return [];
  const inviteEnd =
    invite.endsAt && Number.isFinite(Date.parse(invite.endsAt)) ? Date.parse(invite.endsAt) : inviteStart + 45 * 60_000;
  const windowToleranceMs = 2 * 3_600_000;
  const haystack = normalizeToken(
    [invite.summary ?? "", invite.organizer ?? "", ...(invite.attendees ?? [])].join(" "),
  );

  const candidates = listCalendarPlaceholders({ db, activeOnly: true, includeExpired: true });
  const reconciled: CalendarPlaceholder[] = [];
  for (const ph of candidates) {
    const phStart = Date.parse(ph.startsAt);
    const phEnd = Date.parse(ph.endsAt);
    if (!(inviteStart <= phEnd + windowToleranceMs && inviteEnd >= phStart - windowToleranceMs)) continue;
    const contactTokens = [ph.contactName, ph.contactHandle, ph.organization]
      .filter((v): v is string => Boolean(v && v.trim().length >= 2))
      .map(normalizeToken);
    const matchesContact = contactTokens.some((tok) => tok && haystack.includes(tok));
    const matchesGig = Boolean(invite.gigKey && ph.gigKey && invite.gigKey === ph.gigKey);
    const matchesThread = Boolean(invite.threadId && ph.sourceThreadId && invite.threadId === ph.sourceThreadId);
    if (!matchesContact && !matchesGig && !matchesThread) continue;

    db.prepare(
      `UPDATE calendar_placeholders
       SET status = 'reconciled', reconciled_event_uid = ?, updated_at = ?
       WHERE id = ?`,
    ).run(invite.uid, now, ph.id);
    appendAuditLog(ph.id, "reconciled_from_inbox", {
      actor: "inbox-sync",
      detail: `Replaced by formal calendar invite ${invite.uid}`,
      db,
      now,
    });
    const updated = getCalendarPlaceholder(ph.id, { db })!;
    if (ph.cardeaHandoffId) {
      recordCardeaEvent(updated, "gigradar.calendar_placeholder.reconciled", { db, now });
    }
    reconciled.push(updated);
  }
  return reconciled;
}

