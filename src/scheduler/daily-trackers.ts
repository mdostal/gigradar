// The scheduler's once-a-day application-status sync (#289): every status
// tracker whose source is enabled reads its board and reconciles it into
// the applications ledger, and one summary issue says what happened.
import { BrowserAttachError, SessionAuthError } from "../lib/auth/browser-session.js";
import { sessionBackendFrom } from "../lib/auth/session-backend.js";
import { cdpUrlFrom } from "../lib/trackers/extract.js";
import { raiseIssue } from "../lib/notify/issues.js";
import { recordSourceFailure, recordSourceSuccess } from "../lib/notify/outages.js";
import { VerificationChallengeError } from "../lib/sources/verification-challenge.js";
import { claimTrackerSyncDay, latestTrackerRuns, recordTrackerRun } from "../lib/store/tracker-runs.js";
import type { DbOption } from "../lib/store/gigs.js";
import { TrackerCountGap, TrackerParseFailed } from "../lib/trackers/count-gap.js";
import { summarizeTrackerSync, syncTracker } from "../lib/trackers/reconcile.js";
import { listTrackers, trackerSourceId, type StatusTracker } from "../lib/trackers/tracker.js";
import type { Config, SourceConfig } from "../lib/types.js";

export interface DailyTrackerSyncOptions extends DbOption {
  /** The resolved config (the scheduler's own `loadConfig()`): trackers need their source's session settings. */
  config: Config;
  timezone: string;
  now?: string;
  syncTrackerFn?: typeof syncTracker;
}

export interface DailyTrackerSummary {
  day: string;
  moved: number;
  /** Applications newly found on a board. */
  new: number;
  unmatched: number;
  unknownLabels: number;
  /** Tracker ids whose browser showed sign-in or verification. */
  needsSignIn: string[];
  /** Trackers that need a manually imported snapshot. */
  needsHuman: { trackerId: string; board: string; pageUrls: readonly string[]; importCommand: string; reason: string }[];
  failed: { trackerId: string; message: string }[];
  synced: string[];
  partial?: { trackerId: string; read: number; reported: number }[];
  /** The page showed job rows and none could be read: the board changed its layout. Never counted as synced. */
  parseFailed?: { trackerId: string; pageUrl: string; jobRows: number }[];
  ambiguous?: { trackerId: string; candidateGigKeys: string[] }[];
}

/**
 * No way of reading the board worked, and a person can fix it: by signing
 * in (`needsSignIn`), or by importing a snapshot. Any other error from a
 * fetch (the page changed shape, a row count did not add up) is left as it
 * was thrown and counts as failed: a snapshot would not help.
 */
class TrackerFetchUnavailable extends Error {
  constructor(message: string, readonly needsSignIn: boolean) {
    super(message);
  }
}

const isSignInWall = (error: unknown): boolean => error instanceof SessionAuthError || error instanceof VerificationChallengeError;
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function fetchScheduledRows(tracker: StatusTracker, source: SourceConfig) {
  const fetch = tracker.fetchApplications?.bind(tracker);
  if (!fetch) throw new TrackerFetchUnavailable(tracker.humanStep ? `This tracker imports snapshots only. ${tracker.humanStep}` : "This tracker imports snapshots only.", false);
  if (tracker.auth !== "browser-session") {
    try {
      return await fetch(source);
    } catch (error) {
      if (isSignInWall(error)) throw new TrackerFetchUnavailable(messageOf(error), true);
      throw error;
    }
  }

  const { cdpUrl, ...savedSettings } = source.settings ?? {};
  const savedSource = { ...source, settings: savedSettings };
  const attempts = [];
  if (cdpUrlFrom(source)) attempts.push({ name: "Attached browser", source });
  // A vault-backed session (Portunus, Pantheon) has no path of its own.
  if (sessionBackendFrom(savedSource) !== "local" || (typeof savedSettings.sessionStatePath === "string" && savedSettings.sessionStatePath.trim())) {
    attempts.push({ name: "Saved session", source: savedSource });
  }

  // Every configured way is tried before giving up. What is recorded when
  // none works: a sign-in wall anywhere wins (signing in is the fix), then
  // an unexpected error (failed), then "nothing to attach to" (snapshot).
  const reasons: string[] = [];
  let needsSignIn = false;
  let unexpected: unknown;
  let gap: TrackerCountGap | undefined;
  let unreadable: TrackerParseFailed | undefined;
  for (const attempt of attempts) {
    try {
      return await fetch(attempt.source);
    } catch (error) {
      if (error instanceof TrackerCountGap) gap ??= error;
      else if (error instanceof TrackerParseFailed) unreadable ??= error;
      else if (isSignInWall(error)) needsSignIn = true;
      else if (!(error instanceof BrowserAttachError)) unexpected ??= error;
      reasons.push(`${attempt.name}: ${messageOf(error)}`);
    }
  }
  if (gap) throw gap;
  // The page was reached and could not be read: say so with its address, not as a generic failure.
  if (unreadable) throw unreadable;
  if (!needsSignIn && unexpected !== undefined) {
    throw attempts.length === 1 ? unexpected : new Error(reasons.join(" "), { cause: unexpected });
  }
  throw new TrackerFetchUnavailable(reasons.join(" ") || "No attached browser or saved session is configured.", needsSignIn);
}

