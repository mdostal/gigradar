// Circleback meeting sync (PANT-2180): pulls the owner's recorded meetings
// from the Circleback API into the episode store, incrementally and
// idempotently, and keeps a markdown + JSON copy of each in the owner's
// data dir (never in the repo).
//
// The API key comes from config as an "env:VAR" reference resolved by
// loadConfig(); this module only receives the resolved value and never
// logs, returns or writes it.
import fs from "node:fs";
import path from "node:path";

import { getEpisodeCursor, setEpisodeCursor, upsertEpisode, findEpisode, type EpisodeParticipant } from "../store/episodes.js";
import type { DbOption } from "../store/gigs.js";

export const CIRCLEBACK_SOURCE = "circleback";
const DEFAULT_BASE_URL = "https://circleback.ai/api";
/** Meetings shorter than this (seconds) have no transcript worth fetching. */
const TRANSCRIPT_MIN_SECONDS = 15;

export interface CirclebackAttendee {
  name?: string | null;
  email?: string | null;
  title?: string | null;
  companyName?: string | null;
}

export interface CirclebackActionItem {
  id?: number | string;
  title?: string | null;
  description?: string | null;
  status?: string | null;
  assignee?: { name?: string | null } | null;
}

export interface CirclebackMeeting {
  id: string | number;
  name?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  duration?: number | null;
  status?: string | null;
  url?: string | null;
  notes?: string | null;
  privateNotes?: string | null;
  attendees?: CirclebackAttendee[] | null;
  actionItems?: CirclebackActionItem[] | null;
  tags?: unknown[] | null;
}

export interface CirclebackTranscriptLine {
  speaker?: string | null;
  text?: string | null;
  timestamp?: number | null;
}

export interface CirclebackSyncOptions extends DbOption {
  /** The resolved API key. Never logged or stored. */
  apiKey: string;
  /** Where the markdown/JSON copies go: `<dataDir>/episodes/circleback/`. Omit to keep episodes in the database only. */
  dataDir?: string | null;
  baseUrl?: string;
  fetchFn?: typeof fetch;
  /** Pause between API pages and detail calls (ms). Default 400. */
  pauseMs?: number;
  sleep?: (ms: number) => Promise<void>;
  maxPages?: number;
  /** Fetch every listed meeting's detail again, ignoring the cursor (a repair run). */
  full?: boolean;
  /** Meetings fetched at once. Default 2. */
  concurrency?: number;
  /** Retries of one call after HTTP 429 or 503. Default 4. */
  maxRetries?: number;
  /** First backoff when the response has no Retry-After (ms), doubled per retry. Default 1000. */
  retryBaseMs?: number;
  /** The longest single wait, Retry-After included (ms). Default 60000. */
  maxRetryDelayMs?: number;
  now?: string;
}

export interface CirclebackSyncResult {
  listed: number;
  fetched: number;
  inserted: number;
  updated: number;
  unchanged: number;
  /** Not READY yet; queued and fetched again on the next run. */
  pending: number;
  /** Will not become READY (failed, or too short to record); not fetched again. */
  unavailable: number;
  /** HTTP 429/503 responses that were waited out and retried. */
  retries: number;
  cursor: string | null;
  /** Meetings that failed this run; queued and fetched again on the next run. */
  failedIds: string[];
  errors: string[];
}

/** A stored retry entry: a meeting that failed or was pending, how many runs have tried it, and since when. */
interface RetryEntry {
  id: string;
  runs: number;
  since: string;
  /** Last seen not READY: a 404 while it processes does not count as gone. */
  pending?: boolean;
}

/** Runs after which a meeting the API reports gone (404/410) is dropped from the retry queue. */
const MAX_GONE_RUNS = 5;
/** Any queued meeting is dropped this long after it was first queued. */
const RETRY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const GONE_STATUSES = new Set([404, 410]);
/** A meeting still not READY this long after it was recorded is treated as unavailable. */
const PENDING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Statuses that mean the meeting will never be READY. Anything else not READY counts as pending. */
const UNAVAILABLE_STATUS = /FAIL|ERROR|CANCEL|UNAVAILABLE|EMPTY|DELETED|ABORT|TOO_SHORT/i;
const RETRY_STATUSES = new Set([429, 503]);

