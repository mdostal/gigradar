import { recordStuckSubmission } from "../apply/stuck.js";
import { finishReservation } from "./apply-reservations.js";
import { evaluateCompanyCap } from "../apply/company-caps.js";
import { deriveApplicationTags, type TagsProvenance } from "../accounts/application-tags.js";
import type { PlatformAliases } from "../accounts/platforms.js";
import type { Config, Gig } from "../types.js";
import { listingIdentity } from "./listing-identity.js";
import { payMarkers, type PayMarkerFields } from "../matching/pay-unknown.js";
import { sourceForUrls, type SourceHosts } from "../sources/source-for-url.js";
export { listingIdentity } from "./listing-identity.js";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { sameCompanyRole, splitLedgerNote } from "../apply/dedupe.js";
import { jobIdentities, resolveJobUrl } from "../apply/job-url.js";
import { linkedJobIdentities } from "./job-links.js";
import { utcToZonedTime, zonedTimeToUtc } from "../apply/zoned-time.js";
import { canCaptureLate, mergeApplicationSnapshot, readSnapshotJson, type ApplicationSnapshot, type SnapshotRetry } from "./application-snapshot.js";
import { closeApplyItemsForRecordedSubmission } from "./apply-queue.js";
import { getDb, withRolledBackSavepoint, withTransaction } from "./db.js";
import { ensureTailoredResumeSchema, getTailoredResume, tailoredResumeIdFrom } from "./tailored-resumes.js";
import { ensureGig, getGig, gigKey, setOutcome, setStatus, type AssessOption, type DbOption } from "./gigs.js";
import {
  gigStatusForStage,
  isApplicationStage,
  outcomeForStage,
  writeEvent,
  writeInitialStage,
  writeStage,
  type ApplicationStage,
  type StageChange,
  type StageChangeMeta,
  type StageSource,
} from "./application-stages.js";

export interface ApplicationDetails {
  gigKey: string;
  holder?: string;
  channel: string;
  resumeUsed: string | null;
  /** Identifier of the letter actually sent, false if explicitly skipped, or null if unknown. */
  coverLetterUsed?: string | false | null;
  /** Identifier of the answer set actually sent, when known. */
  answerSetUsed?: string | null;
  answersUsed: Record<string, string> | null;
  confirmation: string | null;
  submittedAt?: string;
  /**
   * False when nobody knows when it was sent (found on a board's tracker
   * that shows no date): `submittedAt` is then when it was first seen, and
   * the application is left out of per-day counts and the daily cap.
   */
  dateKnown?: boolean;
  /** The address the application was sent from (#294), when the caller knows it. */
  sentFrom?: string | null;
  /** The employer ATS job URL the form was on (#367), when known. Derived from `boardUrl` when that wraps one. */
  atsUrl?: string | null;
  /** The board listing the application came through (LinkedIn, Ladders, Jobgether...), when it was not the ATS itself. */
  boardUrl?: string | null;
  /**
   * The tailored resume sent (PANT-2013), when it was one gigradar generated.
   * Derived from `resumeUsed` when that is `tailored:<id>`. Linked only when
   * that resume passed the grounding gate and was generated for this gig.
   */
  tailoredResumeId?: number | null;
  /**
   * The board it was found on (PANT-3110), a platform id. Stored as given;
   * derived from the channel, URLs and gig source when omitted.
   */
  discoveryBoard?: string | null;
  /** Where it was sent, platformForUrl() ids, entry hop first. Stored as given; derived when omitted. */
  applyPlatforms?: readonly string[] | null;
}

/** The tag columns a record call writes: explicit values first, then derived ones; always `recorded`. */
function recordedTags(
  details: ApplicationDetails,
  gig: { url: string; sourceId: string },
  urls: { atsUrl: string | null; boardUrl: string | null },
  aliases?: PlatformAliases,
): { discovery_board: string; apply_platforms: string; tags_provenance: TagsProvenance } {
  const derived = deriveApplicationTags({ channel: details.channel, ...urls }, gig, { aliases });
  const given = (details.applyPlatforms ?? []).map((p) => p.trim()).filter(Boolean);
  return {
    discovery_board: details.discoveryBoard?.trim() || derived.discoveryBoard,
    apply_platforms: JSON.stringify(given.length ? given : derived.applyPlatforms),
    tags_provenance: "recorded",
  };
}

function readApplyPlatforms(value: string | null): string[] | null {
  if (value === null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : null;
  } catch {
    return null;
  }
}

/**
 * The ATS and board URLs to store for an application: each must be an
 * http(s) URL (anything else is an error, so a bad value is never stored
 * silently). A board out-link that wraps an ATS link supplies the ATS URL
 * when none was given, and an ATS URL given as an out-link is stored
 * unwrapped.
 */
export function applicationUrls(atsUrl: string | null | undefined, boardUrl: string | null | undefined): { atsUrl: string | null; boardUrl: string | null } {
  const read = (value: string | null | undefined, field: string) => {
    if (value === undefined || value === null || value.trim() === "") return undefined;
    const resolved = resolveJobUrl(value);
    if (!resolved) throw new Error(`"${field}" must be an http(s) URL`);
    return resolved;
  };
  const ats = read(atsUrl, "atsUrl");
  const board = read(boardUrl, "boardUrl");
  // An employer page whose ATS gigradar does not know is still where the form was: kept as given.
  return { atsUrl: ats?.ats?.url ?? ats?.url ?? board?.ats?.url ?? null, boardUrl: board?.url ?? null };
}

/** A lower-cased bare address from `value` ("Name <a@b.c>" included), or null when it holds none. */
export function normalizeAddress(value: string | null | undefined): string | null {
  const match = /[^\s<>"',;:()]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/i.exec(value ?? "");
  return match ? match[0].toLowerCase() : null;
}

interface ApplicationRow {
  gig_key: string;
  channel: string;
  resume_used: string | null;
  cover_letter_used: string | null;
  answer_set_used: string | null;
  answers_used: string | null;
  confirmation: string | null;
  submitted_at: string;
  stage: string;
  stage_updated_at: string | null;
  date_known: number;
  submitted_precision: string;
  sent_from: string | null;
  ats_url: string | null;
  board_url: string | null;
  tailored_resume_id: number | null;
  discovery_board: string | null;
  apply_platforms: string | null;
  tags_provenance: string | null;
  title: string;
  company: string | null;
  url: string;
}

interface ConfirmationEmailRow {
  mailbox: string;
  message_id: string;
  gig_key: string;
  subject: string;
  received_at: string;
}

/** Every column of ApplicationRow. `snapshot_json` is left out: it holds the whole posting, and lists never need it. */
const APPLICATION_COLUMNS = [
  "gig_key", "channel", "resume_used", "cover_letter_used", "answer_set_used", "answers_used", "confirmation", "submitted_at",
  "stage", "stage_updated_at", "date_known", "submitted_precision", "sent_from", "ats_url", "board_url", "tailored_resume_id",
  "discovery_board", "apply_platforms", "tags_provenance",
].map((column) => `applications.${column}`).join(", ");
const APPLICATION_QUERY = `SELECT ${APPLICATION_COLUMNS}, gigs.title, gigs.company, gigs.url
  FROM applications JOIN gigs ON gigs.key = applications.gig_key`;

function readCoverLetter(value: string | null): string | false | null {
  return value === "" ? false : value;
}

/** The key a legacy `answers_used` value that holds no recognisable question/answer pair is kept under, verbatim. */
export const UNPARSED_ANSWERS_KEY = "(unparsed)";

/**
 * Reads a stored `answers_used` value and never throws (PANT-2178). It is
 * normally a JSON object of question to answer, but older rows hold other
 * shapes: legacy `key=value` lines (`phone=903-...`), a JSON list of
 * `{label, source}` or `{question, answer}` pairs, or plain text. Pairs are
 * read as pairs; anything else is kept whole under UNPARSED_ANSWERS_KEY, so
 * nothing stored is lost and one bad row cannot break a listing.
 */
export function parseAnswersUsed(text: string | null): Record<string, string> | null {
  if (text === null) return null;
  const trimmed = text.trim();
  if (!trimmed) return {};
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    value = undefined;
  }
  const asText = (v: unknown) => (typeof v === "string" ? v : v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, v]) => [key, asText(v)]));
  }
  if (Array.isArray(value)) {
    const pairs: Array<[string, string]> = [];
    for (const item of value) {
      if (!item || typeof item !== "object") return { [UNPARSED_ANSWERS_KEY]: trimmed };
      const entry = item as Record<string, unknown>;
      const key = entry.question ?? entry.label;
      if (typeof key !== "string" || !key.trim()) return { [UNPARSED_ANSWERS_KEY]: trimmed };
      pairs.push([key, asText(entry.answer ?? entry.value ?? entry.source)]);
    }
    return Object.fromEntries(pairs);
  }
  if (value === undefined) {
    const lines = trimmed.split(/\r?\n|;/).map((line) => line.trim()).filter(Boolean);
    const pairs = lines.map((line) => /^([^=:]+?)\s*[=:]\s*(.*)$/.exec(line));
    if (pairs.length > 0 && pairs.every((match) => match !== null)) {
      return Object.fromEntries(pairs.map((match) => [match![1]!.trim(), match![2]!.trim()]));
    }
  }
  return { [UNPARSED_ANSWERS_KEY]: trimmed };
}

