import { assessGig } from "../apply/assess.js";
import { TrackerCountGap, TrackerParseFailed } from "./count-gap.js";
// The one reconciler every status tracker shares (#289): rows from a
// board's applications page in, stage history out. It takes rows from
// anywhere (a tracker's own fetch, a pasted snapshot), so nothing here
// opens a browser.
import { sameCompanyRole } from "../apply/dedupe.js";
import { SessionAuthError } from "../auth/browser-session.js";
import { VerificationChallengeError } from "../sources/verification-challenge.js";
import { sentFromAddress } from "../apply/sent-from.js";
import type { ApplicationStage } from "../store/application-stages.js";
import { listingIdentity, recordApplication, recordApplicationEvent, setApplicationStage, setApplicationThread } from "../store/applications.js";
import { getDb, withTransaction } from "../store/db.js";
import { ensureGig, listGigAliases, listGigs, setOutcome, setStatus, type AssessOption, type DbOption } from "../store/gigs.js";
import { recordTrackerRun, type TrackerRunSummary } from "../store/tracker-runs.js";
import { saveTrackerSnapshot, type TrackerSnapshotVia } from "../store/tracker-snapshots.js";
import type { StoredGig } from "../store/types.js";
import type { Config } from "../types.js";
import { recordBoardThreads } from "./threads.js";
import { recordSchedulingRequest } from "../scheduling/requests.js";
import { recordTrackerDeadlines } from "./deadlines.js";
import { getTracker, trackerGigSourceId, trackerSourceId, type StatusTracker, type TrackerRow, type TrackerThread } from "./tracker.js";

export interface TrackerSyncResult {
  trackerId: string;
  /** Rows read from the board. */
  rows: number;
  threadsSynced?: number;
  threadError?: string;
  threadNeedsSignIn?: true;
  outcome?: "ok" | "partial" | "parse-failed";
  reportedRows?: number;
  /** With `parse-failed`: the page that showed job rows none of which could be read, and how many it showed. */
  pageUrl?: string;
  jobRows?: number;
  /** Applications whose stage changed. */
  moved: { gigKey: string; title: string; company: string | null; from: ApplicationStage; to: ApplicationStage; label: string }[];
  /** Applications gigradar did not know about, now recorded as found on the board. `gigCreated` is false when the gig was already stored (under any source). */
  found: { gigKey: string; title: string; company: string | null; stage: ApplicationStage; gigCreated: boolean }[];
  /** Applications already at the stage the board shows. */
  current: { gigKey: string; title: string; stage: ApplicationStage }[];
  /** Facts recorded without moving a stage. */
  events: { gigKey: string; event: string }[];
  /** Applications started on the board and not submitted. Listed, never recorded as applied. `gigKey` is the stored gig the row is about, when there is one. */
  unfinished: { gigKey: string | null; title: string; company: string; jobId?: string; jobUrl?: string }[];
  /** Rows that could not be placed: no title, or more than one stored application fits. No application or stage is written for them; an assessment the row asks for still reaches the due list. */
  unmatched: (TrackerRow & { reason: "no-title" | "ambiguous"; matchCount?: number; candidateGigKeys?: string[] })[];
  /** Labels the tracker has no meaning for, verbatim. The row is still matched; its stage is left alone. */
  unknownLabels: { label: string; gigKey: string | null; title: string; company: string }[];
}

export function summarizeTrackerSync(result: TrackerSyncResult): TrackerRunSummary {
  return {
    rows: result.rows,
    ...(result.reportedRows === undefined ? {} : { reportedRows: result.reportedRows }),
    moved: result.moved.length,
    found: result.found.length,
    current: result.current.length,
    unmatched: result.unmatched.length,
    unknownLabels: result.unknownLabels.length,
    ambiguous: result.unmatched.flatMap((row) => row.candidateGigKeys ? [row.candidateGigKeys] : []),
  };
}

