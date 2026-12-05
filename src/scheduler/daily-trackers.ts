// The scheduler's once-a-day application-status sync (#289): every status
// tracker whose source is enabled reads its board and reconciles it into
// the applications ledger, and one summary issue says what happened.
import { raiseIssue } from "../lib/notify/issues.js";
import { VerificationChallengeError } from "../lib/sources/verification-challenge.js";
import { claimTrackerSyncDay, recordTrackerRun } from "../lib/store/tracker-runs.js";
import type { DbOption } from "../lib/store/gigs.js";
import { summarizeTrackerSync, syncTracker } from "../lib/trackers/reconcile.js";
import { listTrackers, trackerSourceId } from "../lib/trackers/tracker.js";
import type { Config } from "../lib/types.js";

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
  /** Tracker ids whose saved session is signed out. */
  needsSignIn: string[];
  /** Trackers stopped by a verification challenge, with the URL a person has to clear. */
  needsHuman: { trackerId: string; url: string }[];
  failed: { trackerId: string; message: string }[];
  synced: string[];
  partial?: { trackerId: string; read: number; reported: number }[];
  ambiguous?: { trackerId: string; candidateGigKeys: string[] }[];
}

/** A signed-out or missing session, as the browser-session layer and the trackers word it. */
const SIGN_IN_ERROR = /session expired|re-authenticate|sign(?:ed)?[- ]?(?:in|out)|log(?:ged)?[- ]?in|sessionStatePath|no (?:saved|usable) session/i;

/**
 * Runs each enabled tracker once per local day; a second call the same
 * day does nothing and returns undefined, as does a config with no
 * enabled tracker. A tracker that cannot run never stops the others: it
 * is counted as needing sign-in, needing a human, or failed. The retry is
 * the next day's run (or "Sync statuses" by hand).
 */
export async function runDailyTrackerSync(options: DailyTrackerSyncOptions): Promise<DailyTrackerSummary | undefined> {
  const now = new Date(options.now ?? Date.now()).toISOString();
  const trackers = listTrackers().filter(
    (t) => t.fetchApplications !== undefined && options.config.sources.some((s) => s.id === trackerSourceId(t) && s.enabled && (t.isConfigured?.(s) ?? true)),
  );
  if (trackers.length === 0) return undefined;
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: options.timezone, dateStyle: "short" }).format(new Date(now));
  if (!claimTrackerSyncDay(day, { db: options.db })) return undefined;

  const summary: DailyTrackerSummary = { day, moved: 0, new: 0, unmatched: 0, unknownLabels: 0, needsSignIn: [], needsHuman: [], failed: [], synced: [] };
  const run = options.syncTrackerFn ?? syncTracker;
  for (const tracker of trackers) {
    try {
      const result = await run(tracker.id, options.config, { db: options.db, now });
      if (result.outcome === "partial" && result.reportedRows !== undefined) {
        (summary.partial ??= []).push({ trackerId: tracker.id, read: result.rows, reported: result.reportedRows });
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
      if (e instanceof VerificationChallengeError) {
        summary.needsHuman.push({ trackerId: tracker.id, url: e.url });
        recordTrackerRun({ trackerId: tracker.id, outcome: "needs-human", error: message, ranAt: now }, { db: options.db });
      } else if (SIGN_IN_ERROR.test(message)) {
        summary.needsSignIn.push(tracker.id);
        recordTrackerRun({ trackerId: tracker.id, outcome: "needs-sign-in", error: message, ranAt: now }, { db: options.db });
      } else {
        summary.failed.push({ trackerId: tracker.id, message });
        recordTrackerRun({ trackerId: tracker.id, outcome: "failed", error: message, ranAt: now }, { db: options.db });
      }
    }
  }

  const parts = [`Moved: ${summary.moved}.`, `New: ${summary.new}.`, `Unmatched: ${summary.unmatched}.`];
  parts.push(`Needs sign-in: ${summary.needsSignIn.join(", ") || "none"}.`);
  parts.push(`Needs human: ${summary.needsHuman.map((n) => `${n.trackerId} (${n.url})`).join(", ") || "none"}.`);
  for (const gap of summary.partial ?? []) parts.push(`Partial ${gap.trackerId}: read ${gap.read} of ${gap.reported} reported rows.`);
  for (const row of summary.ambiguous ?? []) parts.push(`Ambiguous ${row.trackerId} row fits ${row.candidateGigKeys.join(", ")}.`);
  if (summary.unknownLabels > 0) parts.push(`Labels not understood: ${summary.unknownLabels}.`);
  if (summary.failed.length > 0) parts.push(`Failed: ${summary.failed.map((f) => f.trackerId).join(", ")}.`);
  await raiseIssue({
    severity: summary.failed.length > 0 ? "error" : "warning",
    source: `tracker-sync:${day}`,
    title: "Application status sync summary",
    message: parts.join(" "),
    context: { ...summary },
  }, { db: options.db, now });
  return summary;
}