function toApplication(row: ApplicationRow) {
  return {
    gigKey: row.gig_key,
    channel: row.channel,
    resumeUsed: row.resume_used,
    coverLetterUsed: readCoverLetter(row.cover_letter_used),
    answerSetUsed: row.answer_set_used,
    answersUsed: parseAnswersUsed(row.answers_used),
    confirmation: row.confirmation,
    submittedAt: row.submitted_at,
    stage: row.stage as ApplicationStage,
    stageUpdatedAt: row.stage_updated_at,
    dateKnown: row.date_known !== 0,
    submittedPrecision: (row.submitted_precision === "day" ? "day" : "instant") as SubmittedPrecision,
    sentFrom: row.sent_from,
    atsUrl: row.ats_url,
    boardUrl: row.board_url,
    tailoredResumeId: row.tailored_resume_id ?? null,
    discoveryBoard: row.discovery_board ?? null,
    applyPlatforms: readApplyPlatforms(row.apply_platforms ?? null),
    tagsProvenance: (row.tags_provenance ?? null) as TagsProvenance | null,
    title: row.title,
    company: row.company,
    url: row.url,
  };
}

/**
 * How precise a known `submitted_at` is (#501): `instant` is the moment it
 * was sent; `day` is a date-only value, stored as the start of that day in
 * the owner's time zone, so no time of day is invented.
 */
export type SubmittedPrecision = "instant" | "day";

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** The zone local days are read in: the owner's when it is a real zone, else UTC. */
function dayZone(timeZone: string | undefined): string {
  if (!timeZone) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return timeZone;
  } catch {
    return "UTC";
  }
}

/**
 * A submission time as stored: a date-only value ("2026-12-10") is the
 * start of that day in `timeZone` with `day` precision; anything else is
 * read as an instant, and an unparseable value throws as it always has.
 */
function readSubmittedAt(value: string | undefined, timeZone: string | undefined): { at: string; precision: SubmittedPrecision } {
  const text = value?.trim();
  if (text && DATE_ONLY.test(text)) return { at: zonedTimeToUtc(`${text}T00:00`, dayZone(timeZone)), precision: "day" };
  return { at: new Date(value ?? Date.now()).toISOString(), precision: "instant" };
}

/** The local date ("2026-12-10") an instant falls on in `zone`. */
function localDay(instant: string, zone: string): string {
  return utcToZonedTime(instant, zone).slice(0, 10);
}

/** Where the local day that starts at `start` ends: the next local midnight in `zone`. */
function localDayEnd(start: string, zone: string): number {
  const [year, month, day] = localDay(start, zone).split("-").map(Number);
  const next = new Date(Date.UTC(year!, month! - 1, day! + 1)).toISOString().slice(0, 10);
  return Date.parse(zonedTimeToUtc(`${next}T00:00`, zone));
}

/**
 * Record an observed submission once per gig. A retry keeps the original
 * evidence and fills only what nobody knew; a known time replaces an
 * unknown one, and an instant on the same local day refines a date-only one.
 * Only a caller that passes `timeZone` can refine a date-only row: without
 * the owner's zone the local day is unknown, so the row stays where it is.
 */