function normalizeTitle(t: string): string {
  return t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

const PROGRESS: Partial<Record<ApplicationStage, number>> = { applied: 0, viewed: 1, assessment: 2, screen: 3, proposed: 4, interview: 5, offer: 6 };

/**
 * Whether what the board shows should replace the stage on record. A
 * board is slow and coarse: its "applied" never undoes anything, a
 * weaker in-progress label never undoes a stronger one learned elsewhere
 * (mail said interview, the board still says viewed), and "expired" or
 * "ghosted" never replaces an explicit decision.
 */
export function shouldMoveStage(current: ApplicationStage, next: ApplicationStage, gig?: Pick<StoredGig, "outcomeSource" | "outcomeReason">): boolean {
  // A board can replay progress labels before its final badge in the same row.
  if (current === "expired" && (gig?.outcomeSource === "email" || gig?.outcomeSource === "manual") &&
      gig.outcomeReason && gig.outcomeReason !== "withdrawn") return false;
  if (next === current || next === "applied") return false;
  const from = PROGRESS[current];
  const to = PROGRESS[next];
  if (from !== undefined && to !== undefined) return to > from;
  if ((next === "expired" || next === "ghosted") && (current === "rejected" || current === "withdrawn" || current === "offer")) return false;
  return true;
}

/**
 * The id a gig created for a row gets. On a board: the board's job id,
 * else the row's own page, else company + title. From an ATS portal the
 * same, led by the tracker id ("mygreenhouse:4012345"), because every
 * portal shares the one `ats-portal` source id.
 */
function externalIdFor(tracker: StatusTracker, row: TrackerRow): string {
  const id = boardExternalId(row);
  return tracker.kind === "ats-portal" ? `${tracker.id}:${id}` : id;
}

function boardExternalId(row: TrackerRow): string {
  if (row.jobId) return row.jobId;
  if (row.applicationUrl) {
    try {
      return new URL(row.applicationUrl).pathname.replace(/^\/+|\/+$/g, "");
    } catch {
      // fall through to the synthetic id
    }
  }
  return `applied-${normalizeTitle(`${row.company} ${row.title}`).replace(/\s+/g, "-")}`;
}

type Match = { gig: StoredGig } | { ambiguous: string[] } | undefined;

// A.Team's fast-apply id identifies a submission, even when several
// submissions share the same mission. Older edit URLs carry both ids.
function applicationId(value?: string | null): string | undefined {
  if (!value) return;
  const url = URL.parse(value);
  if (!url || url.username || url.password || !["https://platform-v2.a.team", "https://platform.a.team"].includes(url.origin)) return;
  return /^\/(?:mission-applications\/fast-apply|mission\/[\w-]+\/(?:apply\/[\w-]+\/edit|application))\/([\w-]+)\/?$/.exec(url.pathname)?.[1];
}

function ateamEvidence(db: ReturnType<typeof getDb>) {
  const ids = new Map<string, Set<string>>();
  const add = (key: string, value?: string | null) => {
    const app = applicationId(value);
    if (!app) return;
    if (!ids.has(key)) ids.set(key, new Set());
    ids.get(key)!.add(app);
  };
  for (const gig of listGigs({}, { db })) {
    add(gig.key, gig.url);
    add(gig.key, gig.applyUrl);
  }
  for (const alias of listGigAliases({ db })) add(alias.gig_key, alias.url);
  const applied = new Set<string>();
  for (const app of db.prepare("SELECT gig_key, board_url, confirmation FROM applications").all()) {
    const key = String(app.gig_key);
    applied.add(key);
    add(key, String(app.board_url));
    add(key, String(app.confirmation));
  }
  for (const entry of db.prepare("SELECT gig_key, evidence FROM application_stage_history WHERE evidence LIKE '%a.team/%'").all()) {
    for (const url of String(entry.evidence).match(/https:\/\/[^\s)]+/g) ?? []) add(String(entry.gig_key), url);
  }
  return { ids, applied, add };
}

