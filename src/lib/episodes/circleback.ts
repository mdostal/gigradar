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
  now?: string;
}

export interface CirclebackSyncResult {
  listed: number;
  fetched: number;
  inserted: number;
  updated: number;
  unchanged: number;
  skipped: number;
  cursor: string | null;
  errors: string[];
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
 */
export async function syncCircleback(opts: CirclebackSyncOptions): Promise<CirclebackSyncResult> {
  if (!opts.apiKey?.trim()) throw new Error("Circleback sync needs an API key (episodes.circleback.apiKey, an env: reference)");
  const baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const fetchFn = opts.fetchFn ?? fetch;
  const sleep = opts.sleep ?? wait;
  const pauseMs = opts.pauseMs ?? 400;
  const maxPages = opts.maxPages ?? 25;
  const dbOpts: DbOption = { db: opts.db };
  const cursor = opts.full ? null : getEpisodeCursor(CIRCLEBACK_SOURCE, dbOpts);
  const headers = { Authorization: `Bearer ${opts.apiKey.trim()}`, Accept: "application/json", "User-Agent": "gigradar-episodes" };
  const result: CirclebackSyncResult = { listed: 0, fetched: 0, inserted: 0, updated: 0, unchanged: 0, skipped: 0, cursor, errors: [] };

  const get = async (url: string): Promise<{ body: unknown; link: string | null }> => {
    const response = await fetchFn(url, { headers });
    // The status line only: a response body could echo request details.
    if (!response.ok) throw new Error(`Circleback ${new URL(url).pathname} returned HTTP ${response.status}`);
    return { body: await response.json(), link: response.headers.get("link") };
  };

  const wanted: CirclebackMeeting[] = [];
  let url: string | null = `${baseUrl}/meetings?ownership=All`;
  for (let page = 0; url && page < maxPages; page++) {
    if (page) await sleep(pauseMs);
    const { body, link } = await get(url);
    const meetings = meetingsOf(body);
    result.listed += meetings.length;
    let fresh = 0;
    for (const meeting of meetings) {
      if (meeting.id === undefined || meeting.id === null) continue;
      const stamp = meeting.updatedAt ?? meeting.createdAt ?? "";
      const known = findEpisode(CIRCLEBACK_SOURCE, String(meeting.id), dbOpts);
      if (known && cursor && stamp && stamp <= cursor) continue;
      if (meeting.status && meeting.status !== "READY") {
        result.skipped++;
        continue;
      }
      fresh++;
      wanted.push(meeting);
    }
    // Nothing on this page is new: older pages will not be either.
    if (!fresh && cursor) break;
    url = nextLink(link, baseUrl);
  }

  let latest = cursor;
  for (const listed of wanted) {
    const id = String(listed.id);
    try {
      await sleep(pauseMs);
      const detail = { ...listed, ...((await get(`${baseUrl}/meeting/${encodeURIComponent(id)}`)).body as CirclebackMeeting) };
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
      const stamp = detail.updatedAt ?? listed.updatedAt ?? detail.createdAt ?? null;
      if (stamp && (!latest || stamp > latest)) latest = stamp;
    } catch (error) {
      result.errors.push(`meeting ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // The cursor only moves when every wanted meeting was stored, so a failed one is retried next run.
  if (latest && latest !== cursor && !result.errors.length) setEpisodeCursor(CIRCLEBACK_SOURCE, latest, { db: opts.db, now: opts.now });
  result.cursor = result.errors.length ? cursor : latest;
  return result;
}