export function recordApplication(
  details: ApplicationDetails,
  opts: DbOption & {
    requireDraft?: boolean;
    allowInFlight?: boolean;
    preserveGigStatus?: boolean;
    /** Where this application was learned, for its first history row. Defaults to `manual`. */
    learnedFrom?: StageSource;
    evidence?: string | null;
    /** `Config.platformAliases`, for deriving the tags. */
    platformAliases?: PlatformAliases;
    /**
     * The owner's zone (`profile.timezone`), the day a date-only `submittedAt`
     * is read in (UTC when absent). A date-only row is refined by an instant
     * only when this is given.
     */
    timeZone?: string;
    /**
     * What was true at the send (#689). Only a caller that just sent the
     * application passes it. Stored with a new row, and with a row without
     * one that was sent in the last 24 hours; on a row that has one it fills
     * what is missing.
     */
    snapshot?: ApplicationSnapshot;
    /** What a repeated call may do to a stored snapshot. */
    snapshotRetry?: SnapshotRetry;
  } = {},
) {
  const db = opts.db ?? getDb();
  const zone = dayZone(opts.timeZone);
  const submitted = readSubmittedAt(details.submittedAt, zone);
  const submittedAt = submitted.at;

  return withTransaction(db, () => {
    const application = writeApplication();
    // PANT-3180: a recorded submission closes the gig's queue rows on every platform.
    closeApplyItemsForRecordedSubmission(details.gigKey, {
      submittedAt: application.submittedAt,
      evidence: opts.evidence ?? details.confirmation ?? `recorded application (${application.channel})`,
    }, { db });
    finishReservation(db, details.gigKey, "consumed");
    return application;
  });

  function writeApplication() {
    const gig = getGig(details.gigKey, { db });
    if (!gig) throw new Error(`No gig with key "${details.gigKey}"`);

    let existing = db.prepare(`${APPLICATION_QUERY} WHERE gig_key = ?`).get(details.gigKey) as
      | ApplicationRow
      | undefined;
    // A source can supply the actual date on a later import. Replace the
    // observation timestamp while retaining every subsequent stage change.
    // A date-only row takes an instant from its own local day, never another day's.
    if (existing && details.submittedAt && details.dateKnown !== false) {
      const refines = existing.date_known === 0 || (
        existing.submitted_precision === "day" && submitted.precision === "instant" && opts.timeZone !== undefined &&
        localDay(submittedAt, zone) === localDay(existing.submitted_at, zone)
      );
      if (refines) {
        setKnownSubmissionDate(db, existing, submittedAt, submitted.precision);
        existing = db.prepare(`${APPLICATION_QUERY} WHERE gig_key = ?`).get(details.gigKey) as unknown as ApplicationRow;
      }
    }
    const sentFrom = normalizeAddress(details.sentFrom);
    const urls = applicationUrls(details.atsUrl, details.boardUrl);
    const { resumeUsed, tailoredResumeId, snapshotJson, snapshotChanged } = resumeAndSnapshot(existing);
    const answersUsed = details.answersUsed === null ? null : JSON.stringify(details.answersUsed);
    const coverLetterUsed = details.coverLetterUsed === false ? "" : details.coverLetterUsed?.trim() || null;
    if (existing && (existing.channel !== "unknown" || details.channel === "unknown")) {
      // A retry never rewrites the evidence, but it may supply any of it nobody knew.
      // The one exception is a resume the caller says it is correcting.
      const evidence = {
        confirmation: existing.confirmation ?? details.confirmation,
        resume_used: resumeUsed,
        answers_used: existing.answers_used ?? answersUsed,
        cover_letter_used: existing.cover_letter_used ?? coverLetterUsed,
        sent_from: existing.sent_from ?? sentFrom,
        ats_url: existing.ats_url ?? urls.atsUrl,
        board_url: existing.board_url ?? urls.boardUrl,
        tailored_resume_id: tailoredResumeId,
      };
      const tags = existing.tags_provenance === null
        ? recordedTags({ ...details, channel: existing.channel }, gig, { atsUrl: evidence.ats_url, boardUrl: evidence.board_url }, opts.platformAliases)
        : undefined;
      const fill = {
        ...evidence,
        discovery_board: tags?.discovery_board ?? existing.discovery_board,
        apply_platforms: tags?.apply_platforms ?? existing.apply_platforms,
        tags_provenance: tags?.tags_provenance ?? existing.tags_provenance,
      };
      if (snapshotChanged) db.prepare("UPDATE applications SET snapshot_json = ? WHERE gig_key = ?").run(snapshotJson, details.gigKey);
      const columns = Object.keys(fill) as (keyof typeof fill)[];
      if (columns.every((column) => fill[column] === existing![column])) return toApplication(existing);
      db.prepare(`UPDATE applications SET ${columns.map((column) => `${column} = ?`).join(", ")} WHERE gig_key = ?`)
        .run(...columns.map((column) => fill[column]), details.gigKey);
      return toApplication({ ...existing, ...fill });
    }

    const draft = db.prepare("SELECT status, submitted_at FROM application_drafts WHERE gig_key = ?")
      .get(details.gigKey) as { status: string; submitted_at: string | null } | undefined;
    if (opts.requireDraft && !draft) {
      throw new Error(`gigradar store: markDraftSubmitted: no draft with gig_key "${details.gigKey}"`);
    }
    if (draft?.status === "submitting" && !opts.allowInFlight) {
      throw new Error(`Application "${details.gigKey}" has an automated submission in flight`);
    }

    const effectiveDate = existing?.submitted_at ?? draft?.submitted_at ?? submittedAt;
    recordStuckSubmission(details.gigKey, effectiveDate, details.channel, details.holder, db);
    const tags = recordedTags(details, gig, {
      atsUrl: urls.atsUrl ?? existing?.ats_url ?? null,
      boardUrl: urls.boardUrl ?? existing?.board_url ?? null,
    }, opts.platformAliases);
    const precision = !existing && !draft?.submitted_at && details.dateKnown !== false ? submitted.precision : "instant";
    // Over a row of unknown channel the sender's evidence is taken, and what it does not say is kept.
    // The resume is settled by resumeAndSnapshot(), so the row and its snapshot never name two.
    db.prepare(`INSERT INTO applications (gig_key, channel, resume_used, answers_used, confirmation, submitted_at, date_known, sent_from, cover_letter_used, answer_set_used, ats_url, board_url, tailored_resume_id, submitted_precision, discovery_board, apply_platforms, tags_provenance, snapshot_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(gig_key) DO UPDATE SET channel = excluded.channel,
        resume_used = excluded.resume_used,
        answers_used = coalesce(excluded.answers_used, applications.answers_used),
        confirmation = coalesce(excluded.confirmation, applications.confirmation),
        cover_letter_used = coalesce(excluded.cover_letter_used, applications.cover_letter_used),
        answer_set_used = coalesce(excluded.answer_set_used, applications.answer_set_used),
        sent_from = coalesce(excluded.sent_from, applications.sent_from),
        ats_url = coalesce(excluded.ats_url, applications.ats_url),
        board_url = coalesce(excluded.board_url, applications.board_url),
        tailored_resume_id = excluded.tailored_resume_id,
        discovery_board = excluded.discovery_board, apply_platforms = excluded.apply_platforms,
        tags_provenance = excluded.tags_provenance, snapshot_json = excluded.snapshot_json`).run(
        details.gigKey,
        details.channel,
        resumeUsed,
        answersUsed,
        details.confirmation,
        effectiveDate,
        details.dateKnown === false && !existing && !draft?.submitted_at ? 0 : 1,
        sentFrom,
        coverLetterUsed,
        details.answerSetUsed?.trim() || null,
        urls.atsUrl,
        urls.boardUrl,
        tailoredResumeId,
        precision,
        tags.discovery_board,
        tags.apply_platforms,
        tags.tags_provenance,
        snapshotJson,
      );
    if (!existing) {
      writeInitialStage(db, details.gigKey, {
        source: opts.learnedFrom ?? "manual",
        at: effectiveDate,
        evidence: opts.evidence ?? details.confirmation,
      });
    }
    db.prepare("UPDATE application_drafts SET status = 'submitted', submitted_at = ? WHERE gig_key = ?")
      .run(effectiveDate, details.gigKey);
    if (!opts.preserveGigStatus && (gig.status === "new" || gig.status === "ignored")) {
      setStatus(details.gigKey, "applied", { db });
    }
    return toApplication(db.prepare(`${APPLICATION_QUERY} WHERE gig_key = ?`).get(details.gigKey) as unknown as ApplicationRow);
  }

  /**
   * The resume and the `snapshot_json` this call leaves (#689). A resume
   * other than the one on record is taken only with `correct`, in the row
   * and the snapshot alike. Read inside the transaction, so two calls cannot
   * lose each other's fill.
   */
  function resumeAndSnapshot(existing: ApplicationRow | undefined): { resumeUsed: string | null; tailoredResumeId: number | null; snapshotJson: string | null; snapshotChanged: boolean } {
    const { snapshot: given, snapshotRetry: retry } = opts;
    const tailoredResumeId = sentTailoredResume(db, details);
    if (!existing) {
      return { resumeUsed: details.resumeUsed, tailoredResumeId, snapshotJson: given ? JSON.stringify(given) : null, snapshotChanged: true };
    }
    const { json } = db.prepare("SELECT snapshot_json AS json FROM applications WHERE gig_key = ?").get(details.gigKey) as { json: string | null };
    const stored = readSnapshotJson(json);
    const onRecord = existing.resume_used ?? stored?.resume?.id ?? null;
    // The same resume may be named by its label once and by its id once.
    const another = details.resumeUsed !== null && onRecord !== null && details.resumeUsed !== onRecord &&
      (!given?.resume || (given.resume.id !== stored?.resume?.id && given.resume.id !== onRecord));
    // Without a live send the snapshot stays, so a row that has one keeps its resume too.
    const corrects = another && retry?.correct === true && (given !== undefined || json === null);
    const refused = another && !corrects;

    let snapshotJson = json;
    if (given) {
      const usable = refused ? { ...given, resume: null } : given;
      if (stored) snapshotJson = JSON.stringify(mergeApplicationSnapshot(stored, usable, retry));
      else if (json === null && canCaptureLate(existing.submitted_at, given.capturedAt)) snapshotJson = JSON.stringify(usable);
    }
    return {
      resumeUsed: corrects ? details.resumeUsed : existing.resume_used ?? (refused ? null : details.resumeUsed),
      tailoredResumeId: corrects ? tailoredResumeId : existing.tailored_resume_id ?? (refused ? null : tailoredResumeId),
      snapshotJson,
      snapshotChanged: snapshotJson !== json,
    };
  }
}

/**
 * The tailored resume an application sent: `tailoredResumeId`, else the id
 * in a `tailored:<id>` resumeUsed. Null unless that resume exists, passed
 * the grounding gate and was generated for this gig. Recording the
 * submission itself is never refused over it.
 */
function sentTailoredResume(db: ReturnType<typeof getDb>, details: ApplicationDetails): number | null {
  const id = details.tailoredResumeId ?? tailoredResumeIdFrom(details.resumeUsed);
  if (id === null || id === undefined) return null;
  ensureTailoredResumeSchema(db);
  const resume = getTailoredResume(id, { db });
  return resume && resume.status === "ready" && resume.gigKey === details.gigKey ? id : null;
}

/**
 * Gives an application stored with `date_known = 0`, or with only the day
 * it was sent, the date it was really sent: the row, its first stage-history
 * row and a submitted draft move to `submittedAt`, and an `applied` stage
 * dated at the old value moves with them. Later stage changes keep their dates.
 */
function setKnownSubmissionDate(db: DatabaseSync, existing: ApplicationRow, submittedAt: string, precision: SubmittedPrecision): void {
  db.prepare(`UPDATE applications SET submitted_at = ?, date_known = 1, submitted_precision = ?,
    stage_updated_at = CASE WHEN stage = 'applied' AND stage_updated_at = ?
      THEN ? ELSE stage_updated_at END WHERE gig_key = ?`)
    .run(submittedAt, precision, existing.submitted_at, submittedAt, existing.gig_key);
  db.prepare(`UPDATE application_stage_history SET at = ?
    WHERE gig_key = ? AND kind = 'stage' AND from_stage IS NULL`).run(submittedAt, existing.gig_key);
  db.prepare("UPDATE application_drafts SET submitted_at = ? WHERE gig_key = ? AND status = 'submitted'")
    .run(submittedAt, existing.gig_key);
}

/**
 * Moves an application to a stage: writes the history row and keeps the
 * gig's own status and outcome in step, in one transaction. Throws when the
 * gig has no application. A stage it is already at changes nothing.
 */
export function setApplicationStage(
  gigKey: string,
  stage: ApplicationStage,
  meta: StageChangeMeta,
  opts: DbOption = {},
): StageChange {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    const change = writeStage(db, gigKey, stage, meta);
    if (!change) throw new Error(`No application recorded for gig "${gigKey}"`);
    if (!change.changed) return change;
    const gig = getGig(gigKey, { db });
    // An ignored gig stays ignored: that is the owner's call about the listing.
    if (gig && gig.status !== "ignored") {
      const status = gigStatusForStage(stage);
      if (gig.status !== status) setStatus(gigKey, status, { db });
      const outcome = outcomeForStage(stage);
      if (gig.outcomeReason !== outcome) setOutcome(gigKey, outcome, outcome ? meta.evidence ?? null : null, { db, learnedFrom: meta.source });
    }
    return change;
  });
}