function matchAteamApplication(row: TrackerRow, id: string, gigs: readonly StoredGig[], { ids, applied }: ReturnType<typeof ateamEvidence>): Match {
  const exact = gigs.filter((g) => ids.get(g.key)?.has(id));
  if (exact.length === 1 && ids.get(exact[0]!.key)?.size === 1) return { gig: exact[0]! };
  // Even one old mission-only application could be a different role.
  const candidates = exact.length ? exact : gigs.filter((g) => {
    if (ids.has(g.key) || !applied.has(g.key)) return false;
    if (row.jobId && g.sourceId === "ateam" && row.jobId === g.externalId) return true;
    if (!g.company || !row.company) return g.sourceId === "ateam" && normalizeTitle(g.title) === normalizeTitle(row.title);
    return sameCompanyRole({ company: g.company, role: g.title }, { company: row.company, role: row.title });
  });
  if (candidates.length) return { ambiguous: candidates.map((g) => g.key).sort() };
}

function pick(candidates: StoredGig[]): Match {
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return { gig: candidates[0]! };
  return { ambiguous: candidates.map((gig) => gig.key).sort() };
}

/**
 * Finds the stored gig a row is about, across every source id.
 * 1. By identity: the board's job id (as the `externalId` of a gig from
 *    this board, or read out of any gig's URL), the row's job or
 *    application URL, or the id a gig created for this row would have.
 * 2. Otherwise by company and normalised title (`sameCompanyRole()`); when
 *    either side has no company, by title alone among this board's gigs.
 * Multiple fits at the same matching step are reported with every candidate
 * key so the user can review and merge duplicate gigs.
 */
function matchRow(tracker: StatusTracker, row: TrackerRow, gigs: readonly StoredGig[], aliases: ReturnType<typeof listGigAliases>, identityOnly = false): Match {
  const portal = tracker.kind === "ats-portal";
  const own = new Set([tracker.id, trackerSourceId(tracker), trackerGigSourceId(tracker)]);
  const identities = new Set([row.jobUrl, row.applicationUrl].flatMap((u) => (u ? [listingIdentity(u)] : [])).filter(Boolean));
  const externalId = externalIdFor(tracker, row);
  // Every portal shares the ats-portal source id: a bare job id there could be another portal's.
  const sameIdentity = (sourceId: string, id: string, url: string) =>
    (own.has(sourceId) && (id === externalId || (!portal && id === row.jobId))) ||
    (row.jobId !== undefined && tracker.jobIdFromUrl?.(url) === row.jobId) ||
    identities.has(listingIdentity(url));
  const linked = new Set(aliases.filter((alias) => sameIdentity(alias.source_id, alias.external_id, alias.url)).map((alias) => alias.gig_key));
  const byIdentity = gigs.filter((g) => linked.has(g.key) || sameIdentity(g.sourceId, g.externalId, g.url));
  const strong = pick(byIdentity);
  if (strong || identityOnly) return strong;

  // A portal's job id is the employer board's number: on another source it could be anything.
  if (row.jobId && !portal) {
    const byExternalId = pick(gigs.filter((g) => g.externalId === row.jobId));
    if (byExternalId) return byExternalId;
  }

  const title = normalizeTitle(row.title);
  const byName = gigs.filter((g) =>
    g.company && row.company
      ? sameCompanyRole({ company: g.company, role: g.title }, { company: row.company, role: row.title })
      : own.has(g.sourceId) && (!portal || g.externalId.startsWith(`${tracker.id}:`)) && normalizeTitle(g.title) === title,
  );
  return pick(byName);
}

