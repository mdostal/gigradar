import { getValidAccessToken, loadTokenSet } from "../auth/oauth2.js";
import { GMAIL_SEND_PROVIDER, GMAIL_SEND_SCOPE } from "../auth/oauth-providers/gmail.js";
import { resolveOAuthClientCredentials } from "../auth/oauth-credentials.js";
import { sessionBackendFrom } from "../auth/session-backend.js";
import { ROUND_TYPE_LABELS, type RoundType } from "../store/round-types.js";
import type { RoundPerson } from "../store/interview-rounds.js";
import type { SourceConfig } from "../types.js";
import type { InterviewNotes } from "./interview-notes.js";
import { interviewNotesHref, roundActionLink } from "./interview-notes-links.js";
import { formatInZone } from "./zoned-time.js";

export interface CallBriefingInput {
  gigKey: string;
  roundId: number;
  title: string;
  company?: string | null;
  type: RoundType;
  startsAt?: string | null;
  endsAt?: string | null;
  timeZone?: string | null;
  meetingLink?: string | null;
  gigUrl?: string | null;
  people?: RoundPerson[];
  notes: InterviewNotes;
  /** Optional origin (e.g. http://127.0.0.1:3015) so links in calendars and emails are clickable. */
  baseUrl?: string | null;
}

export interface CallBriefingLinks {
  notesUrl: string;
  workspaceUrl: string;
  meetingUrl?: string;
  listingUrl?: string;
}

const MARKER_START = "--- GigRadar Call Cheatsheet ---";
const MARKER_END = "--- End GigRadar Call Cheatsheet ---";

function absoluteUrl(baseUrl: string | null | undefined, path: string): string {
  const trimmed = baseUrl?.trim().replace(/\/+$/u, "");
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return path;
  return `${trimmed}${path.startsWith("/") ? path : `/${path}`}`;
}

export function buildCallBriefingLinks(input: Pick<CallBriefingInput, "gigKey" | "roundId" | "meetingLink" | "gigUrl" | "baseUrl">): CallBriefingLinks {
  const notesPath = interviewNotesHref(input.gigKey, input.roundId);
  const workspacePath = `/gigs/${encodeURIComponent(input.gigKey)}/interview#round-${input.roundId}`;
  return {
    notesUrl: absoluteUrl(input.baseUrl, notesPath),
    workspaceUrl: absoluteUrl(input.baseUrl, workspacePath),
    meetingUrl: roundActionLink(input.meetingLink ?? null),
    listingUrl: roundActionLink(input.gigUrl ?? null),
  };
}

/**
 * Formats a compact, scannable call opener + cheatsheet + notes/pre-work links
 * block suitable for private calendar descriptions, self-emails, or clipboard.
 * Never includes private compensation floors (relies on `interviewNotes()`).
 */
export function formatCallBriefing(input: CallBriefingInput): string {
  const links = buildCallBriefingLinks(input);
  const label = ROUND_TYPE_LABELS[input.type];
  const headerOrg = input.company?.trim() ? `${input.company.trim()} — ` : "";
  const when = input.startsAt && input.timeZone
    ? `${formatInZone(input.startsAt, input.timeZone)} (${input.timeZone})`
    : input.startsAt ?? "Time TBD";

  const lines: string[] = [
    `${headerOrg}${input.title} (${label})`,
    `When: ${when}`,
    "",
    "LINKS & PRE-WORK",
    `- Cheatsheet & Notes: ${links.notesUrl}`,
    `- Round Workspace & Pre-Work: ${links.workspaceUrl}`,
  ];
  if (links.meetingUrl) lines.push(`- Call Link: ${links.meetingUrl}`);
  if (links.listingUrl) lines.push(`- Role Listing: ${links.listingUrl}`);

  lines.push(
    "",
    "CALL OPENERS",
    `- Open: ${input.notes.openers.openingLine}`,
    `- 30s Bridge: ${input.notes.openers.thirtySecondBridge}`,
    `- Close: ${input.notes.openers.closer}`,
  );

  if (input.notes.stories.length > 0) {
    lines.push("", "TOP PROOF STORIES");
    input.notes.stories.forEach((story, i) => lines.push(`${i + 1}. ${story}`));
  }

  if (input.notes.questions.length > 0) {
    lines.push("", "LIKELY QUESTIONS");
    for (const q of input.notes.questions) {
      lines.push(`- Q: ${q.question}`);
      if (q.answer) lines.push(`  A: ${q.answer}`);
    }
  }

  if (input.notes.questionsToAsk.length > 0) {
    lines.push("", "QUESTIONS TO ASK");
    for (const q of input.notes.questionsToAsk) lines.push(`- ${q}`);
  }

  lines.push("", "PAY POSITION");
  if (input.notes.postedPay) lines.push(`- Posted: ${input.notes.postedPay}`);
  if (input.notes.quote) lines.push(`- Target: ${input.notes.quote}`);
  lines.push(`- Line: ${input.notes.payLine}`);

  if (input.people && input.people.length > 0) {
    lines.push("", "PEOPLE ON THE CALL");
    for (const person of input.people) {
      const parts = [person.name, person.title, person.email].filter((p): p is string => Boolean(p?.trim()));
      if (parts.length > 0) lines.push(`- ${parts.join(" · ")}`);
    }
  }

  lines.push("", `STAGE TIP: ${input.notes.tip}`);
  return lines.join("\n");
}