/** Records an event that does not move the stage. See `writeEvent()`; false when it was already on record. */
export function recordApplicationEvent(gigKey: string, event: string, meta: StageChangeMeta, opts: DbOption & { preserveEventText?: boolean } = {}): boolean {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    if (!db.prepare("SELECT 1 FROM applications WHERE gig_key = ?").get(gigKey)) {
      throw new Error(`No application recorded for gig "${gigKey}"`);
    }
    return writeEvent(db, gigKey, opts.preserveEventText ? event : event.trim().toLowerCase(), meta);
  });
}

/**
 * What a board's tracker saw of an application's message thread (#290):
 * when the company last wrote and whether the applicant has written back
 * since. Returns whether anything changed. Throws when the gig has no
 * application.
 */
export function setApplicationThread(gigKey: string, thread: { lastInboundAt: string; replied: boolean }, opts: DbOption = {}): boolean {
  const db = opts.db ?? getDb();
  const date = new Date(thread.lastInboundAt);
  if (Number.isNaN(date.getTime())) throw new Error("lastInboundAt is not a date");
  const at = date.toISOString();
  const row = db.prepare("SELECT last_inbound_message_at AS at, replied_since_inbound AS replied FROM applications WHERE gig_key = ?").get(gigKey) as
    | { at: string | null; replied: number | null }
    | undefined;
  if (!row) throw new Error(`No application recorded for gig "${gigKey}"`);
  const replied = thread.replied ? 1 : 0;
  if (row.at && row.at > at) return false;
  if (row.at === at && (row.replied === 1 || row.replied === replied)) return false;
  db.prepare("UPDATE applications SET last_inbound_message_at = ?, replied_since_inbound = ? WHERE gig_key = ?").run(at, replied, gigKey);
  return true;
}

/** One application as the metrics read it. No answers, no confirmation text. */
export interface ApplicationLedgerEntry {
  discoveryBoard?: string | null;
  applyPlatforms?: string[] | null;
  gigKey: string;
  sourceId: string;
  channel: string;
  resumeUsed: string | null;
  coverLetterUsed?: string | false | null;
  answerSetUsed?: string | null;
  submittedAt: string;
  stage: ApplicationStage;
  stageUpdatedAt: string | null;
  /** False when `submittedAt` is only when the application was first seen on a board. */
  dateKnown: boolean;
  /** When the company last wrote in the board's message thread; null when no thread is known. */
  lastInboundMessageAt: string | null;
  /** Whether the applicant has written back since; null when no thread is known. */
  repliedSinceInbound: boolean | null;
}

export function listApplicationLedger(opts: DbOption = {}): ApplicationLedgerEntry[] {
  const rows = (opts.db ?? getDb()).prepare(`SELECT a.gig_key, g.source_id, a.discovery_board, a.apply_platforms, a.channel, a.resume_used, a.cover_letter_used, a.answer_set_used, a.submitted_at, a.stage, a.stage_updated_at, a.date_known, a.last_inbound_message_at, a.replied_since_inbound
    FROM applications a JOIN gigs g ON g.key = a.gig_key ORDER BY a.submitted_at DESC, a.gig_key`).all() as unknown as {
    discovery_board: string | null; apply_platforms: string | null;
    gig_key: string; source_id: string; channel: string; resume_used: string | null; submitted_at: string; stage: string; stage_updated_at: string | null; date_known: number;
    cover_letter_used: string | null; answer_set_used: string | null;
    last_inbound_message_at: string | null; replied_since_inbound: number | null;
  }[];
  return rows.map((r) => ({
    gigKey: r.gig_key,
    sourceId: r.source_id,
    channel: r.channel,
    discoveryBoard: r.discovery_board,
    applyPlatforms: readApplyPlatforms(r.apply_platforms),
    resumeUsed: r.resume_used,
    coverLetterUsed: readCoverLetter(r.cover_letter_used),
    answerSetUsed: r.answer_set_used,
    submittedAt: r.submitted_at,
    stage: r.stage as ApplicationStage,
    stageUpdatedAt: r.stage_updated_at,
    dateKnown: r.date_known !== 0,
    lastInboundMessageAt: r.last_inbound_message_at,
    repliedSinceInbound: r.replied_since_inbound === null ? null : r.replied_since_inbound !== 0,
  }));
}

export interface StageHistoryEntry {
  id: number;
  gigKey: string;
  kind: "stage" | "event";
  fromStage: ApplicationStage | null;
  toStage: ApplicationStage;
  event: string | null;
  at: string;
  learnedFrom: StageSource;
  evidence: string | null;
}

/** Stage history, oldest first; for one application when `gigKey` is given. */
export function listStageHistory(filter: { gigKey?: string } = {}, opts: DbOption = {}): StageHistoryEntry[] {
  const db = opts.db ?? getDb();
  const rows = (filter.gigKey === undefined
    ? db.prepare("SELECT * FROM application_stage_history ORDER BY id").all()
    : db.prepare("SELECT * FROM application_stage_history WHERE gig_key = ? ORDER BY id").all(filter.gigKey)) as unknown as {
    id: number; gig_key: string; kind: string; from_stage: string | null; to_stage: string; event: string | null; at: string; learned_from: string; evidence: string | null;
  }[];
  return rows.map((r) => ({
    id: r.id,
    gigKey: r.gig_key,
    kind: r.kind as "stage" | "event",
    fromStage: r.from_stage as ApplicationStage | null,
    toStage: r.to_stage as ApplicationStage,
    event: r.event,
    at: r.at,
    learnedFrom: r.learned_from as StageSource,
    evidence: r.evidence,
  }));
}

/** One application made outside gigradar, as `importApplications()` takes it. */
export interface ImportedApplication {
  /** The real listing or application URL. */
  url: string;
  title: string;
  company?: string;
  /** The listing's description, when the history has it: a new gig is judged on it (PANT-3103), else on the title alone. */
  description?: string;
  /** With `externalId`, names the stored gig directly. Otherwise the gig is found by URL, or created under `import`. */
  sourceId?: string;
  externalId?: string;
  /** How it was sent: a platform id (`linkedin-easy-apply`, `greenhouse`), `manual`, `mail`. */
  channel: string;
  /** The employer ATS job URL, when the history has it apart from `url`. */
  atsUrl?: string | null;
  /** The board listing it came through, when the history has it apart from `url`. */
  boardUrl?: string | null;
  /** Omit when the source does not supply a submission date. */
  submittedAt?: string;
  /**
   * False when `submittedAt` is only when the application was seen (a
   * rejection that proves it was sent by then), not when it was sent. Such a
   * row is left out of per-day counts, rolling caps and the daily cap.
   * Defaults to whether `submittedAt` was given.
   */
  dateKnown?: boolean;
  resumeUsed?: string | null;
  /** Questions mapped to the answers actually sent, when the history has them. */
  answersUsed?: Record<string, string> | null;
  /** The address the application was sent from, when the history has it. */
  sentFrom?: string | null;
  coverLetterUsed?: string | false | null;
  answerSetUsed?: string | null;
  confirmation?: string | null;
  /** Where it stands now, when known. Defaults to `applied`. */
  stage?: ApplicationStage;
  /** When it reached that stage, when known. */
  stageAt?: string;
  /** The board it was found on, a platform id. Derived when omitted. */
  discoveryBoard?: string | null;
  /** Where it was sent, platformForUrl() ids, entry hop first. Derived when omitted. */
  applyPlatforms?: readonly string[] | null;
}

/** How an import finds the gig for a row that carries no `sourceId` + `externalId`. */
export interface ImportMatchOptions {
  /**
   * Find it as record_application does (#564, #672): a stored gig any of the
   * row's URLs names (its own URL, or an application's ATS or board URL),
   * else the one open stored gig with the same employer and title. Off,
   * only a gig whose own URL names the listing matches.
   */
  matchLikeRecord?: boolean;
  /** The configured sources (`readSourceHosts()`): with `matchLikeRecord`, a new gig goes under the source its board or ATS host maps to, and under `import` only when none does. */
  sources?: readonly SourceHosts[];
}

export interface ImportedApplicationResult {
  gigKey: string;
  /** A gig row was created for it (no stored gig matched). */
  gigCreated: boolean;
  /** False when an application for that gig was already on record. */
  recorded: boolean;
  stage: ApplicationStage;
}

/**
 * Records applications that were made elsewhere (by hand before gigradar,
 * by another tool, on a board gigradar does not scan) without a scan: each
 * row is matched to a stored gig by `sourceId` + `externalId`, then by its
 * URL, and otherwise gets a gig row of its own under the `import` source.
 * All or nothing: one bad row rejects the whole batch. Importing the same
 * rows again changes nothing.
 */