/**
 * Runs each enabled tracker once per local day; a second call the same
 * day does nothing and returns undefined, as does a config with no
 * enabled tracker. A tracker that cannot run never stops the others: it
 * is counted as needing sign-in, needing a human, or failed. The retry is
 * the next day's run (or "Sync statuses" by hand).
 */
export async function runDailyTrackerSync(options: DailyTrackerSyncOptions): Promise<DailyTrackerSummary | undefined> {
  const now = new Date(options.now ?? Date.now()).toISOString();
  // A source that works without signing in (LinkedIn search) can be enabled
  // with no thought of tracking applications there. Its tracker joins the
  // daily run once it has a way to sign in or a snapshot was ever imported.
  const imported = new Set(latestTrackerRuns({ db: options.db }).filter((r) => r.lastOk).map((r) => r.trackerId));
  // An ATS candidate portal has no source: it joins once the accounts list
  // names its platform (or links the tracker), as a human step.
  const hasPortalAccount = (t: StatusTracker) => (options.config.accounts ?? []).some(
    (a) => a.platform === (t.platform ?? t.id) || (a.trackerIds ?? []).includes(t.id),
  );
  const trackers = listTrackers().filter(
    (t) => t.statusSource !== "mail-only"
      && (t.kind === "ats-portal"
        ? hasPortalAccount(t)
        : options.config.sources.some((s) => s.id === trackerSourceId(t) && s.enabled && ((t.isConfigured?.(s) ?? true) || imported.has(t.id)))),
  );
  if (trackers.length === 0) return undefined;
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: options.timezone, dateStyle: "short" }).format(new Date(now));
  if (!claimTrackerSyncDay(day, { db: options.db })) return undefined;

  const summary: DailyTrackerSummary = { day, moved: 0, new: 0, unmatched: 0, unknownLabels: 0, needsSignIn: [], needsHuman: [], failed: [], synced: [] };
  const run = options.syncTrackerFn ?? syncTracker;
  const threadWarnings: string[] = [];
  for (const tracker of trackers) {
    try {
      const result = await run(tracker.id, options.config, { db: options.db, now }, fetchScheduledRows);
      if (result.threadError) threadWarnings.push(`${tracker.label}: ${result.threadError}`);
      if (result.threadNeedsSignIn && tracker.threads) {
        summary.needsSignIn.push(tracker.id);
        summary.needsHuman.push({
          trackerId: tracker.id,
          board: tracker.label,
          pageUrls: tracker.threads.pageUrls,
          importCommand: `npm run trackers:import -- --tracker '${tracker.id.replaceAll("'", "'\\''")}' --threads --rows rows.json`,
          reason: result.threadError ?? "Sign in to sync board messages.",
        });
      }
      if (result.outcome === "partial" && result.reportedRows !== undefined) {
        (summary.partial ??= []).push({ trackerId: tracker.id, read: result.rows, reported: result.reportedRows });
        continue;
      }
      if (result.outcome === "parse-failed") {
        (summary.parseFailed ??= []).push({ trackerId: tracker.id, pageUrl: result.pageUrl ?? tracker.listUrl, jobRows: result.jobRows ?? 0 });
        continue;
      }
      const counts = summarizeTrackerSync(result);
      for (const candidateGigKeys of counts.ambiguous ?? []) {
        (summary.ambiguous ??= []).push({ trackerId: tracker.id, candidateGigKeys });
      }
      summary.moved += counts.moved;
      summary.new += counts.found;
      summary.unmatched += counts.unmatched;
      summary.unknownLabels += counts.unknownLabels;
      summary.synced.push(tracker.id);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (e instanceof TrackerFetchUnavailable) {
        const pageUrls = tracker.pageUrls ?? [tracker.listUrl];
        const importCommand = `npm run trackers:import -- --tracker '${tracker.id.replaceAll("'", "'\\''")}' --rows rows.json`;
        summary.needsHuman.push({ trackerId: tracker.id, board: tracker.label, pageUrls, importCommand, reason: message });
        if (e.needsSignIn) summary.needsSignIn.push(tracker.id);
        recordTrackerRun({
          trackerId: tracker.id,
          outcome: e.needsSignIn ? "needs-sign-in" : "needs-human",
          error: message,
          ranAt: now,
        }, { db: options.db });
      } else {
        summary.failed.push({ trackerId: tracker.id, message });
        recordTrackerRun({ trackerId: tracker.id, outcome: "failed", error: message, ranAt: now }, { db: options.db });
      }
    }
  }

  const parts = [`Moved: ${summary.moved}.`, `New: ${summary.new}.`, `Unmatched: ${summary.unmatched}.`];
  parts.push(`Needs sign-in: ${summary.needsSignIn.join(", ") || "none"}.`);
  parts.push(`Needs human: ${summary.needsHuman.map((n) => `${n.board} (${n.pageUrls.join(", ")}). ${n.reason} Import rows with ${n.importCommand}`).join(", ") || "none"}.`);
  for (const gap of summary.partial ?? []) parts.push(`Partial ${gap.trackerId}: read ${gap.read} of ${gap.reported} reported rows.`);
  for (const failure of summary.parseFailed ?? []) parts.push(`Parse failed ${failure.trackerId}: ${failure.pageUrl} shows ${failure.jobRows} job rows and none could be read.`);
  for (const row of summary.ambiguous ?? []) parts.push(`Ambiguous ${row.trackerId} row fits ${row.candidateGigKeys.join(", ")}.`);
  if (summary.unknownLabels > 0) parts.push(`Labels not understood: ${summary.unknownLabels}.`);
  if (summary.failed.length > 0) parts.push(`Failed: ${summary.failed.map((f) => f.trackerId).join(", ")}.`);
  parts.push(...threadWarnings);
  const broken = new Set([...summary.failed, ...(summary.parseFailed ?? []), ...summary.needsHuman].map((t) => t.trackerId));
  for (const tracker of trackers) {
    // One that only imports snapshots has nothing that could fail by itself.
    if (!tracker.fetchApplications) continue;
    if (broken.has(tracker.id)) recordSourceFailure({ sourceId: tracker.id, channel: "tracker", needsSignIn: summary.needsSignIn.includes(tracker.id) }, { db: options.db, now });
    else recordSourceSuccess(tracker.id, "tracker", { db: options.db, now });
  }
  const changed = summary.moved + summary.new > 0;
  // Rows that can't be matched come back in every sync: the same ones are told once.
  const toMatch = `${summary.unmatched}:${(summary.ambiguous ?? []).map((row) => `${row.trackerId}=${row.candidateGigKeys.join(",")}`).sort().join("|")}`;
  await raiseIssue({
    // A log of the run. A tracker that keeps failing raises its own error through its outage (PANT-4782).
    severity: "warning",
    source: `tracker-sync:${day}`,
    title: "Application status sync summary",
    message: parts.join(" "),
    context: { ...summary },
    notify: (changed || summary.unmatched > 0) && {
      kind: "activity", key: changed ? `tracker-sync:${day}` : `tracker-unmatched:${toMatch}`, page: "/pipeline", action: "Open applications", body: "",
      title: `Application statuses: ${[summary.moved && `${summary.moved} moved`, summary.new && `${summary.new} new`, summary.unmatched && `${summary.unmatched} to match`].filter(Boolean).join(", ")}`,
    },
  }, { db: options.db, now });
  return summary;
}