export function recordPartialTrackerRun(trackerId: string, gap: TrackerCountGap, opts: ReconcileOptions): TrackerSyncResult {
  const result: TrackerSyncResult = {
    trackerId, rows: gap.read, reportedRows: gap.reported, outcome: "partial",
    moved: [], found: [], current: [], events: [], unfinished: [], unmatched: [], unknownLabels: [],
  };
  recordTrackerRun({ trackerId, outcome: "partial", summary: summarizeTrackerSync(result), error: gap.message, ranAt: opts.now }, opts);
  return result;
}

export function reconcileTrackerThreads(tracker: StatusTracker, threads: readonly TrackerThread[], opts: ReconcileOptions = {}): number {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    const applied = new Set(db.prepare("SELECT gig_key FROM applications").all().map((row) => String(row.gig_key)));
    const gigs = listGigs({}, { db }).filter((gig) => applied.has(gig.key));
    const aliases = listGigAliases({ db });
    return recordBoardThreads(tracker, threads, (thread) => {
      const title = thread.title ?? "";
      const row = { ...thread, company: thread.company ?? "", title, stageLabel: "" };
      const normalized = tracker.normalizeRow?.(row, { readAt: opts.now ?? new Date().toISOString() }) ?? row;
      const match = matchRow(tracker, normalized, gigs, aliases, !title);
      return match && "gig" in match ? match.gig : undefined;
    }, { db, now: opts.now });
  });
}

/**
 * The page showed job rows and none could be read. Recorded as its own
 * outcome with the page address, never as an empty sync: nothing is
 * written to the ledger.
 */
export function recordParseFailedTrackerRun(trackerId: string, failure: TrackerParseFailed, opts: ReconcileOptions): TrackerSyncResult {
  const result: TrackerSyncResult = {
    trackerId, rows: 0, outcome: "parse-failed", pageUrl: failure.pageUrl, jobRows: failure.jobRows,
    moved: [], found: [], current: [], events: [], unfinished: [], unmatched: [], unknownLabels: [],
  };
  recordTrackerRun({ trackerId, outcome: "parse-failed", summary: summarizeTrackerSync(result), error: failure.message, ranAt: opts.now }, opts);
  return result;
}

export interface ReconcileOptions extends DbOption, AssessOption {
  now?: string;
  /** The address the board account is registered to (#294), recorded on applications found there. */
  sentFrom?: string | null;
  /** The owner's zone (`profile.timezone`), so a board's date lands on the owner's day (#501). */
  timeZone?: string;
}

/**
 * Applies a board's rows to the applications ledger. For each row: find
 * its gig (`matchRow()`); record the application as found on the board
 * when there is none (on the stored gig when one exists under any source,
 * so no duplicate gig is made); then move its stage or record an event as
 * the tracker's label map says, and record what the row says is due
 * (`recordTrackerDeadlines()`). Each row is its own transaction, and
 * running the same rows twice changes nothing the second time.
 */