export function importApplications(
  rows: readonly ImportedApplication[],
  opts: DbOption & AssessOption & ImportMatchOptions & { /** The owner's zone, for a date-only `submittedAt`. */ timeZone?: string; platformAliases?: PlatformAliases } = {},
): ImportedApplicationResult[] {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    const byUrl = gigsByListing(db);
    return rows.map((row, index) => {
      checkImportedApplication(row, index);

      // A row with one URL: an out-link or ATS link in it supplies the ATS URL, and a board listing the board URL.
      const fromUrl = resolveJobUrl(row.url);
      const urls = applicationUrls(row.atsUrl ?? fromUrl?.ats?.url, row.boardUrl ?? fromUrl?.boardUrl);
      const { key, created: gigCreated } = gigForListing(row, byUrl, urls, { db, assess: opts.assess, matchLikeRecord: opts.matchLikeRecord, sources: opts.sources });

      const recorded = !db.prepare("SELECT 1 FROM applications WHERE gig_key = ?").get(key);
      const application = recordApplication({
        gigKey: key,
        channel: row.channel.trim(),
        resumeUsed: row.resumeUsed ?? null,
        coverLetterUsed: row.coverLetterUsed,
        answerSetUsed: row.answerSetUsed,
        answersUsed: row.answersUsed ?? null,
        confirmation: row.confirmation ?? null,
        submittedAt: row.submittedAt,
        dateKnown: row.submittedAt !== undefined && row.dateKnown !== false,
        sentFrom: row.sentFrom ?? null,
        atsUrl: urls.atsUrl,
        boardUrl: urls.boardUrl,
        discoveryBoard: row.discoveryBoard,
        applyPlatforms: row.applyPlatforms,
      }, { db, learnedFrom: "import", evidence: row.url, timeZone: opts.timeZone, platformAliases: opts.platformAliases });
      let stage = application.stage;
      if (recorded && row.stage && row.stage !== "applied") {
        stage = setApplicationStage(key, row.stage, { source: "import", at: row.stageAt, evidence: row.url }, { db }).to;
      }
      return { gigKey: key, gigCreated, recorded, stage };
    });
  });
}

/** Throws, naming the row, when an import row cannot be recorded. */
function checkImportedApplication(row: ImportedApplication, index: number): void {
  const where = `import row ${index + 1}`;
  if (!listingIdentity(row.url)) throw new Error(`${where}: "url" must be the real http(s) listing or application URL`);
  if (!row.title?.trim()) throw new Error(`${where}: "title" is required`);
  if (!row.channel?.trim()) throw new Error(`${where}: "channel" is required`);
  if (row.submittedAt !== undefined && Number.isNaN(Date.parse(row.submittedAt))) throw new Error(`${where}: "submittedAt" is not a date`);
  if (row.stage !== undefined && !isApplicationStage(row.stage)) throw new Error(`${where}: unknown stage "${String(row.stage)}"`);
  if ((row.sourceId === undefined) !== (row.externalId === undefined)) {
    throw new Error(`${where}: "sourceId" and "externalId" go together`);
  }
}

/** One row of an application ledger, as `reconcileApplicationLedger()` reports it. */
export interface LedgerRowReport {
  /** Its position among the rows given, from 1. */
  row: number;
  url: string;
  title: string;
  company: string | null;
  submittedAt: string | null;
  /** `matched`: an application on record names it; `missing`: none does. */
  status: "matched" | "missing";
  /** How the application on record was found; null when missing. */
  matchedBy: RecordedApplicationMatch["by"] | null;
  /** The application on record it matched, or the one this run recorded for it; null in a dry run's missing rows. */
  gigKey: string | null;
  /** This run recorded it (never in a dry run). */
  recorded: boolean;
}

export interface LedgerReconcileResult {
  dryRun: boolean;
  matched: number;
  missing: number;
  recorded: number;
  rows: LedgerRowReport[];
}

/**
 * Compares an application ledger (rows a bulk run or another tool wrote down
 * as sent, #537) with the store: each row is matched to an application on
 * record by URL (any URL of the job, including the alias URLs check_submit
 * linked), else by company and role (`findRecordedApplication()`). A
 * matched row is left as it is, so a near-duplicate of a recorded application
 * is never recorded twice. A missing row is recorded through
 * `importApplications()` with its own date and `import` as where it was
 * learned, on the gig record_application would pick (#672): one a URL of
 * the row names, else the one open gig with the same employer and title,
 * else a new one under the configured source its host maps to. Rows are taken in order, so a later row that repeats an earlier
 * missing one matches it. A dry run reports the same outcome and keeps
 * nothing. All or nothing: one bad row rejects the batch.
 */
export function reconcileApplicationLedger(
  rows: readonly ImportedApplication[],
  opts: DbOption & AssessOption & Pick<ImportMatchOptions, "sources"> & { dryRun?: boolean; windowDays?: number; /** The owner's zone, for a date-only `submittedAt`. */ timeZone?: string; platformAliases?: PlatformAliases } = {},
): LedgerReconcileResult {
  const db = opts.db ?? getDb();
  const dryRun = opts.dryRun === true;
  rows.forEach(checkImportedApplication);
  const reconcile = () => rows.map((row, index): LedgerRowReport => {
    const base = { row: index + 1, url: row.url, title: row.title, company: row.company ?? null, submittedAt: row.submittedAt ?? null };
    const match = findRecordedApplication(
      { urls: [row.url, row.atsUrl, row.boardUrl], company: row.company, title: row.title, at: row.submittedAt },
      { db, windowDays: opts.windowDays },
    );
    if (match) return { ...base, status: "matched", matchedBy: match.by, gigKey: match.gigKey, recorded: false };
    const [imported] = importApplications([row], { db, assess: opts.assess, timeZone: opts.timeZone, platformAliases: opts.platformAliases, matchLikeRecord: true, sources: opts.sources });
    return { ...base, status: "missing", matchedBy: null, gigKey: dryRun ? null : imported!.gigKey, recorded: !dryRun && imported!.recorded };
  });
  const report = dryRun ? withRolledBackSavepoint(db, reconcile) : withTransaction(db, reconcile);
  return {
    dryRun,
    matched: report.filter((r) => r.status === "matched").length,
    missing: report.filter((r) => r.status === "missing").length,
    recorded: report.filter((r) => r.recorded).length,
    rows: report,
  };
}

/** What an import may add to an application already on record: only fields nobody filled. */
export interface ApplicationEnrichment {
  resumeUsed?: string | null;
  answersUsed?: Record<string, string> | null;
  sentFrom?: string | null;
  atsUrl?: string | null;
  boardUrl?: string | null;
  confirmation?: string | null;
  /** When it was really sent. Replaces the date of an application stored with `date_known = 0`; a known date is never changed. */
  submittedAt?: string | null;
}

/**
 * Fills the empty fields of a recorded application from a later import
 * (#442): the resume, the answers, the address it went out from, the ATS
 * and board URLs, the confirmation, and the real date of an application
 * stored with `date_known = 0`. A field that already holds a value is
 * never changed, so importing the same history again changes nothing.
 * Returns the fields that were filled; empty when none was (or when there is
 * no application for `gigKey`).
 */
export function enrichApplication(gigKey: string, fill: ApplicationEnrichment, opts: DbOption = {}): (keyof ApplicationEnrichment)[] {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    const row = db.prepare(`${APPLICATION_QUERY} WHERE gig_key = ?`).get(gigKey) as ApplicationRow | undefined;
    if (!row) return [];
    const urls = applicationUrls(fill.atsUrl, fill.boardUrl);
    const answers = fill.answersUsed && Object.keys(fill.answersUsed).length > 0 ? JSON.stringify(fill.answersUsed) : null;
    const wanted: [keyof ApplicationEnrichment, string, string | null, string | null][] = [
      ["resumeUsed", "resume_used", row.resume_used, fill.resumeUsed?.trim() || null],
      ["answersUsed", "answers_used", row.answers_used, answers],
      ["sentFrom", "sent_from", row.sent_from, normalizeAddress(fill.sentFrom)],
      ["atsUrl", "ats_url", row.ats_url, urls.atsUrl],
      ["boardUrl", "board_url", row.board_url, urls.boardUrl],
      ["confirmation", "confirmation", row.confirmation, fill.confirmation?.trim() || null],
    ];
    const filled = wanted.filter(([, , current, value]) => current === null && value !== null);
    for (const [, column, , value] of filled) {
      db.prepare(`UPDATE applications SET ${column} = ? WHERE gig_key = ? AND ${column} IS NULL`).run(value, gigKey);
    }
    const fields = filled.map(([field]) => field);
    if (row.date_known === 0 && fill.submittedAt && !Number.isNaN(Date.parse(fill.submittedAt))) {
      setKnownSubmissionDate(db, row, new Date(fill.submittedAt).toISOString(), "instant");
      fields.push("submittedAt");
    }
    return fields;
  });
}