function toIcsUtc(iso: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().replace(/[-:]/gu, "").replace(/\.\d{3}Z$/u, "Z");
}

function resolveEventWindow(startsAt?: string | null, endsAt?: string | null): { startUtc: string; endUtc: string } | null {
  if (!startsAt) return null;
  const start = new Date(startsAt);
  if (Number.isNaN(start.getTime())) return null;
  const endCandidate = endsAt ? new Date(endsAt) : new Date(start.getTime() + 30 * 60_000);
  const end = Number.isNaN(endCandidate.getTime()) || endCandidate <= start
    ? new Date(start.getTime() + 30 * 60_000)
    : endCandidate;
  const startUtc = toIcsUtc(start.toISOString());
  const endUtc = toIcsUtc(end.toISOString());
  return startUtc && endUtc ? { startUtc, endUtc } : null;
}

/**
 * One-click Google Calendar private companion event URL containing the call
 * openers, cheatsheet, and direct links to notes/pre-work. Contains zero
 * guest attendees so internal notes are never shared externally.
 */
export function buildGoogleCalendarPrepUrl(input: CallBriefingInput): string {
  const org = input.company?.trim() ? `${input.company.trim()} — ` : "";
  const title = `[Prep] ${org}${input.title} (${ROUND_TYPE_LABELS[input.type]})`;
  const details = formatCallBriefing(input);
  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: title,
    details,
  });
  const window = resolveEventWindow(input.startsAt, input.endsAt);
  if (window) params.set("dates", `${window.startUtc}/${window.endUtc}`);
  const meetingUrl = roundActionLink(input.meetingLink ?? null);
  if (meetingUrl) params.set("location", meetingUrl);
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

function escapeIcsText(value: string): string {
  return value
    .replace(/\\/gu, "\\\\")
    .replace(/;/gu, "\\;")
    .replace(/,/gu, "\\,")
    .replace(/\r?\n/gu, "\\n");
}

function foldIcsLine(line: string): string {
  const chunks: string[] = [];
  let current = "";
  for (const ch of line) {
    const limit = chunks.length === 0 ? 75 : 74;
    if (Buffer.byteLength(current + ch) > limit) {
      chunks.push(current);
      current = ch;
    } else {
      current += ch;
    }
  }
  if (current) chunks.push(current);
  return chunks.join("\r\n ");
}

/**
 * Builds a private RFC 5545 .ics calendar event containing the openers,
 * cheatsheet, and notes/pre-work links in DESCRIPTION. Deliberately emits no
 * ATTENDEE lines so importing it never emails or leaks prep to guests.
 */
export function buildPrivatePrepIcs(input: CallBriefingInput, now = new Date()): string {
  const org = input.company?.trim() ? `${input.company.trim()} — ` : "";
  const summary = `[Prep] ${org}${input.title} (${ROUND_TYPE_LABELS[input.type]})`;
  const description = formatCallBriefing(input);
  const stamp = toIcsUtc(now.toISOString()) ?? "20260101T000000Z";
  const window = resolveEventWindow(input.startsAt, input.endsAt) ?? {
    startUtc: stamp,
    endUtc: toIcsUtc(new Date(now.getTime() + 30 * 60_000).toISOString()) ?? stamp,
  };
  const meetingUrl = roundActionLink(input.meetingLink ?? null);
  const rawLines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//GigRadar//Call Cheatsheet//EN",
    "CALSCALE:GREGORIAN",
    "BEGIN:VEVENT",
    `UID:gigradar-prep-${input.roundId}@local`,
    `DTSTAMP:${stamp}`,
    `DTSTART:${window.startUtc}`,
    `DTEND:${window.endUtc}`,
    `SUMMARY:${escapeIcsText(summary)}`,
    `DESCRIPTION:${escapeIcsText(description)}`,
    ...(meetingUrl ? [`LOCATION:${escapeIcsText(meetingUrl)}`] : []),
    "CLASS:PRIVATE",
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return `${rawLines.map(foldIcsLine).join("\r\n")}\r\n`;
}

/**
 * Idempotently appends or replaces the delimited GigRadar Call Cheatsheet
 * block inside an existing calendar event description without clobbering
 * existing notes or conferencing details.
 */