/** The cursor-table key holding the retry queue (JSON). */
export const CIRCLEBACK_RETRY_KEY = `${CIRCLEBACK_SOURCE}:retry`;

class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The `rel="next"` URL of a Link header, made absolute against the API origin. */
export function nextLink(header: string | null, baseUrl = DEFAULT_BASE_URL): string | null {
  if (!header) return null;
  for (const part of header.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="?next"?/i.exec(part);
    if (match?.[1]) return new URL(match[1], new URL(baseUrl).origin).toString();
  }
  return null;
}

/** A Retry-After header (seconds or an HTTP date) in ms from `nowMs`, or null when absent or unreadable. */
export function retryAfterMs(header: string | null, nowMs = Date.now()): number | null {
  const value = header?.trim();
  if (!value) return null;
  if (/^\d+(\.\d+)?$/.test(value)) return Math.round(Number(value) * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - nowMs);
}

/** Whether a meeting that is not READY may still become READY. */
export function meetingReadiness(meeting: CirclebackMeeting, nowMs = Date.now()): "ready" | "pending" | "unavailable" {
  const status = meeting.status?.trim();
  if (!status || status.toUpperCase() === "READY") return "ready";
  if (UNAVAILABLE_STATUS.test(status)) return "unavailable";
  if (typeof meeting.duration === "number" && meeting.duration > 0 && meeting.duration <= TRANSCRIPT_MIN_SECONDS) return "unavailable";
  const created = Date.parse(meeting.createdAt ?? "");
  if (!Number.isNaN(created) && nowMs - created > PENDING_MAX_AGE_MS) return "unavailable";
  return "pending";
}