/** An application on record that a historical row names, and how it was found. */
export interface RecordedApplicationMatch {
  gigKey: string;
  by: "url" | "company-role";
  submittedAt: string;
  stage: ApplicationStage;
}

/**
 * The recorded application a row from another history names, or undefined:
 * the same job by any of `urls` or a URL linked to one as an alias (the
 * gig's URL, its ATS or board URL; any age), else the same employer and title (`sameCompanyRole()`) sent within
 * `windowDays` of `at`. Company and title alone match only when `at` is
 * known and exactly one application fits, so a role applied to twice is
 * never folded into the wrong one. Reads only.
 */
export function findRecordedApplication(
  input: { urls?: readonly (string | null | undefined)[]; company?: string | null; title?: string | null; at?: string | null },
  opts: DbOption & { windowDays?: number } = {},
): RecordedApplicationMatch | undefined {
  const db = opts.db ?? getDb();
  const rows = db.prepare(`${APPLICATION_QUERY} ORDER BY submitted_at, gig_key`).all() as unknown as ApplicationRow[];
  // The alias links check_submit and record_application store (aliasUrls) name the same job.
  const wanted = linkedJobIdentities(jobIdentities(...(input.urls ?? []).filter((u): u is string => Boolean(u))), { db });
  if (wanted.size > 0) {
    const byUrl = rows.find((row) => [...jobIdentities(row.url, row.ats_url, row.board_url)].some((id) => wanted.has(id)));
    if (byUrl) return recordedMatch(byUrl, "url");
  }
  const at = input.at ? Date.parse(input.at) : Number.NaN;
  if (!input.company?.trim() || !input.title?.trim() || Number.isNaN(at)) return undefined;
  const windowMs = (opts.windowDays ?? HISTORY_MATCH_WINDOW_DAYS) * 86_400_000;
  const near = rows.filter((row) => Math.abs(Date.parse(row.submitted_at) - at) <= windowMs &&
    sameCompanyRole({ company: input.company, role: input.title }, { company: row.company, role: row.title }));
  return near.length === 1 ? recordedMatch(near[0]!, "company-role") : undefined;
}

function recordedMatch(row: ApplicationRow, by: RecordedApplicationMatch["by"]): RecordedApplicationMatch {
  return { gigKey: row.gig_key, by, submittedAt: row.submitted_at, stage: row.stage as ApplicationStage };
}

/** How far apart two records of one application may be dated (#442): an export's date and a receipt's, or a re-import. */
export const HISTORY_MATCH_WINDOW_DAYS = 45;

/** Stored gigs by the listing identity of their URL (the first gig wins). */
function gigsByListing(db: NonNullable<DbOption["db"]>): Map<string, string> {
  const byUrl = new Map<string, string>();
  for (const g of db.prepare("SELECT key, url FROM gigs ORDER BY key").all() as unknown as { key: string; url: string }[]) {
    const identity = listingIdentity(g.url);
    if (identity && !byUrl.has(identity)) byUrl.set(identity, g.key);
  }
  return byUrl;
}

/**
 * The stored gig a listing names: by `sourceId` + `externalId`, then by the
 * listing identity of `url` or of its ATS and board URLs, and otherwise a
 * new gig under the `import` source keyed by the URL. With
 * `matchLikeRecord` (#672), a row with no `sourceId` is matched as
 * record_application matches (`findGigForApplication()`), and a new gig
 * goes under the configured source its host maps to when one does.
 */
function gigForListing(
  row: { url: string; title: string; company?: string | null; description?: string | null; sourceId?: string; externalId?: string },
  byUrl: Map<string, string>,
  urls: { boardUrl: string | null; atsUrl: string | null },
  opts: DbOption & AssessOption & ImportMatchOptions,
): { key: string; created: boolean } {
  const db = opts.db ?? getDb();
  const identity = listingIdentity(row.url);
  if (!identity) throw new Error(`"url" must be the real http(s) listing or application URL`);
  const keyed = row.sourceId !== undefined && row.externalId !== undefined;
  let key = keyed
    ? gigKey(row.sourceId!, row.externalId!)
    : [row.url, urls.boardUrl, urls.atsUrl].map((u) => (u ? byUrl.get(listingIdentity(u) ?? "") : undefined)).find(Boolean);
  if (key && getGig(key, { db })) return { key, created: false };
  if (!keyed && opts.matchLikeRecord) {
    const recordUrls = urls.boardUrl ?? urls.atsUrl ? urls : { boardUrl: row.url, atsUrl: null };
    const found = findGigForApplication(db, recordUrls, { title: row.title, company: row.company });
    if (!("none" in found)) return { key: found.key, created: false };
    if (sourceForUrls([recordUrls.boardUrl, recordUrls.atsUrl], opts.sources ?? [])) {
      const { gig } = newGigForApplication(recordUrls, { title: row.title, company: row.company }, opts.sources ?? [], found.none);
      const description = row.description?.trim() || undefined;
      const made = ensureGig({ ...gig, ...(description && { description }) }, { db, assess: opts.assess });
      byUrl.set(identity, made.key);
      return { key: made.key, created: made.inserted };
    }
  }
  const sourceId = row.sourceId ?? "import";
  const externalId = row.externalId ?? createHash("sha256").update(identity).digest("hex").slice(0, 16);
  const description = row.description?.trim() || undefined;
  const made = ensureGig(
    { sourceId, externalId, ...titleAndNote(row.title), company: row.company?.trim() || undefined, url: row.url, ...(description && { description }) },
    { db, assess: opts.assess },
  );
  key = made.key;
  byUrl.set(identity, key);
  return { key, created: made.inserted };
}

/** The stored gig any of these URLs names, however the URL is spelt: a gig whose URL names the job, or an application recorded with it as the ATS or board URL. */
function storedGigForApplicationUrls(db: NonNullable<DbOption["db"]>, urls: { boardUrl: string | null; atsUrl: string | null }): string | undefined {
  const wanted = jobIdentities(urls.boardUrl, urls.atsUrl);
  const names = (...candidates: (string | null)[]) => [...jobIdentities(...candidates)].some((id) => wanted.has(id));
  const gigs = db.prepare("SELECT key, url FROM gigs ORDER BY key").all() as unknown as { key: string; url: string }[];
  const recorded = db.prepare("SELECT gig_key, ats_url, board_url FROM applications ORDER BY submitted_at, gig_key").all() as unknown as {
    gig_key: string; ats_url: string | null; board_url: string | null;
  }[];
  return gigs.find((g) => names(g.url))?.key ?? recorded.find((a) => names(a.ats_url, a.board_url))?.gig_key;
}

/** How the gig for an application given by URL was found or made (#564), as record_application reports it. */
export interface ApplicationGigMatch {
  key: string;
  created: boolean;
  /** `url`: a stored gig names one of the URLs; `company-role`: one stored gig has the same employer and title; `new`: none did. */
  by: "url" | "company-role" | "new";
  sourceId: string;
  reason: string;
}

interface ApplicationGigInput { boardUrl?: string | null; atsUrl?: string | null; title?: string | null; company?: string | null }

/**
 * The stored gig an application given by URL is for, without writing (#564):
 * one that any of the URLs names, else the one stored gig with the same
 * employer and title (`sameCompanyRole()`) and no application recorded
 * yet. A gig that already has an application is never picked by company
 * and title, so a second application to a reposted role is not folded
 * into the first; check_submit still reports it as the same employer and
 * title. Several candidates is no match.
 */
function findGigForApplication(
  db: NonNullable<DbOption["db"]>,
  urls: { boardUrl: string | null; atsUrl: string | null },
  input: ApplicationGigInput,
): Omit<ApplicationGigMatch, "created"> | { none: string } {
  let byUrl: Map<string, string> | undefined;
  const named = storedGigForApplicationUrls(db, urls)
    ?? [urls.boardUrl, urls.atsUrl].map((u) => (u ? (byUrl ??= gigsByListing(db)).get(listingIdentity(u) ?? "") : undefined)).find(Boolean);
  const gigSource = (key: string) => getGig(key, { db })?.sourceId ?? key.slice(0, key.indexOf(":"));
  if (named) return { key: named, by: "url", sourceId: gigSource(named), reason: `matched stored gig ${named}: it names the same job URL` };
  const title = input.title?.trim();
  const company = input.company?.trim();
  if (!title || !company) return { none: "no stored gig names that URL" };
  const rows = db.prepare(`SELECT key, title, company FROM gigs WHERE company IS NOT NULL ORDER BY key`).all() as unknown as { key: string; title: string; company: string }[];
  const same = rows.filter((g) => sameCompanyRole({ company, role: title }, { company: g.company, role: g.title }));
  const applied = new Set((db.prepare("SELECT gig_key FROM applications").all() as unknown as { gig_key: string }[]).map((r) => r.gig_key));
  const open = same.filter((g) => !applied.has(g.key));
  if (open.length === 1) {
    const key = open[0]!.key;
    return { key, by: "company-role", sourceId: gigSource(key), reason: `matched stored gig ${key}: no gig names that URL, and it is the one stored gig for "${title}" at ${company} with no application yet` };
  }
  if (open.length > 1) return { none: `no stored gig names that URL, and ${open.length} stored gigs share "${title}" at ${company} (${open.map((g) => g.key).join(", ")}), so none was picked` };
  if (same.length > 0) return { none: `no stored gig names that URL; ${same.map((g) => g.key).join(", ")} for "${title}" at ${company} already has an application, so this one is filed separately` };
  return { none: "no stored gig names that URL or has the same company and role" };
}