export function reconcileTrackerRows(tracker: StatusTracker, rows: readonly TrackerRow[], opts: ReconcileOptions = {}): TrackerSyncResult {
  const db = opts.db ?? getDb();
  const now = new Date(opts.now ?? Date.now()).toISOString();
  const result: TrackerSyncResult = { trackerId: tracker.id, rows: rows.length, moved: [], found: [], current: [], events: [], unfinished: [], unmatched: [], unknownLabels: [] };
  const hasApplicationStmt = db.prepare("SELECT 1 FROM applications WHERE gig_key = ?");
  const hasApplication = (key: string) => Boolean(hasApplicationStmt.get(key));
  const meaning = (label: string) => {
    const key = label.trim().toLowerCase();
    return Object.hasOwn(tracker.labels, key) ? tracker.labels[key] : undefined;
  };

  const ateam = tracker.id === "ateam" ? ateamEvidence(db) : undefined;
  for (const raw of rows) {
    const row = tracker.normalizeRow ? tracker.normalizeRow(raw, { readAt: now }) : raw;
    const listKind = row.list === undefined ? undefined : tracker.lists?.[row.list];
    if (listKind === "not-applied") continue;
    // A row with no title can still be placed by the board's own id or
    // link; it can never be matched by name or given a gig of its own.
    const untitled = row.title.trim().length === 0;
    const hasIdentity = row.jobId !== undefined || row.jobUrl !== undefined || row.applicationUrl !== undefined;
    if (listKind === "unfinished") {
      const about = hasIdentity ? matchRow(tracker, row, listGigs({}, { db }), listGigAliases({ db }), true) : undefined;
      if (about && "ambiguous" in about) {
        result.unmatched.push({ ...row, reason: "ambiguous", matchCount: about.ambiguous.length, candidateGigKeys: about.ambiguous });
      }
      result.unfinished.push({
        gigKey: about && "gig" in about ? about.gig.key : null,
        title: row.title,
        company: row.company,
        ...(row.jobId !== undefined ? { jobId: row.jobId } : {}),
        ...(row.jobUrl !== undefined ? { jobUrl: row.jobUrl } : {}),
      });
      continue;
    }
    const appId = tracker.id === "ateam" ? applicationId(row.applicationUrl) : undefined;
    const fastId = appId && row.applicationUrl?.includes("/mission-applications/fast-apply/") ? appId : undefined;
    const reason = fastId && /^(concluded|closed)$/i.test(row.stageLabel) ? row.statusReason : undefined;
    const labels = [reason && meaning(reason) ? reason : row.stageLabel, ...(row.signals ?? [])].filter((label) => label.trim());
    const unknown = labels.filter((label) => !meaning(label));
    const reportUnknown = (gigKey: string | null) => {
      for (const label of unknown) {
        result.unknownLabels.push({ label, gigKey, title: row.title, company: row.company });
      }
    };
    // A row that cannot be placed still reaches the due list, with no application.
    const rowEvidence = row.applicationUrl ?? row.jobUrl ?? tracker.listUrl;
    if (untitled && !hasIdentity) {
      result.unmatched.push({ ...row, reason: "no-title" });
      recordTrackerDeadlines(undefined, row, rowEvidence, { db, now });
      reportUnknown(null);
      continue;
    }
    withTransaction(db, () => {
      if (tracker.identityOnly && !row.jobId && !row.applicationUrl) {
        result.unmatched.push({ ...row, reason: "ambiguous" });
        reportUnknown(null);
        return;
      }
      const gigs = listGigs({}, { db });
      const match = appId && ateam ? matchAteamApplication(row, appId, gigs, ateam)
        : matchRow(tracker, row, gigs, listGigAliases({ db }), untitled || tracker.identityOnly);
      if (untitled && !match) {
        result.unmatched.push({ ...row, reason: "no-title" });
        recordTrackerDeadlines(undefined, row, rowEvidence, { db, now });
        reportUnknown(null);
        return;
      }
      if (match && "ambiguous" in match) {
        result.unmatched.push({ ...row, reason: "ambiguous", matchCount: match.ambiguous.length, candidateGigKeys: match.ambiguous });
        recordTrackerDeadlines(undefined, row, rowEvidence, { db, now });
        reportUnknown(null);
        return;
      }
      const evidence = rowEvidence;
      const meta = { source: "tracker" as const, evidence, at: now };

      let gigKey: string;
      let gigCreated = false;
      let outcomeReason = match?.gig.outcomeReason ?? null;
      if (match) {
        gigKey = match.gig.key;
      } else {
        // Keep the original key for the first legacy mission edit link.
        // Further roles need a separate key even on that older layout.
        const separate = fastId || (appId && gigs.some((g) => g.key === `ateam:${row.jobId}`) ? appId : undefined);
        const made = ensureGig({
          sourceId: trackerGigSourceId(tracker),
          externalId: separate ? `application-${separate}` : externalIdFor(tracker, row),
          title: fastId && row.role ? `${row.title.trim()} — ${row.role}` : row.title.trim(),
          company: row.company.trim() || undefined,
          url: fastId ? row.applicationUrl! : row.jobUrl ?? row.applicationUrl ?? tracker.listUrl,
        }, { db, now, assess: opts.assess, distinctApplication: !!appId });
        gigKey = made.key;
        gigCreated = made.inserted;
        outcomeReason = null;
      }

      ateam?.add(gigKey, row.applicationUrl);
      ateam?.applied.add(gigKey);
      const found = !hasApplication(gigKey);
      if (found || row.appliedAt !== undefined) {
        recordApplication({
          gigKey,
          channel: tracker.kind === "ats-portal" ? `ats-portal:${tracker.id}` : `tracker:${tracker.id}`,
          resumeUsed: null,
          answersUsed: null,
          confirmation: null,
          submittedAt: row.appliedAt ?? now,
          dateKnown: row.appliedAt !== undefined,
          sentFrom: opts.sentFrom,
        }, { db, allowInFlight: true, learnedFrom: "tracker", evidence, timeZone: opts.timeZone });
        // "Closed before we applied" was wrong: the board says we applied.
        if (found && outcomeReason === "expired_unapplied") {
          setStatus(gigKey, "applied", { db });
          setOutcome(gigKey, null, null, { db });
        }
      }

      // Before the labels move the stage: an assessment is judged against where the application stood.
      recordTrackerDeadlines(gigKey, row, evidence, { db, now });

      const title = match?.gig.title ?? row.title.trim();
      const company = match?.gig.company ?? (row.company.trim() || null);
      const before = (db.prepare("SELECT stage FROM applications WHERE gig_key = ?").get(gigKey) as { stage: ApplicationStage }).stage;
      let stage = before;
      let movedBy = "";

      reportUnknown(gigKey);
      for (const label of labels) {
        const means = meaning(label);
        const detail = fastId && row.statusReason && row.statusReason !== label ? ` — ${row.statusReason}` : "";
        const labelEvidence = `${label.trim()}${detail} (${evidence})`;
        if (!means) {
          // Kept verbatim on the application, and reported; never guessed at.
          recordApplicationEvent(gigKey, `label: ${label}`, meta, { db, preserveEventText: true });
        } else if ("event" in means) {
          if (recordApplicationEvent(gigKey, means.event, { ...meta, evidence: labelEvidence }, { db })) {
            result.events.push({ gigKey, event: means.event });
          }
        } else if (shouldMoveStage(stage, means.stage, match?.gig)) {
          setApplicationStage(gigKey, means.stage, { ...meta, evidence: labelEvidence }, { db });
          stage = means.stage;
          movedBy = label.trim();
        }
      }

      if (row.thread) {
        setApplicationThread(gigKey, row.thread, { db });
        if (row.thread.inboundText) {
          const receivedAt = Date.parse(row.thread.lastInboundAt);
          recordSchedulingRequest({
            channel: "board", account: tracker.id, threadId: gigKey, messageId: String(receivedAt),
            gigKey, sender: row.thread.sender ?? "", receivedAt, text: row.thread.inboundText,
          }, { db });
        }
      }

      if (found) result.found.push({ gigKey, title, company, stage, gigCreated });
      else if (stage !== before) result.moved.push({ gigKey, title, company, from: before, to: stage, label: movedBy });
      else result.current.push({ gigKey, title, stage });
    });
  }
  return result;
}