export function mergeCalendarBriefingDescription(existingDescription: string | null | undefined, briefingText: string): string {
  const block = `${MARKER_START}\n${briefingText.trim()}\n${MARKER_END}`;
  const current = (existingDescription ?? "").trim();
  if (!current) return block;
  const startIdx = current.indexOf(MARKER_START);
  const endIdx = current.indexOf(MARKER_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = current.slice(0, startIdx).trimEnd();
    const after = current.slice(endIdx + MARKER_END.length).trimStart();
    return [before, block, after].filter(Boolean).join("\n\n");
  }
  return `${current}\n\n${block}`;
}

/**
 * Patches a linked Google Calendar event's description with the formatted
 * opener + cheatsheet + notes/pre-work links. Always sets `sendUpdates=none`
 * so updating a private or host calendar entry never blasts external guests.
 */
export async function patchGoogleCalendarEventDescription(opts: {
  accessToken: string;
  calendarId?: string;
  eventId: string;
  briefingText: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<{ eventId: string; htmlLink?: string }> {
  const doFetch = opts.fetchImpl ?? fetch;
  const calendarId = encodeURIComponent(opts.calendarId ?? "primary");
  const eventId = encodeURIComponent(opts.eventId);
  const baseUrl = `https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events/${eventId}`;
  const headers = { Authorization: `Bearer ${opts.accessToken}`, "Content-Type": "application/json" };

  const existingResp = await doFetch(baseUrl, { headers, signal: opts.signal });
  if (!existingResp.ok) throw new Error(`Google Calendar read returned HTTP ${existingResp.status}.`);
  const existing = await existingResp.json() as { description?: string };
  const merged = mergeCalendarBriefingDescription(existing.description, opts.briefingText);

  const patchResp = await doFetch(`${baseUrl}?sendUpdates=none`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ description: merged }),
    signal: opts.signal,
  });
  if (!patchResp.ok) throw new Error(`Google Calendar update returned HTTP ${patchResp.status}.`);
  const updated = await patchResp.json() as { id?: string; htmlLink?: string };
  return { eventId: updated.id ?? opts.eventId, htmlLink: updated.htmlLink };
}

function encodeUtf8Subject(subject: string): string {
  const clean = subject.replace(/[\r\n]+/gu, " ").trim();
  const words: string[] = [];
  let chunk = "";
  for (const ch of clean) {
    if (Buffer.byteLength(chunk + ch) > 42) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((word) => `=?UTF-8?B?${Buffer.from(word).toString("base64")}?=`).join("\r\n ");
}

/**
 * Emails the call opener + cheatsheet + direct links to notes/pre-work
 * strictly to the operator's own verified Gmail mailbox via GigRadar's
 * existing `gmail-send` OAuth connection (From: self, To: self — never guests).
 */
export async function sendSelfCallBriefingEmail(opts: {
  source: SourceConfig;
  briefing: CallBriefingInput;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<{ deliveredTo: string; messageId: string }> {
  const doFetch = opts.fetchImpl ?? fetch;
  const provider = GMAIL_SEND_PROVIDER;
  const backend = sessionBackendFrom(opts.source);
  const stored = await loadTokenSet(provider, opts.source.id, backend);
  if (!stored.scope.split(/\s+/u).includes(GMAIL_SEND_SCOPE)) {
    throw new Error("Enable Gmail sending in /config Mail settings before emailing a cheatsheet.");
  }
  const { clientId, clientSecret } = resolveOAuthClientCredentials(opts.source.id, provider);
  const token = await getValidAccessToken(provider, opts.source.id, backend, clientId, clientSecret);

  const identity = await doFetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: { Authorization: `Bearer ${token}` },
    signal: opts.signal,
  });
  if (!identity.ok) throw new Error("Gmail sending consent needs to be renewed in /config.");
  const { email, verified_email } = await identity.json() as { email?: string; verified_email?: boolean };
  if (!verified_email || !email) throw new Error("Gmail did not return a verified mailbox address.");

  const org = opts.briefing.company?.trim() ? `${opts.briefing.company.trim()} — ` : "";
  const subject = `[Call Cheatsheet] ${org}${opts.briefing.title} (${ROUND_TYPE_LABELS[opts.briefing.type]})`;
  const body = formatCallBriefing(opts.briefing);

  const raw = Buffer.from([
    `From: ${email}`,
    `To: ${email}`,
    `Subject: ${encodeUtf8Subject(subject)}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(body).toString("base64").match(/.{1,76}/gu)?.join("\r\n") ?? "",
  ].join("\r\n")).toString("base64url");

  const response = await doFetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ raw }),
    signal: opts.signal,
  });
  if (!response.ok) throw new Error(`Gmail send returned HTTP ${response.status}.`);
  const { id } = await response.json() as { id?: string };
  if (!id) throw new Error("Gmail did not return a delivery reference.");
  return { deliveredTo: email, messageId: id };
}