/**
 * The title a new gig is stored under, with a ledger note the caller wrote
 * into it ("Head of Engineering (remote; pay unknown)") kept apart in
 * `raw.ledgerNote` (#807), so the stored title is the job's own.
 */
function titleAndNote(title: string): Pick<Gig, "title" | "raw"> {
  const { title: bare, note } = splitLedgerNote(title.trim());
  return note ? { title: bare, raw: { ledgerNote: note } } : { title: bare };
}

/**
 * The gig an application given by URL would be filed under when no stored
 * gig matches (#564): keyed by the URL's listing identity, under the
 * configured source whose host the board URL (or else the ATS URL) is on,
 * and under `import` only when neither maps to one.
 */
function newGigForApplication(
  urls: { boardUrl: string | null; atsUrl: string | null },
  input: ApplicationGigInput,
  sources: readonly SourceHosts[],
  why: string,
): { gig: Gig; reason: string } {
  const url = urls.boardUrl ?? urls.atsUrl!;
  const identity = listingIdentity(url);
  if (!identity) throw new Error(`"url" must be the real http(s) listing or application URL`);
  if (!input.title?.trim()) throw new Error("no stored gig matches that URL; give the job \"title\" (and \"company\") so one can be recorded");
  const source = sourceForUrls([urls.boardUrl, urls.atsUrl], sources);
  const sourceId = source?.sourceId ?? "import";
  const externalId = createHash("sha256").update(identity).digest("hex").slice(0, 16);
  const filed = source
    ? `filed under source "${sourceId}", the configured source for ${source.host}`
    : `filed under "import": no configured source reads ${[urls.boardUrl, urls.atsUrl].filter(Boolean).map((u) => new URL(u!).hostname).join(" or ")}`;
  return {
    gig: { sourceId, externalId, ...titleAndNote(input.title), company: input.company?.trim() || undefined, url },
    reason: `${why}; ${filed}`,
  };
}

/**
 * The gig to record an application against when the caller has a URL but
 * no gig key (a browser agent applying from a board gigradar does not
 * scan): the stored gig any of the URLs names, else the one open stored
 * gig with the same company and role, else a new one under the configured
 * source the URL's host maps to (`import` when none does) (#564). `title`
 * is required for a new gig. Inserts; only record_application calls it
 * (check_submit uses resolveGigForApplicationUrls(), which never does).
 */
export function gigForApplicationUrls(
  input: ApplicationGigInput,
  opts: DbOption & AssessOption & { sources?: readonly SourceHosts[] } = {},
): ApplicationGigMatch {
  const db = opts.db ?? getDb();
  const urls = applicationUrls(input.atsUrl, input.boardUrl);
  if (!(urls.boardUrl ?? urls.atsUrl)) throw new Error("give a gigKey, or the boardUrl or atsUrl the application was made on");
  return withTransaction(db, () => {
    const found = findGigForApplication(db, urls, input);
    if (!("none" in found)) return { ...found, created: false };
    const { gig, reason } = newGigForApplication(urls, input, opts.sources ?? [], found.none);
    const made = ensureGig(gig, { db, assess: opts.assess });
    return { key: made.key, created: made.inserted, by: made.inserted ? "new" : "url", sourceId: gig.sourceId, reason: made.inserted ? `created ${made.key}: ${reason}` : `matched stored gig ${made.key}` };
  });
}

/**
 * gigForApplicationUrls() without the insert (PANT-3102): the stored gig it
 * would match, or the gig it would record, unsaved, as `transient`. A
 * question about a job writes nothing. `title` is required for a
 * transient gig.
 */
export function resolveGigForApplicationUrls(
  input: ApplicationGigInput,
  opts: DbOption & { sources?: readonly SourceHosts[] } = {},
): { key: string } | { transient: Gig } {
  const db = opts.db ?? getDb();
  const urls = applicationUrls(input.atsUrl, input.boardUrl);
  if (!(urls.boardUrl ?? urls.atsUrl)) throw new Error("give a gigKey, or the boardUrl or atsUrl the application was made on");
  const found = findGigForApplication(db, urls, input);
  if (!("none" in found)) return { key: found.key };
  if (!input.title?.trim()) throw new Error("no stored gig matches that URL; give the job \"title\" (and \"company\") so it can be judged");
  const { gig } = newGigForApplication(urls, input, opts.sources ?? [], found.none);
  const key = gigKey(gig.sourceId, gig.externalId);
  return getGig(key, { db }) ? { key } : { transient: gig };
}

/**
 * Count observed submissions across channels in the trailing 24 hours. An
 * application known only by its day counts whenever that local day (in
 * `timeZone`, the owner's) overlaps the window, so the cap can only err
 * towards blocking a send.
 */
export function countRecentApplications(now: string, opts: DbOption & { timeZone?: string } = {}): number {
  const db = opts.db ?? getDb();
  const end = new Date(now);
  const cutoff = new Date(end.getTime() - 86_400_000).toISOString();
  // An application whose date is unknown (date_known = 0) was only seen on
  // a board today; nothing says it was sent in these 24 hours.
  const row = db.prepare(`SELECT COUNT(*) AS total FROM applications
    WHERE submitted_at > ? AND submitted_at <= ? AND date_known = 1 AND submitted_precision <> 'day'`)
    .get(cutoff, end.toISOString()) as { total: number };
  // A local day lasts at most 25 hours, so one starting two days before the cutoff cannot reach it.
  const zone = dayZone(opts.timeZone);
  const days = db.prepare(`SELECT submitted_at FROM applications
    WHERE submitted_at > ? AND submitted_at <= ? AND date_known = 1 AND submitted_precision = 'day'`)
    .all(new Date(end.getTime() - 3 * 86_400_000).toISOString(), end.toISOString()) as { submitted_at: string }[];
  return row.total + days.filter((day) => localDayEnd(day.submitted_at, zone) > Date.parse(cutoff)).length;
}

/** Which of `gigKeys` have a recorded application. */
export function gigsWithRecordedApplication(gigKeys: string[], opts: DbOption = {}): Set<string> {
  const unique = [...new Set(gigKeys)];
  if (unique.length === 0) return new Set();
  const db = opts.db ?? getDb();
  const rows = db.prepare(`SELECT gig_key FROM applications WHERE gig_key IN (${unique.map(() => "?").join(", ")})`)
    .all(...unique) as { gig_key: string }[];
  return new Set(rows.map((row) => row.gig_key));
}

interface PayRow {
  key: string;
  rate_min: number | null;
  rate_max: number | null;
  rate_unit: string | null;
  employment_type: string | null;
  contract_to_hire: number | null;
  comp_anomaly: string | null;
}

/** The gig fields payMarkers() reads, from the gig's stored columns. */
function payFields(row: PayRow): PayMarkerFields {
  return {
    rate: row.rate_unit ? { min: row.rate_min ?? undefined, max: row.rate_max ?? undefined, unit: row.rate_unit as NonNullable<Gig["rate"]>["unit"] } : undefined,
    employmentType: (row.employment_type as Gig["employmentType"] | null) ?? undefined,
    contractToHire: row.contract_to_hire === null ? undefined : row.contract_to_hire === 1,
    compAnomaly: row.comp_anomaly ? JSON.parse(row.comp_anomaly) : undefined,
  };
}