/**
 * What every way in ends with (#302): keep the rows as a dated snapshot,
 * reconcile them, log the run. `opts.now` is when the page was read; it
 * dates the snapshot and every stage change learned from it.
 */
export function applyTrackerRows(tracker: StatusTracker, rows: readonly TrackerRow[], via: TrackerSnapshotVia, opts: ReconcileOptions = {}): TrackerSyncResult {
  tracker.validateCapture?.(rows);
  const db = opts.db ?? getDb();
  const readAt = new Date(opts.now ?? Date.now()).toISOString();
  const normalized = tracker.normalizeRow ? rows.map((row) => tracker.normalizeRow!(row, { readAt })) : [...rows];
  return withTransaction(db, () => {
    // The snapshot holds what the page showed; what normalizeRow() derives is worked out again from it and `takenAt`.
    saveTrackerSnapshot({ trackerId: tracker.id, takenAt: readAt, via, rows }, { db });
    const result = reconcileTrackerRows(tracker, normalized, { db, now: readAt, sentFrom: opts.sentFrom, timeZone: opts.timeZone, assess: opts.assess });
    result.outcome = "ok";
    recordTrackerRun({ trackerId: tracker.id, outcome: "ok", summary: summarizeTrackerSync(result), ranAt: readAt }, { db });
    return result;
  });
}