function readRetryQueue(dbOpts: DbOption): RetryEntry[] {
  try {
    const parsed = JSON.parse(getEpisodeCursor(CIRCLEBACK_RETRY_KEY, dbOpts) ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((e): e is RetryEntry => !!e && typeof e.id === "string").map((e) => ({ id: e.id, runs: Number(e.runs) || 0, since: typeof e.since === "string" ? e.since : "", pending: e.pending === true })) : [];
  } catch {
    return [];
  }
}

/** Runs `task` over `items`, at most `limit` at a time. */
async function eachLimited<T>(items: T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await task(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
}

function meetingsOf(body: unknown): CirclebackMeeting[] {
  if (Array.isArray(body)) return body as CirclebackMeeting[];
  if (body && typeof body === "object") {
    for (const key of ["meetings", "data", "items"]) {
      const value = (body as Record<string, unknown>)[key];
      if (Array.isArray(value)) return value as CirclebackMeeting[];
    }
  }
  return [];
}

function transcriptOf(body: unknown): CirclebackTranscriptLine[] {
  if (Array.isArray(body)) return body as CirclebackTranscriptLine[];
  if (body && typeof body === "object") {
    for (const key of ["transcript", "data", "items"]) {
      const value = (body as Record<string, unknown>)[key];
      if (Array.isArray(value)) return value as CirclebackTranscriptLine[];
    }
  }
  return [];
}

function slug(text: string, max = 60): string {
  return (
    text
      .normalize("NFKD")
      .replace(/[^\w\s-]/g, "")
      .trim()
      .toLowerCase()
      .replace(/[\s_-]+/g, "-")
      .slice(0, max)
      .replace(/-+$/, "") || "meeting"
  );
}

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

/** The meeting as markdown: notes, private notes, action items, transcript. */
export function renderMeetingMarkdown(meeting: CirclebackMeeting, transcript: CirclebackTranscriptLine[]): string {
  const lines: string[] = [`# ${meeting.name?.trim() || "Untitled meeting"}`, ""];
  if (meeting.createdAt) lines.push(`- Date: ${meeting.createdAt}`);
  if (typeof meeting.duration === "number") lines.push(`- Duration: ${clock(meeting.duration)}`);
  const attendees = (meeting.attendees ?? []).filter((a) => a.name || a.email);
  if (attendees.length) {
    lines.push(`- Attendees: ${attendees.map((a) => [a.name, a.title && `(${a.title}${a.companyName ? `, ${a.companyName}` : ""})`].filter(Boolean).join(" ") || a.email).join("; ")}`);
  }
  lines.push("");
  if (meeting.notes?.trim()) lines.push("## Notes", "", meeting.notes.trim(), "");
  if (meeting.privateNotes?.trim()) lines.push("## Private Notes", "", meeting.privateNotes.trim(), "");
  const actions = meeting.actionItems ?? [];
  if (actions.length) {
    lines.push("## Action Items", "");
    for (const item of actions) {
      const who = item.assignee?.name ? ` (${item.assignee.name})` : "";
      const status = item.status ? ` [${item.status}]` : "";
      lines.push(`- ${item.title?.trim() || "(untitled)"}${who}${status}${item.description?.trim() ? `: ${item.description.trim()}` : ""}`);
    }
    lines.push("");
  }
  if (transcript.length) {
    lines.push("## Transcript", "");
    for (const line of transcript) {
      if (!line.text?.trim()) continue;
      lines.push(`- [${clock(line.timestamp ?? 0)}] **${line.speaker?.trim() || "Unknown"}:** ${line.text.trim()}`);
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export function meetingParticipants(meeting: CirclebackMeeting): EpisodeParticipant[] {
  const seen = new Set<string>();
  const out: EpisodeParticipant[] = [];
  for (const attendee of meeting.attendees ?? []) {
    const name = attendee.name?.trim() || attendee.email?.trim();
    if (!name) continue;
    const key = (attendee.email?.trim() || name).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, email: attendee.email?.trim() || null, title: attendee.title?.trim() || null, company: attendee.companyName?.trim() || null });
  }
  return out;
}

/** Writes `content` unless the file already holds exactly that. */
function writeIfChanged(file: string, content: string): void {
  try {
    if (fs.readFileSync(file, "utf8") === content) return;
  } catch {
    // not there yet
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o600 });
}

/**
 * Syncs meetings updated since the stored cursor (the latest `updatedAt`
 * seen). Listing pages are read until one holds nothing new; detail and
 * transcript are fetched only for a meeting that is new or changed, so a
 * second run with nothing new makes one list call and writes nothing.
 * Episodes are keyed by meeting id, so a re-run never duplicates one.
 *
 * HTTP 429/503 is waited out (Retry-After, else exponential backoff) and
 * retried; meetings that still fail get one more pass, one at a time, at
 * the end of the run. The cursor always moves to the newest meeting seen
 * (never back, a `full` run included); meetings that failed or are not
 * READY yet are kept in a retry queue and fetched by id on the next run.
 */
export async function syncCircleback(opts: CirclebackSyncOptions): Promise<CirclebackSyncResult> {
  if (!opts.apiKey?.trim()) throw new Error("Circleback sync needs an API key (episodes.circleback.apiKey, an env: reference)");
  const baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const fetchFn = opts.fetchFn ?? fetch;
  const sleep = opts.sleep ?? wait;
  const pauseMs = opts.pauseMs ?? 400;
  const maxPages = opts.maxPages ?? 25;
  const concurrency = opts.concurrency ?? 2;
  const maxRetries = opts.maxRetries ?? 4;
  const retryBaseMs = opts.retryBaseMs ?? 1000;
  const maxRetryDelayMs = opts.maxRetryDelayMs ?? 60_000;
  const nowMs = () => (opts.now ? Date.parse(opts.now) : Date.now());
  const dbOpts: DbOption = { db: opts.db };
  const stored = getEpisodeCursor(CIRCLEBACK_SOURCE, dbOpts);
  const cursor = opts.full ? null : stored;
  const queued = readRetryQueue(dbOpts);
  const headers = { Authorization: `Bearer ${opts.apiKey.trim()}`, Accept: "application/json", "User-Agent": "gigradar-episodes" };
  const result: CirclebackSyncResult = { listed: 0, fetched: 0, inserted: 0, updated: 0, unchanged: 0, pending: 0, unavailable: 0, retries: 0, cursor: stored, failedIds: [], errors: [] };

  /** `waitCapped`: wait at most the cap even when Retry-After asks for more (the listing has no later pass). */
  const get = async (url: string, waitCapped = false): Promise<{ body: unknown; link: string | null }> => {
    for (let attempt = 0; ; attempt++) {
      const response = await fetchFn(url, { headers });
      if (response.ok) return { body: await response.json(), link: response.headers.get("link") };
      // The status line only: a response body could echo request details.
      const error = new HttpError(`Circleback ${new URL(url).pathname} returned HTTP ${response.status}`, response.status);
      if (!RETRY_STATUSES.has(response.status) || attempt >= maxRetries) throw error;
      const delay = retryAfterMs(response.headers.get("retry-after")) ?? Math.min(retryBaseMs * 2 ** attempt, maxRetryDelayMs);
      // Asked to wait longer than we will: leave it to the end-of-run pass or the next run.
      if (delay > maxRetryDelayMs && !waitCapped) throw error;
      result.retries++;
      await sleep(Math.min(delay, maxRetryDelayMs));
    }
  };

  let latest = stored;
  const seen = (stamp: string | null | undefined) => {
    if (stamp && (!latest || stamp > latest)) latest = stamp;
  };
  const pendingIds = new Set<string>();
  const wanted = new Map<string, CirclebackMeeting>();
  let url: string | null = `${baseUrl}/meetings?ownership=All`;
  for (let page = 0; url && page < maxPages; page++) {
    if (page) await sleep(pauseMs);
    const { body, link } = await get(url, true);
    const meetings = meetingsOf(body);
    result.listed += meetings.length;
    let fresh = 0;
    for (const meeting of meetings) {
      if (meeting.id === undefined || meeting.id === null) continue;
      const id = String(meeting.id);
      const stamp = meeting.updatedAt ?? meeting.createdAt ?? "";
      const known = findEpisode(CIRCLEBACK_SOURCE, id, dbOpts);
      const readiness = meetingReadiness(meeting, nowMs());
      // Older than the cursor: stored already, or counted on an earlier run (a pending one sits in the retry queue).
      if (cursor && stamp && stamp <= cursor && (known || readiness !== "ready")) continue;
      fresh++;
      seen(stamp);
      if (readiness === "pending") pendingIds.add(id);
      if (readiness !== "ready") {
        result[readiness]++;
        continue;
      }
      wanted.set(id, meeting);
    }
    // Nothing on this page is new: older pages will not be either.
    if (!fresh && cursor) break;
    url = nextLink(link, baseUrl);
  }
  // Meetings that failed or were pending last run: fetched by id, as they may not be listed again.
  const retryOnly = new Set<string>();
  for (const entry of queued) {
    if (wanted.has(entry.id) || pendingIds.has(entry.id)) continue;
    wanted.set(entry.id, { id: entry.id });
    retryOnly.add(entry.id);
  }

  const failures = new Map<string, unknown>();
  const store = async (listed: CirclebackMeeting): Promise<void> => {
    const id = String(listed.id);
    try {
      await sleep(pauseMs);
      const detail = { ...listed, ...((await get(`${baseUrl}/meeting/${encodeURIComponent(id)}`)).body as CirclebackMeeting) };
      if (retryOnly.has(id)) {
        const readiness = meetingReadiness(detail, nowMs());
        if (readiness === "pending") pendingIds.add(id);
        if (readiness !== "ready") {
          result[readiness]++;
          failures.delete(id);
          return;
        }
      }
      let transcript: CirclebackTranscriptLine[] = [];
      if ((detail.duration ?? 0) > TRANSCRIPT_MIN_SECONDS) {
        await sleep(pauseMs);
        transcript = transcriptOf((await get(`${baseUrl}/meeting/${encodeURIComponent(id)}/transcript`)).body);
      }
      result.fetched++;
      const occurredAt = detail.createdAt ?? listed.createdAt ?? opts.now ?? new Date().toISOString();
      const title = detail.name?.trim() || "Untitled meeting";
      const body = renderMeetingMarkdown(detail, transcript);
      let filePath: string | null = null;
      if (opts.dataDir) {
        const dir = path.join(opts.dataDir, "episodes", CIRCLEBACK_SOURCE);
        const base = `${occurredAt.slice(0, 10)}_${slug(title)}_${id.slice(0, 8)}`;
        filePath = path.join(dir, `${base}.md`);
        writeIfChanged(filePath, body);
        writeIfChanged(path.join(dir, `${base}.json`), `${JSON.stringify({ meeting: detail, transcript }, null, 2)}\n`);
      }
      const { status } = upsertEpisode(
        {
          source: CIRCLEBACK_SOURCE,
          externalId: id,
          occurredAt,
          title,
          participants: meetingParticipants(detail),
          body,
          metadata: {
            url: detail.url ?? null,
            durationSeconds: detail.duration ?? null,
            actionItems: (detail.actionItems ?? []).map((item) => ({ title: item.title ?? "", assignee: item.assignee?.name ?? null, status: item.status ?? null })),
            notes: detail.notes ?? "",
            transcript: transcript.filter((line) => line.text?.trim()).map((line) => ({ speaker: line.speaker ?? null, text: line.text ?? "", startSec: line.timestamp ?? null })),
          },
          filePath,
        },
        { db: opts.db, now: opts.now },
      );
      result[status]++;
      seen(detail.updatedAt ?? listed.updatedAt ?? detail.createdAt ?? null);
      failures.delete(id);
    } catch (error) {
      failures.set(id, error);
    }
  };

  await eachLimited([...wanted.values()], concurrency, store);
  // Still rate limited after the backoff: one more pass, one at a time, once the rest is done.
  const limited = [...failures].filter(([, error]) => error instanceof HttpError && RETRY_STATUSES.has(error.status)).map(([id]) => wanted.get(id)!);
  if (limited.length) {
    await sleep(Math.min(retryBaseMs * 2 ** maxRetries, maxRetryDelayMs));
    await eachLimited(limited, 1, store);
  }

  for (const [id, error] of failures) {
    result.failedIds.push(id);
    result.errors.push(`meeting ${id}: ${error instanceof Error ? error.message : String(error)}`);
  }
  // Failed and pending meetings are fetched by id next run, so the cursor can always move on.
  // Rate limits and server errors never use up a meeting's runs; only "gone" or a month in the queue does.
  const previous = new Map(queued.map((entry) => [entry.id, entry]));
  const runAt = new Date(nowMs()).toISOString();
  const nextQueue: RetryEntry[] = [];
  for (const id of new Set([...result.failedIds, ...pendingIds])) {
    const before = previous.get(id);
    const since = before?.since || runAt;
    const error = failures.get(id);
    const pending = pendingIds.has(id) || (!!before?.pending && failures.has(id));
    const gone = !pending && error instanceof HttpError && GONE_STATUSES.has(error.status);
    const runs = gone ? (before?.runs ?? 0) + 1 : 0;
    const expired = nowMs() - Date.parse(since) > RETRY_MAX_AGE_MS;
    if (runs >= MAX_GONE_RUNS || expired) result.errors.push(`meeting ${id}: dropped from the retry queue (${expired ? "queued over 30 days" : `not found ${runs} runs running`})`);
    else nextQueue.push(pending ? { id, runs, since, pending } : { id, runs, since });
  }
  if (nextQueue.length || queued.length) setEpisodeCursor(CIRCLEBACK_RETRY_KEY, JSON.stringify(nextQueue), { db: opts.db, now: opts.now });
  if (latest && latest !== stored) setEpisodeCursor(CIRCLEBACK_SOURCE, latest, { db: opts.db, now: opts.now });
  result.cursor = latest;
  return result;
}