/** Every recorded application, newest first, with its gig's unknown-pay markers (#657) and confirmation emails. */
export function listApplications(opts: DbOption = {}) {
  const db = opts.db ?? getDb();
  const rows = db.prepare(`${APPLICATION_QUERY} ORDER BY submitted_at DESC, gig_key`).all() as unknown as ApplicationRow[];
  const emails = db.prepare(`SELECT * FROM application_confirmation_emails
    ORDER BY received_at DESC`).all() as unknown as ConfirmationEmailRow[];
  const emailsByGig = new Map<string, ConfirmationEmailRow[]>();
  for (const email of emails) {
    const existing = emailsByGig.get(email.gig_key);
    if (existing) existing.push(email);
    else emailsByGig.set(email.gig_key, [email]);
  }
  const pay = new Map((db.prepare(`SELECT gigs.key, gigs.rate_min, gigs.rate_max, gigs.rate_unit, gigs.employment_type,
    gigs.contract_to_hire, gigs.comp_anomaly FROM applications JOIN gigs ON gigs.key = applications.gig_key`)
    .all() as unknown as PayRow[]).map((row) => [row.key, payMarkers(payFields(row))]));
  return rows.map((row) => ({
    ...toApplication(row),
    ...pay.get(row.gig_key),
    emails: (emailsByGig.get(row.gig_key) ?? []).map((email) => ({
      id: JSON.stringify([email.mailbox, email.message_id]),
      subject: email.subject,
      receivedAt: email.received_at,
    })),
  }));
}

export const CONFIRMATION_LOOKBACK_DAYS = 30;

export function hasRecentApplications(now: number, opts: DbOption = {}): boolean {
  const cutoff = new Date(now - CONFIRMATION_LOOKBACK_DAYS * 86_400_000).toISOString();
  return Boolean((opts.db ?? getDb()).prepare("SELECT 1 FROM applications WHERE submitted_at >= ? LIMIT 1").get(cutoff));
}

interface ConfirmationEmail {
  mailbox: string;
  messageId: string;
  subject: string;
  receivedAt: string;
  urls: string[];
}

export function isConfirmationSubject(subject: string): boolean {
  return /^(?:thank(?:s| you) for applying\b|(?:your )?application (?:was |has been |successfully )?(?:submitted|received)\b|you (?:have )?applied(?: successfully)? to\b|(?:we received|we've received) your application\b)/i.test(subject.trim());
}

/** Attach only a confirmation with a unique, previously sent listing match. */
export function matchApplicationConfirmation(email: ConfirmationEmail, opts: DbOption = {}): string | undefined {
  if (!isConfirmationSubject(email.subject)) return undefined;
  const db = opts.db ?? getDb();
  const receivedAt = new Date(email.receivedAt).toISOString();
  const matches = new Set(email.urls.map(listingIdentity).filter(Boolean));
  if (matches.size === 0) return undefined;
  return withTransaction(db, () => {
    const prior = db.prepare("SELECT gig_key FROM application_confirmation_emails WHERE mailbox = ? AND message_id = ?")
      .get(email.mailbox, email.messageId) as { gig_key: string } | undefined;
    if (prior) return prior.gig_key;

    const cutoff = new Date(Date.parse(receivedAt) - CONFIRMATION_LOOKBACK_DAYS * 86_400_000).toISOString();
    const rows = db.prepare(`${APPLICATION_QUERY} WHERE submitted_at BETWEEN ? AND ?`)
      .all(cutoff, receivedAt) as unknown as ApplicationRow[];
    const candidates = rows.filter((row) => matches.has(listingIdentity(row.url)));
    if (candidates.length !== 1) return undefined;
    const gigKey = candidates[0]!.gig_key;
    db.prepare(`INSERT INTO application_confirmation_emails (mailbox, message_id, gig_key, subject, received_at)
      VALUES (?, ?, ?, ?, ?)`).run(email.mailbox, email.messageId, gigKey, email.subject, receivedAt);
    return gigKey;
  });
}

/** Reserve capacity before sending so overlapping scheduler runs cannot use the same slot. */
export function reserveApplicationSubmission(
  gigKey: string,
  dailyCap: number,
  opts: DbOption & { config?: Pick<Config, "apply"> & { profile?: Pick<Config["profile"], "timezone"> } } = {},
): boolean {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    const gig = getGig(gigKey, { db });
    if (!evaluateCompanyCap(gig?.company, opts.config ?? {}, { db, excludeGigKey: gigKey }).allowed) return false;
    const pending = db.prepare("SELECT COUNT(*) AS total FROM application_drafts WHERE status = 'submitting'")
      .get() as { total: number };
    const timeZone = opts.config?.profile?.timezone;
    if (countRecentApplications(new Date().toISOString(), { db, timeZone }) + pending.total >= dailyCap) return false;

    const result = db.prepare(`UPDATE application_drafts SET status = 'submitting'
      WHERE gig_key = ? AND status IN ('draft', 'approved')
        AND EXISTS (SELECT 1 FROM gigs WHERE gigs.key = application_drafts.gig_key AND gigs.status = 'new' AND gigs.unavailable_since IS NULL)
        AND NOT EXISTS (SELECT 1 FROM applications WHERE applications.gig_key = application_drafts.gig_key)`)
      .run(gigKey);
    return Number(result.changes) === 1;
  });
}

/** Count all ledger rows, grouping only proposed fills by the evidence used. */
export function backfillApplicationTags(
  { dryRun = true }: { dryRun?: boolean } = {},
  opts: DbOption & { platformAliases?: PlatformAliases } = {},
) {
  const db = opts.db ?? getDb();
  function scan() {
    const rows = db.prepare(`SELECT a.gig_key, a.channel, a.ats_url, a.board_url,
        a.discovery_board, a.apply_platforms, a.tags_provenance, g.url, g.source_id
      FROM applications a LEFT JOIN gigs g ON g.key = a.gig_key`).all() as unknown as
      (Pick<ApplicationRow, "gig_key" | "channel" | "ats_url" | "board_url" | "discovery_board" | "apply_platforms" | "tags_provenance">
        & { url: string | null; source_id: string | null })[];
    const update = dryRun ? undefined : db.prepare(`UPDATE applications SET
      discovery_board = COALESCE(discovery_board, ?),
      apply_platforms = COALESCE(apply_platforms, ?),
      tags_provenance = COALESCE(tags_provenance, ?)
      WHERE gig_key = ? AND tags_provenance IS NOT 'recorded'`);
    const byProvenance = { "backfill-channel": 0, "backfill-url": 0, "backfill-source": 0, unknown: 0 };
    let filled = 0;
    for (const row of rows) {
      if (row.tags_provenance === "recorded") continue;
      if (row.discovery_board !== null && row.apply_platforms !== null && row.tags_provenance !== null) continue;
      const tags = deriveApplicationTags(
        { channel: row.channel, atsUrl: row.ats_url, boardUrl: row.board_url },
        { url: row.url, sourceId: row.source_id },
        { aliases: opts.platformAliases },
      );
      update?.run(tags.discoveryBoard, JSON.stringify(tags.applyPlatforms), tags.provenance, row.gig_key);
      byProvenance[tags.provenance]++;
      filled++;
    }
    return { dryRun, scanned: rows.length, filled, byProvenance, skipped: rows.length - filled };
  }
  return dryRun ? scan() : withTransaction(db, scan);
}

/** One gig whose stored title carried a ledger note, as `repairLedgerNoteTitles()` reports it. */
export interface LedgerNoteTitleRepair {
  gigKey: string;
  /** The title as it was stored. */
  from: string;
  /** The title without its note. */
  to: string;
  note: string;
  /** False when the gig's raw payload is not an object, so the note is dropped rather than kept in `raw.ledgerNote`. */
  noteKept: boolean;
}

/**
 * One-off repair (#807): re-derives the stored title of every gig with an
 * application on record whose title carries a ledger note ("Head of
 * Engineering (remote; pay unknown)"), storing the bare title and keeping
 * the note in `raw.ledgerNote` (a `raw` that is not an object is left as it
 * is). Such titles already match a repost in sameCompanyRole(); the repair
 * makes the stored title the job's own, as an import now stores it. A dry
 * run (the default) reports the same and changes nothing. Running it again
 * changes nothing.
 */
export function repairLedgerNoteTitles({ dryRun = true }: { dryRun?: boolean } = {}, opts: DbOption = {}): { dryRun: boolean; repaired: LedgerNoteTitleRepair[] } {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    const rows = db.prepare(`SELECT key, title, raw FROM gigs WHERE key IN (SELECT gig_key FROM applications) ORDER BY key`)
      .all() as unknown as { key: string; title: string; raw: string | null }[];
    const update = db.prepare("UPDATE gigs SET title = ?, raw = ? WHERE key = ?");
    const repaired: LedgerNoteTitleRepair[] = [];
    for (const row of rows) {
      const { title, note } = splitLedgerNote(row.title);
      if (note === null) continue;
      let raw = row.raw;
      let noteKept = false;
      try {
        const parsed: unknown = raw === null ? {} : JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          raw = JSON.stringify({ ...parsed, ledgerNote: note });
          noteKept = true;
        }
      } catch {
        // A payload that cannot be read is kept as it is; the title is still repaired.
      }
      repaired.push({ gigKey: row.key, from: row.title, to: title, note, noteKept });
      if (!dryRun) update.run(title, raw, row.key);
    }
    return { dryRun, repaired };
  });
}