/**
 * Runs one registered tracker end to end: fetch the board's rows with the
 * tracker's configured source, then `applyTrackerRows()`. `config` is the
 * resolved one (the caller's `loadConfig()`): a tracker needs its source's
 * real session settings. Nothing from it is returned or logged.
 */
export async function syncTracker(
  trackerId: string,
  config: Config,
  opts: ReconcileOptions = {},
  fetchRows?: (tracker: StatusTracker, source: Config["sources"][number]) => Promise<TrackerRow[]>,
): Promise<TrackerSyncResult> {
  const tracker = getTracker(trackerId);
  if (!tracker) throw new Error(`no status tracker registered with id "${trackerId}"`);
  if (tracker.statusSource === "mail-only") throw new Error(`status tracker "${trackerId}" uses application email for status updates`);
  if (!tracker.fetchApplications && !fetchRows) {
    throw new Error(`status tracker "${trackerId}" has no fetch of its own: read its applications page in a signed-in browser and import the rows (import_tracker_rows).`);
  }
  const sourceId = trackerSourceId(tracker);
  // An ATS portal has no configured source of its own (it is read from a
  // signed-in browser); a source with its id, if any, still lends settings.
  const source = config.sources.find((s) => s.id === sourceId)
    ?? (tracker.kind === "ats-portal" ? { id: sourceId, enabled: true } : undefined);
  if (!source) throw new Error(`status tracker "${trackerId}": no "${sourceId}" source configured`);
  let rows: TrackerRow[];
  try {
    rows = await (fetchRows ? fetchRows(tracker, source) : tracker.fetchApplications!(source));
  } catch (error) {
    if (error instanceof TrackerCountGap) return recordPartialTrackerRun(tracker.id, error, opts);
    if (error instanceof TrackerParseFailed) return recordParseFailedTrackerRun(tracker.id, error, opts);
    throw error;
  }
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  const result = applyTrackerRows(tracker, rows, "fetch", {
    ...opts, db, now, sentFrom: opts.sentFrom ?? sentFromAddress(config, sourceId), timeZone: opts.timeZone ?? (config.profile?.timezone || "UTC"),
    // A gig first found on the board is judged like a scanned one (PANT-3103).
    // A config with no groups to judge against stores it unassessed instead
    // of refusing the sync.
    assess: opts.assess ?? (Array.isArray(config.groups) ? (gig) => assessGig(gig, config) : undefined),
  });
  if (tracker.threads?.fetch) {
    try {
      const threads = await tracker.threads.fetch(source);
      if (threads.length === 0) {
        result.threadError = "No readable message threads found. The inbox may be empty or its layout may have changed.";
      } else {
        result.threadsSynced = reconcileTrackerThreads(tracker, threads, { db, now });
      }
    } catch (error) {
      if (error instanceof SessionAuthError || error instanceof VerificationChallengeError) {
        result.threadNeedsSignIn = true;
        result.threadError = "Sign in or complete verification to sync board messages.";
      } else {
        result.threadError = "Board messages could not be synced.";
      }
    }
  }
  return result;
}
