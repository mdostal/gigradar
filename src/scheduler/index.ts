import { runDueTwoToday } from "../lib/two-today/collect.js";
import { signalProviders, twoTodayContext } from "../lib/two-today/context.js";
import { refreshContentSources } from "../lib/content/ingest.js";
// gigradar's scheduler (scan-scheduler epic, scan-scheduler story): a
// standalone, long-running `npm run scheduler` process that fires runRadar()
// on the user's own `Config.schedule` cron cadence, in their own local
// `Profile.timezone`, with per-source exponential backoff (src/scheduler/backoff.ts)
// so a source that starts failing repeatedly backs off instead of getting
// hammered every single cycle. Mirrors src/mcp/server.ts's established
// "standalone long-running process, own npm script" convention — see that
// file's own header comment for the shape this one follows.
//
// croner (new dependency this story) was installed and its shipped
// `dist/croner.d.ts` + README read live before anything below was written
// against it — confirmed API: `new Cron(pattern, { timezone, catch }, fn)`,
// `job.nextRun()`/`job.nextRuns(n)`, `job.trigger()` (force an immediate run,
// used by this story's own tests to avoid real scheduling delays — see
// src/scheduler/__tests__/index.test.ts), `job.stop()`. `catch` accepts a
// callback `(err, job) => void`, invoked when the scheduled function throws —
// used below as a second, defense-in-depth layer under this file's own
// try/catch (see runCycle()).
//
// NEVER calls saveConfig() or writes to config.json under any circumstance —
// loadConfig() (src/lib/config/load.ts) is the ONLY config-reading function
// this module ever calls, and the per-cycle backoff-filtered Config
// (buildCycleConfig() below) is an in-memory-only variant, never written
// back anywhere. This is stated explicitly, and defended by a grep-verifiable
// regression test (src/scheduler/__tests__/no-save-config.test.ts), because
// this project has held a strict, repeatedly-enforced discipline against
// silently mutating the user's real config — see
// .pHive/epics/scan-scheduler/docs/design-discussion.md §3 step 2.
//
// Idles rather than exits when Config.schedule is unset (rechecking on
// `idleRecheckMs`, 1 hour by default) — an immediate clean exit risks being
// misread as a crash by an always-restart process supervisor (systemd,
// launchd's KeepAlive), producing restart-loop noise. See
// docs/ARCHITECTURE.md's "Scheduler" section and
// docs/scheduler-launchd-template.plist for a real, copy-pasteable macOS
// launchd starting point for keeping this process alive across a restart —
// that supervision choice itself is the user's own OS-level setup, not built
// here (matches electron-wrapper's own "terminal-launched, not a packaged
// installer/service" scope discipline).
import { runDueWeeklyReview } from "./weekly-review.js";
import { sweepStuck } from "../lib/apply/stuck.js";
import { Cron } from "croner";
import { closePreviousDay } from "../lib/status/daily-report.js";
import { runDailyApplicationDue } from "./application-due.js";
import { refreshDueDailyBriefs } from "../lib/daily/index.js";
import { refreshBoardCareRota } from "../lib/accounts/board-care/index.js";
import { readDailyConfig } from "../lib/daily/settings.js";
import { runDailyApply } from "./daily-apply.js";
import { runSchedulingReview } from "../lib/scheduling/send.js";
import { runAssessmentReplies } from "../lib/assessments/replies.js";
import { runDailyInboxes, type runDailyMailSweep } from "./daily-mail.js";
import { runDailyEpisodeIntake } from "./episodes.js";
import { runDailyTrackerSync } from "./daily-trackers.js";
import { startSidecarHealthCheck } from "./sidecar-health.js";
import { startUrgentAlertDelivery } from "../lib/urgent/run.js";
import { evaluateAutoFire } from "../lib/apply/autofire.js";
import { checkCompanySlot, rebalanceAllCompanySlots, type CompanySlotPlan } from "../lib/apply/company-slots.js";
import { resolveApplyPacing } from "../lib/apply/pacing.js";
import { attemptSubmit } from "../lib/apply/submit-runner.js";
import { runRadar, stageApplication } from "../lib/apply/runner.js";
import { annualPostedPay } from "../lib/daily/brief.js";
import { loadConfig } from "../lib/config/load.js";
import { resolveLlmCredential } from "../lib/config/env-store.js";
import { applicationName } from "../lib/notify/application.js";
import { tickNotifications } from "../lib/notify/tick.js";
import { sendDesktopNotification } from "../lib/notify/desktop.js";
import { recordNotificationEvent } from "../lib/notify/events.js";
import { recordSessionWorking, recordSourceFailure, recordSourceSuccess } from "../lib/notify/outages.js";
import { notificationSettings } from "../lib/notify/policy.js";
import { raiseIssue, resolveIssuesForSource } from "../lib/notify/issues.js";
import { registerAllSources } from "../lib/sources/register-all.js";
import { registerAllTrackers } from "../lib/trackers/register-all.js";
import { ensureMatchingRules } from "../lib/store/matching-rules.js";
import type { DbOption } from "../lib/store/gigs.js";
import { getDraft, gigKey, linkSourceRunsToCycle, recordScanCycle, runStaleGigMaintenance } from "../lib/store/index.js";
import { keepaliveTargets, keepAliveSession, storedSource, probeSession } from "../lib/auth/session-keepalive.js";
import { getSubmitAdapter } from "../lib/submit/adapter.js";
import { formatStaleSourceIssueNote, startProcessHeartbeat, type StaleSourceIssueNote } from "../lib/status/code-freshness.js";
import type { ApplyProfileConfig, Config, Gig, MatchResult, SourceConfig } from "../lib/types.js";
import { BackoffTracker, DEFAULT_MAX_BACKOFF_MS } from "./backoff.js";

/**
 * Fixed, non-configurable per-cycle cap on how many gigs `runAutoDraft()`
 * will stage a draft for in one cycle — bounds LLM cost on a large first
 * scan without adding a new config field speculatively (see this story's
 * design_decisions in .pHive/epics/auto-draft-on-scan/stories/auto-draft-on-scan.yaml).
 */
export const AUTO_DRAFT_CAP = 5;

/** Default recheck cadence while idling with `Config.schedule` unset. Exported so tests assert the real production default without needing to wait on it (they override it via `SchedulerOptions.idleRecheckMs`). */
export const DEFAULT_IDLE_RECHECK_MS = 60 * 60 * 1000; // 1 hour

// session-keepalive-refresh story (real-app-diagnosability epic
// follow-up). A fixed, internal cadence -- NOT owner-configurable like
// Config.schedule, since this is an implementation detail of keeping an
// already-captured session alive, not a scan the owner tunes. Every 10
// minutes gives keepaliveTargets' own real dwell time (session-keepalive.
// ts's DEFAULT_KEEPALIVE_DWELL_MS) many more chances per hour to catch
// whatever background refresh window a site's own client-side JS may use
// than the 30-min main scan cycle alone ever did (that cycle's own
// auth-check-then-scrape is fast, by design -- it was never dwelling long
// enough to exercise a refresh timer even once).
export const DEFAULT_KEEPALIVE_INTERVAL_CRON = "*/10 * * * *";

export type TimeoutHandle = ReturnType<typeof setTimeout>;

export interface SchedulerOptions {
  /** Defaults to the real loadConfig(). Overridable so tests never touch a real config.json. */
  loadConfigFn?: () => Config;
  /** Defaults to the real runRadar(). Overridable so tests use fixture sources with no network/DB. */
  runRadarFn?: typeof runRadar;
  /** Defaults to the real stageApplication(). Overridable so tests observe/simulate auto-draft calls (success, failure, count) without a real Anthropic client or a live DB — mirrors runRadarFn's own injectable-options pattern. */
  stageApplicationFn?: typeof stageApplication;
  /** Defaults to the real getDraft(). Overridable so tests simulate an already-drafted gig without a live DB — mirrors runRadarFn's own injectable-options pattern. */
  getDraftFn?: typeof getDraft;
  /** Defaults to the real sendDesktopNotification(). Overridable so tests observe the popups the notification job sends without firing a real OS notification — mirrors runRadarFn's own injectable-options pattern. */
  notifyFn?: typeof sendDesktopNotification;
  /** ms between idle rechecks when Config.schedule is unset. Defaults to DEFAULT_IDLE_RECHECK_MS (1 hour); tests override with a tiny value or a synchronous-firing setTimeoutFn to avoid real waiting. */
  idleRecheckMs?: number;
  /** Ceiling forwarded to each schedule-activation's BackoffTracker. Defaults to backoff.ts's own 24h default. */
  maxBackoffMs?: number;
  /** Injectable clock, forwarded to the BackoffTracker (see backoff.ts). Defaults to Date.now. */
  now?: () => number;
  /** Injectable timer used only for the idle-recheck loop. Defaults to the real global setTimeout. */
  setTimeoutFn?: (fn: () => void, ms: number) => TimeoutHandle;
  /** Injectable timer-cancel, paired with setTimeoutFn above. Defaults to the real global clearTimeout. */
  clearTimeoutFn?: (handle: TimeoutHandle) => void;
  /** Called once the fatal error boundary fires, in place of process.exit — defaults to process.exit itself. Overridable so tests observe a fatal exit without actually terminating the test process. */
  exitFn?: (code: number) => void;
  /** Test hook: called once per idle recheck (Config.schedule still unset), after the idle log line. No-op by default. */
  onIdleTick?: () => void;
  /** Test hook: called once a Cron job has been created for a now-set Config.schedule, before this function returns. No-op by default — lets a test .trigger() the job immediately instead of waiting for its real schedule. */
  onScheduled?: (job: Cron) => void;
  /** Defaults to the real keepAliveSession(). Overridable so tests observe/simulate keepalive calls without a real browser session. */
  keepAliveSessionFn?: typeof keepAliveSession;
  /** Cron pattern for the keepalive job. Defaults to DEFAULT_KEEPALIVE_INTERVAL_CRON; tests override with a fast-firing pattern or use onKeepaliveScheduled to .trigger() immediately. */
  keepaliveIntervalCron?: string;
  /** Test hook: called once the keepalive Cron job has been created, mirroring onScheduled above. No-op by default. */
  onStuckScheduled?: (job: Cron) => void;
  onKeepaliveScheduled?: (job: Cron) => void;
  runDailyApplyFn?: typeof runDailyApply;
  /** Test seam for the once-a-day application-status sync (#289). */
  runDailyTrackerSyncFn?: typeof runDailyTrackerSync;
  /** PANT-1946: test seam for the weekly account review (day and time from config.weeklyReview). */
  runDueWeeklyReviewFn?: typeof runDueWeeklyReview;
  /** Test seam for the once-a-day read of every connected mailbox (#294). */
  runDailyMailSweepFn?: typeof runDailyMailSweep;
  runDailyEpisodeIntakeFn?: typeof runDailyEpisodeIntake;
  /** PANT-1910: rebuilds the daily brief of each line that is due; returns the rebuilt group ids. Injectable for tests. */
  refreshDailyBriefsFn?: typeof refreshDueDailyBriefs;
  /** #661: stores the board care day of each new account. Injectable for tests. */
  refreshBoardCareFn?: typeof refreshBoardCareRota;
  /** PANT-4817: welcome drafts that are due, and the day's two once on a working morning. Injectable for tests. */
  runTwoTodayFn?: (now: string) => ReturnType<typeof runDueTwoToday>;
  /** PANT-2530: injectable stale-code check for source-failure issues. Defaults to formatStaleSourceIssueNote("scheduler"). */
  staleIssueNoteFn?: () => StaleSourceIssueNote | null;
}

function runTwoToday(now: string): ReturnType<typeof runDueTwoToday> {
  const context = twoTodayContext(now);
  return runDueTwoToday(context, signalProviders(context));
}

export interface SchedulerHandle {
  /** Stops the scheduler: clears the idle-recheck timer (if idling) and stops the Cron job (if scheduled). Idempotent. */
  stop: () => void;
  /** The active Cron job, once Config.schedule has been set and activate() has run — undefined while idling. */
  getJob: () => Cron | undefined;
  getDailyApplyJob: () => Cron | undefined;
  getDailyTrackerJob: () => Cron | undefined;
  getWeeklyReviewJob: () => Cron | undefined;
  getDailyMailJob: () => Cron | undefined;
  getEpisodeIntakeJob: () => Cron | undefined;
  /** The every-minute notification tick. It runs whether or not a scan is scheduled. */
  getNotifyJob: () => Cron | undefined;
  getDailyBriefJob: () => Cron | undefined;
  getTwoTodayJob: () => Cron | undefined;
  /** The active BackoffTracker, once activate() has run — undefined while idling. */
  getTracker: () => BackoffTracker | undefined;
  /** The active keepalive Cron job, once the scheduler has loaded a config. */
  getKeepaliveJob: () => Cron | undefined;
  /** The active keepalive BackoffTracker, once the scheduler has loaded a config. */
  getKeepaliveTracker: () => BackoffTracker | undefined;
}

/**
 * Derives the schedule's own "base interval" (the cadence BackoffTracker
 * backs a source off to on its first failure, and resets to on recovery) by
 * asking croner for the gap between the pattern's next two real run times —
 * rather than trying to hand-parse an arbitrary cron expression into a fixed
 * interval ourselves. Works for both a real cadence (e.g. daily 9am -> 24h)
 * and a short test pattern (e.g. every second -> 1000ms), so
 * src/scheduler/__tests__/index.test.ts never has to wait on a real schedule
 * to prove the backoff wiring. A pattern with fewer than two future runs
 * (e.g. a one-off year-bound expression) falls back to the 24h cap itself as
 * a sane base.
 */
export function deriveBaseIntervalMs(pattern: string, timezone: string): number {
  const probe = new Cron(pattern, { timezone });
  const [first, second] = probe.nextRuns(2);
  if (!first || !second) return DEFAULT_MAX_BACKOFF_MS;
  return second.getTime() - first.getTime();
}

/**
 * Builds the in-memory-only, backoff-filtered `Config` variant for one
 * cycle: `sources` is REPLACED with a filtered array (any source currently
 * in an active backoff window excluded, per `tracker.filterSources()`) —
 * every other field is passed through unchanged. Never written to disk,
 * never mutates `config` itself (`{ ...config, sources }` — a shallow copy).
 */
export function buildCycleConfig(config: Config, tracker: BackoffTracker): Config {
  return { ...config, sources: tracker.filterSources(config.sources) };
}

/** Prints the required per-cycle summary: gigs found/passed, per-source errors, sources skipped for backoff, and every tracked source's current backoff state. */
function logCycleSummary(
  result: { results: unknown[]; passed: unknown[]; errors: { sourceId: string; message: string }[] },
  tracker: BackoffTracker,
  skippedSourceIds: string[],
): void {
  console.log(
    `gigradar scheduler: cycle complete — ${result.results.length} gig(s) found, ${result.passed.length} passed the gate.`,
  );
  if (result.errors.length > 0) {
    console.error(`gigradar scheduler: ${result.errors.length} source(s) errored this cycle:`);
    for (const e of result.errors) console.error(`  - ${e.sourceId}: ${e.message}`);
  }
  if (skippedSourceIds.length > 0) {
    console.log(`gigradar scheduler: ${skippedSourceIds.length} source(s) skipped this cycle (in backoff): ${skippedSourceIds.join(", ")}.`);
  }
  const states = tracker.getAllStates();
  if (states.size > 0) {
    console.log("gigradar scheduler: current backoff states:");
    for (const [sourceId, state] of states) {
      const inBackoff = tracker.isInBackoff(sourceId);
      console.log(
        `  - ${sourceId}: consecutiveFailures=${state.consecutiveFailures} intervalMs=${state.intervalMs} inBackoff=${inBackoff}`,
      );
    }
  }
}

/**
 * `auto-draft-on-scan` epic/story: after a cycle's `runRadarFn()` returns its
 * `passed` matches, auto-generates a real draft (`stageApplicationFn`,
 * `stageApplication()` unmodified) for new green-tier matches — opt-in via
 * `config.autoDraftOnScan`, capped at `AUTO_DRAFT_CAP` (5) per cycle. Never
 * throws: a missing prerequisite or a per-gig failure is logged and this
 * function returns normally either way, so it can never fail the cycle
 * itself (matches this file's own per-source error-isolation discipline).
 *
 * Two prerequisites are checked ONCE per cycle, not discovered per-gig via
 * `stageApplication()`'s own errors (a realistic misconfiguration — no LLM
 * credential set, apply profile never filled in — would otherwise repeat
 * the same error once per eligible gig, every cycle, forever): an LLM
 * credential resolves via `resolveLlmCredential()` (llm-credential-modes
 * epic — a fresh disk read, works identically whether called from this
 * cron path or a Server Action — the SAME call `runCycle()` below now
 * makes for the `runOpts.credential`/`Source.fetch()` path, since
 * llm-provider-harness's custom-llm-source-credential-migration story)
 * AND `config.applyProfile` set. Either missing logs exactly ONE clear
 * line naming which, and skips auto-drafting entirely for the cycle.
 *
 * Eligibility: green tier AND in-band rate for at least one in-scope group
 * (group-aware-auto-draft-and-notify story — see `isGreenInBandForAnyGroup()`
 * below; NOT limited to the primary group) AND
 * `getDraftFn(gigKey(...)) === undefined` — ANY existing draft, regardless
 * of its status (`draft`/`approved`/`rejected`/`submitted`), excludes a gig
 * from future auto-drafting. Never silently overwrites a decision the user
 * already made about a gig; the user can still manually re-request a draft
 * via the existing dashboard button. A draft stays ONE artifact per gig even
 * when multiple groups match it — only the eligibility check is group-aware,
 * not the drafting mechanism itself.
 *
 * Each eligible gig's `stageApplicationFn()` call is individually
 * try/caught — one gig's failure is logged and does NOT stop the rest of
 * that cycle's auto-drafting (`stageApplication()`'s own red-tier/missing-
 * applyProfile guardrails are structurally unreachable here, since the two
 * cycle-level checks above already excluded both cases before any gig is
 * attempted — this per-gig catch is defense-in-depth, not the primary
 * mechanism). Always ends with a one-line summary of how many gigs were
 * auto-drafted.
 */
/**
 * The auto-fire attempt for one just-staged gig (graduated-auto-fire-trust
 * epic) — called right after `stageApplicationFn()` succeeds inside
 * `runAutoDraft()`'s own per-gig loop below. Has its OWN internal
 * try/catch, entirely separate from that loop's drafting-failure catch: the
 * draft itself already succeeded by the time this runs, so a submit
 * failure here is a DIFFERENT kind of failure and must never be logged or
 * counted as an "auto-draft failed" line. Every outcome (evaluated, fired
 * or not, or a submit failure) is already durably logged elsewhere
 * (`evaluateAutoFireFn()`'s own `autofire_decisions` row, or
 * `markDraftFailed()`'s own console.error) — this function adds one
 * success line on a real fire and nothing else on every other path,
 * matching `runAutoDraft()`'s own "one line, never a crash" discipline.
 */
async function attemptAutoFire(
  key: string,
  config: Config,
  applyProfile: ApplyProfileConfig,
  evaluateAutoFireFn: typeof evaluateAutoFire,
  getSubmitAdapterFn: typeof getSubmitAdapter,
): Promise<"submitted" | "held" | "failed"> {
  // The shared implementation lives in src/lib/apply/submit-runner.ts so
  // every trigger (this one, approving under "on-approval", an explicit
  // submit) decides and submits the same way. "held" is any decision not
  // to send (policy, cap, dry run), which the sweep summary counts apart
  // from a failed attempt.
  const outcome = await attemptSubmit(key, config, applyProfile, { evaluateAutoFireFn, getSubmitAdapterFn, logPrefix: "gigradar scheduler" });
  return outcome.status === "not-submitted" ? "held" : outcome.status;
}

/**
 * group-aware-auto-draft-and-notify story: true when at least one of the
 * owner's groups is GREEN tier AND in-band rate for this gig -- the SAME
 * group must satisfy BOTH checks (a gig green for group A but only in-band
 * for group B does not count). Mirrors runRadar()'s own already-fixed
 * precedent for `MatchResult.pass` (see runner.ts's own comment: "'pass'
 * reflects whether this gig cleared ANY in-scope group, not just the
 * primary one") -- runAutoDraft()'s eligibility gate below applies that
 * SAME principle instead of reading the flat, primary-group-only
 * `gig.tier`/`gig.matchBand`.
 *
 * `matchedGroupTiers`/`matchedGroupBands` are unconditionally stamped onto
 * every gig by a real runRadar() scan (see runner.ts) -- a gig with neither
 * (only possible for hand-constructed data predating the
 * multi-group-architecture epic) fails closed here, the same "automation
 * firing on stale/unclassified data is the worse outcome" discipline
 * runAutoDraft() already applies to a missing flat `matchBand` below.
 *
 * For a single-group install this is byte-identical to the old primary-
 * group-only check: there is only one group to find, and it IS the
 * primary group.
 */
function isGreenInBandForAnyGroup(gig: Gig): boolean {
  const tiers = gig.matchedGroupTiers;
  const bands = gig.matchedGroupBands;
  if (!tiers) return false;
  return Object.keys(tiers).some((groupId) => tiers[groupId] === "green" && bands?.[groupId] === "in-band");
}

/**
 * group-aware-auto-draft-and-notify story: true when at least one of the
 * owner's groups is GREEN tier for this gig -- band is deliberately NOT
 * part of this check, matching runNotifyOnGreenMatch()'s own pre-existing
 * "tier only" scope (see that function's doc comment; this story doesn't
 * add a check the original notify-on-green-match story never had). Same
 * "any in-scope group, not just primary" principle as
 * isGreenInBandForAnyGroup() above -- see that function's doc comment for
 * the fail-closed/single-group-byte-identical reasoning, which applies
 * here identically.
 */
function isGreenForAnyGroup(gig: Gig): boolean {
  const tiers = gig.matchedGroupTiers;
  if (!tiers) return false;
  return Object.values(tiers).some((t) => t === "green");
}

export async function runAutoDraft(
  config: Config,
  passed: MatchResult[],
  stageApplicationFn: typeof stageApplication,
  getDraftFn: typeof getDraft,
  evaluateAutoFireFn: typeof evaluateAutoFire = evaluateAutoFire,
  getSubmitAdapterFn: typeof getSubmitAdapter = getSubmitAdapter,
) {
  const counts = { drafted: 0, draftFailures: 0, submitted: 0, held: 0, failed: 0 };
  if (!config.autoDraftOnScan) return { ...counts, state: "disabled" as const };

  const credential = resolveLlmCredential();
  if (!credential) {
    console.log(
      "gigradar scheduler: autoDraftOnScan is enabled but ANTHROPIC_API_KEY is not set — skipping auto-draft this cycle.",
    );
    return { ...counts, state: "missing-credential" as const };
  }
  if (!config.applyProfile) {
    console.log(
      "gigradar scheduler: autoDraftOnScan is enabled but no apply profile is configured (set one up in /config) — skipping auto-draft this cycle.",
    );
    return { ...counts, state: "missing-profile" as const };
  }
  const applyProfile = config.applyProfile;

  // rate-band-match-quality epic: additive match-band check alongside
  // tier -- tier is a keyword-only, rate-blind signal (matching/tiering.ts);
  // an unset matchBand (a gig scanned before this epic shipped) fails
  // closed here, the deliberate opposite of dashboard-filter.ts's own
  // resolveDisplayBand() fallback (see that file's header comment) --
  // automation firing on stale/unclassified rate data is the worse
  // outcome, display hiding a legitimate historical gig is not.
  //
  // group-aware-auto-draft-and-notify story: this used to read the flat
  // r.tier/r.gig.matchBand (the PRIMARY group's own result only) -- widened
  // to isGreenInBandForAnyGroup() so a gig that's a real green+in-band
  // match for a non-primary group is no longer silently skipped. See that
  // function's own doc comment above.
  //
  // company-slot budgeting (#434): at an employer with few slots left, only
  // the best-fit sibling roles (locked, holdback or not: drafting spends
  // nothing) get an LLM draft; the rest wait on the waitlist. Within the
  // cap, the best fit drafts first, then the highest posted pay.
  const plans = new Map<string, CompanySlotPlan>(rebalanceAllCompanySlots(config).map((p) => [p.companyKey, p]));
  const bestFit = (gig: Gig): number => {
    const scores = gig.matchedGroupScores ? Object.values(gig.matchedGroupScores).filter((n) => Number.isFinite(n)) : [];
    if (scores.length > 0) return Math.max(...scores);
    return typeof gig.matchScore === "number" && Number.isFinite(gig.matchScore) ? gig.matchScore : 0;
  };
  const eligible = passed
    .filter((r) => isGreenInBandForAnyGroup(r.gig) && getDraftFn(gigKey(r.gig.sourceId, r.gig.externalId)) === undefined)
    .filter((r) => checkCompanySlot(gigKey(r.gig.sourceId, r.gig.externalId), r.gig.company, config, { plans, allowHoldback: true }).allowed)
    .sort((a, b) => {
      const fitDiff = bestFit(b.gig) - bestFit(a.gig);
      if (fitDiff !== 0) return fitDiff;
      const payA = a.gig.rate ? annualPostedPay(a.gig.rate) ?? 0 : 0;
      const payB = b.gig.rate ? annualPostedPay(b.gig.rate) ?? 0 : 0;
      return payB - payA;
    })
    .slice(0, AUTO_DRAFT_CAP);

  for (const r of eligible) {
    const key = gigKey(r.gig.sourceId, r.gig.externalId);
    try {
      await stageApplicationFn(r, config, credential);
      counts.drafted += 1;
    } catch (e) {
      counts.draftFailures += 1;
      const message = e instanceof Error ? e.message : String(e);
      // Below the applicant's pay floor: the filter working, not a failure.
      if (e instanceof Error && e.name === "BelowPayFloorError") {
        console.log(`gigradar scheduler: not drafting "${r.gig.title}" (${key}): ${message}`);
        continue;
      }
      console.error(`gigradar scheduler: auto-draft failed for "${r.gig.title}" (${key}) — ${message}`);
      await raiseIssue({
        severity: "warning",
        source: `autoDraft:${key}`,
        title: "Auto-draft failed",
        message,
        context: { gigKey: key },
      });
      continue;
    }

    // graduated-auto-fire-trust epic: evaluated right after a successful
    // draft, using the SAME per-gig isolation as the draft attempt above --
    // its own try/catch (attemptAutoFire) so one gig's auto-fire outcome
    // never affects another's, and never retroactively "fails" the
    // drafting step that already succeeded.
    const outcome = await attemptAutoFire(key, config, applyProfile, evaluateAutoFireFn, getSubmitAdapterFn);
    counts[outcome] += 1;
  }

  console.log(`gigradar scheduler: ${counts.drafted} gig(s) auto-drafted this cycle.`);
  return { ...counts, state: "completed" as const };
}

/**
 * `notify-on-green-match` story: after a cycle's `runRadarFn()` returns its
 * `passed` matches and `newlyInsertedKeys`, records ONE `new-match` event
 * when the cycle found one or more BRAND-NEW green-tier matches, unless that
 * kind is off (it is on with `config.notifyOnGreenMatch`). Whether it becomes
 * a popup is decided in src/lib/notify/deliver.ts. "Green-tier match" means
 * green for at least one in-scope group (group-aware-auto-draft-and-notify
 * story, see `isGreenForAnyGroup()` above; NOT limited to the primary
 * group). Never throws: a notification can never fail the cycle.
 *
 * "New" is `newlyInsertedKeys` (from `runRadar()`'s own `recordScan()`
 * insertion signal) — a gig re-seen on a later scan is never re-notified,
 * even if it's still green-tier. Deliberately a single summarizing
 * notification per cycle, never one per gig — same "no per-item spam"
 * discipline `runAutoDraft()`'s own log line follows.
 */
export function runNotifyOnGreenMatch(
  config: Pick<Config, "notify" | "notifyOnGreenMatch">,
  passed: MatchResult[],
  newlyInsertedKeys: string[],
  opts: DbOption & { now?: string } = {},
): void {
  if (notificationSettings(config).kinds["new-match"] === "off") return;

  const newKeys = new Set(newlyInsertedKeys);
  // group-aware-auto-draft-and-notify story: this used to read the flat
  // r.tier (the PRIMARY group's own result only) -- widened to
  // isGreenForAnyGroup() so a brand-new gig that's a real green match for a
  // non-primary group still triggers a notification. Band is deliberately
  // NOT part of this check, same as before this story -- see that
  // function's own doc comment above.
  const newGreenMatches = passed.filter(
    (r) => isGreenForAnyGroup(r.gig) && newKeys.has(gigKey(r.gig.sourceId, r.gig.externalId)),
  );

  if (newGreenMatches.length === 0) return;

  const [first] = newGreenMatches;
  const name = applicationName({ role: first?.gig.title, company: first?.gig.company });
  try {
    recordNotificationEvent({
      key: `new-match:${newGreenMatches.map((r) => gigKey(r.gig.sourceId, r.gig.externalId)).sort().join("|")}`,
      kind: "new-match", subject: name,
      title: newGreenMatches.length === 1 ? `New top match: ${name}` : `${newGreenMatches.length} new top matches`,
      body: newGreenMatches.length === 1 ? "It fits all your criteria. Early applications are read first." : `One is ${name}. Early applications are read first.`,
    }, opts);
  } catch (e) {
    console.warn(`gigradar scheduler: notify-on-green-match failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  console.log(`gigradar scheduler: ${newGreenMatches.length} new green-tier match(es) this cycle.`);
}

/**
 * Starts the scheduler: loads Config via `loadConfigFn` (real `loadConfig()`
 * by default). If `Config.schedule` is unset, logs clearly and idles,
 * rechecking every `idleRecheckMs` — never exits (see this file's header
 * comment for why). Once `Config.schedule` IS set, schedules `runRadarFn`
 * via croner using `Profile.timezone`, with per-source exponential backoff.
 *
 * Any error outside a scan cycle's own per-source handling (a malformed
 * cron expression, loadConfigFn() throwing, a bug in this orchestration
 * code, or runRadarFn itself throwing rather than returning its own
 * `errors[]`) hits the fatal error boundary: logs fatally and calls
 * `exitFn(1)` (real `process.exit(1)` by default) — never hangs silently.
 *
 * Returns a `SchedulerHandle` immediately (idling or scheduled) rather than
 * blocking forever — the process itself stays alive because croner's and
 * Node's own timers hold the event loop open, exactly like
 * src/mcp/server.ts's stdio transport keeps that process alive.
 */
export function startScheduler(options: SchedulerOptions = {}): SchedulerHandle {
  const loadConfigFn = options.loadConfigFn ?? loadConfig;
  const runRadarFn = options.runRadarFn ?? runRadar;
  const stageApplicationFn = options.stageApplicationFn ?? stageApplication;
  const getDraftFn = options.getDraftFn ?? getDraft;
  const notifyFn = options.notifyFn ?? sendDesktopNotification;
  const idleRecheckMs = options.idleRecheckMs ?? DEFAULT_IDLE_RECHECK_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const nowFn = options.now ?? Date.now;
  const setTimeoutFn = options.setTimeoutFn ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimeoutFn = options.clearTimeoutFn ?? ((handle: TimeoutHandle) => clearTimeout(handle));
  const exitFn = options.exitFn ?? ((code: number) => process.exit(code));
  const keepAliveSessionFn = options.keepAliveSessionFn ?? probeSession;
  const keepaliveIntervalCron = options.keepaliveIntervalCron ?? DEFAULT_KEEPALIVE_INTERVAL_CRON;
  const staleIssueNoteFn = options.staleIssueNoteFn ?? (() => formatStaleSourceIssueNote("scheduler", { now: nowFn }));

  let stopped = false;
  let idleTimer: TimeoutHandle | undefined;
  let job: Cron | undefined;
  let stuckJob: Cron | undefined;
  let keepaliveJob: Cron | undefined;
  let dailyApplyJob: Cron | undefined;
  let dailyTrackerJob: Cron | undefined;
  let weeklyReviewJob: Cron | undefined;
  let dailyMailJob: Cron | undefined;
  let episodeIntakeJob: Cron | undefined;
  let applicationDueJob: Cron | undefined;
  // PANT-1910: rebuilds each line's daily top list when a new part of the
  // owner's day starts (Config.dailyBrief.refreshesPerDay, four at most).
  let schedulingJob: Cron | undefined;
  let dailyBriefJob: Cron | undefined;
  let notifyJob: Cron | undefined;
  let twoTodayJob: Cron | undefined;
  let reportJob: Cron | undefined;
  let tracker: BackoffTracker | undefined;
  // real-chrome-leak-proof-cleanup story (2026-09-15, owner's own real,
  // live-reproduced incident). REAL ROOT CAUSE, half of it: GoFractional's
  // session has been Cloudflare-blocked for over a week straight, meaning
  // EVERY keepalive attempt for it -- every 10 minutes, unconditionally,
  // for days -- fell through to real-chrome.ts's tier-3 self-heal and
  // failed there too, hammering the one code path most exposed to the
  // documented-but-rare Chrome-cleanup race this same incident exposed.
  // Reuses the EXACT SAME BackoffTracker class the main scan cycle already
  // uses for the identical reason (a source failing repeatedly backs off
  // instead of getting hammered every cycle) -- a second, independent
  // instance, since keepalive has its own cadence. This is real load
  // reduction on top of (not instead of) real-chrome.ts's own now-
  // verified-and-escalated cleanup — the owner's own explicit direction
  // ("i need this to work as a long lived app") is served by BOTH: don't
  // leak when you DO run, and don't keep running against something that's
  // been dead for days.
  let keepaliveTracker: BackoffTracker | undefined;

  function stop(): void {
    stopped = true;
    if (idleTimer !== undefined) clearTimeoutFn(idleTimer);
    job?.stop();
    stuckJob?.stop();
    keepaliveJob?.stop();
    dailyApplyJob?.stop();
    dailyTrackerJob?.stop();
    weeklyReviewJob?.stop();
    dailyMailJob?.stop();
    episodeIntakeJob?.stop();
    applicationDueJob?.stop();
    dailyBriefJob?.stop();
    notifyJob?.stop();
    twoTodayJob?.stop();
    reportJob?.stop();
    schedulingJob?.stop();
  }

  /**
   * session-keepalive-refresh story. One keepalive pass across every real
   * browser-session-auth target (session-keepalive.ts's keepaliveTargets)
   * with a stored session, skipping explicitly disabled sources. Each
   * target's own failure is caught and logged individually, never
   * aborting the others — same per-source isolation discipline as
   * runCycle()'s own per-source error handling in runner.ts.
   */
  async function runKeepaliveCycle(config: Config): Promise<void> {
    if (!keepaliveTracker) throw new Error("gigradar scheduler: internal error — runKeepaliveCycle invoked before a keepalive BackoffTracker was created");
    for (const target of keepaliveTargets()) {
      // A source whose keepalive has been failing every attempt (e.g. a
      // week-long Cloudflare block) backs off instead of getting hammered
      // every 10 minutes forever -- see this file's own header comment on
      // keepaliveTracker for the real incident this fixes.
      if (keepaliveTracker.isInBackoff(target.sourceId)) continue;
      if (stopped) return;
      try {
        const sourceConfig = await storedSource(target.sourceId, config.sources.find(s => s.id === target.sourceId));
        if (!sourceConfig) continue;
        await keepAliveSessionFn(target, sourceConfig);
        keepaliveTracker.recordSuccess(target.sourceId);
        recordSessionWorking(target.sourceId);
        console.log(`gigradar scheduler: keepalive succeeded for "${target.sourceId}".`);
      } catch {
        keepaliveTracker.recordFailure(target.sourceId);
        console.warn(`gigradar scheduler: keepalive failed for "${target.sourceId}"`);
      }
    }
  }

  /** The one fatal error boundary: logs, stops any active timer/job, and exits non-zero. Never called for a per-source scan error — those stay inside runRadar()'s own errors[] and this module's per-cycle summary log. */
  function fatal(error: unknown): void {
    console.error(`gigradar scheduler: fatal error — ${error instanceof Error ? error.message : String(error)}`);
    stop();
    exitFn(1);
  }

  /**
   * Config is re-read at the start of every cycle, so the kill switch, the
   * submit policy, caps and source changes made from the dashboard or the
   * MCP server reach a running scheduler without a restart. (The cron
   * expression and timezone are still fixed at activation.) If the reload
   * fails, the cycle is skipped: running on the startup snapshot could
   * submit after the owner engaged the kill switch.
   */
  function reloadConfigForCycle(): Config | null {
    try {
      return loadConfigFn();
    } catch (e) {
      console.warn(
        `gigradar scheduler: config could not be reloaded, skipping this cycle (nothing scanned or submitted): ${e instanceof Error ? e.message : String(e)}`,
      );
      return null;
    }
  }

  async function runCycle(config: Config): Promise<void> {
    if (!tracker) throw new Error("gigradar scheduler: internal error — runCycle invoked before a BackoffTracker was created");
    try {
      const cycleConfig = buildCycleConfig(config, tracker);
      const skippedSourceIds = config.sources
        .filter((s) => !cycleConfig.sources.some((c) => c.id === s.id))
        .map((s) => s.id);

      // llm-custom-sources epic: resolved fresh each cycle via
      // resolveLlmCredential() -- the SAME call runAutoDraft() below
      // already makes for this exact long-running CLI/scheduler context
      // (llm-provider-harness epic, custom-llm-source-credential-migration
      // story: this used to read process.env.ANTHROPIC_API_KEY directly,
      // silently bypassing both AI SDK multi-provider mode and
      // claude-code-harness mode for every custom-llm/gmail-digest source's
      // real scheduled scan -- found live while verifying a new source
      // preset's Capture Login end to end).
      if (cycleConfig.content?.sources?.length) {
        const imports = await refreshContentSources(cycleConfig.content.sources);
        if (imports.errors.length) console.warn(`gigradar: ${imports.errors.length} content sources could not be imported`);
      }
      const result = await runRadarFn(cycleConfig, {}, {
        credential: resolveLlmCredential(),
        // Digest extraction can be in backoff independently of reading replies.
        inboxSources: config.sources,
        fullConfig: config,
        // Other search profiles (#660) scan every cycle, all their sources, outside this backoff.
        fanOut: true,
      });

      const erroredIds = new Set(result.errors.map((e) => e.sourceId));
      for (const source of cycleConfig.sources as SourceConfig[]) {
        if (!source.enabled) continue;
        if (erroredIds.has(source.id)) tracker.recordFailure(source.id);
        else tracker.recordSuccess(source.id);
      }

      // source-status-features epic, auto-resolve-stale-issues story: every
      // source that succeeded THIS cycle gets any of its still-open issues
      // cleared -- a transient failure (network blip, rate limit) that
      // self-heals on a later scan shouldn't sit in the Issues list forever
      // waiting for a manual "mark resolved" click. A source that's still
      // failing keeps its open issue untouched (raiseIssue() below dedupes
      // it, never re-raises a duplicate).
      for (const source of cycleConfig.sources as SourceConfig[]) {
        if (!source.enabled || erroredIds.has(source.id)) continue;
        resolveIssuesForSource(source.id);
        recordSourceSuccess(source.id, "scan");
      }

      logCycleSummary(result, tracker, skippedSourceIds);

      // status-strip-reflects-cycle-completion story (real-usability-
      // verification-and-fixes epic): persists THIS cycle's real
      // completion state -- errored (erroredIds, from runRadarFn()'s own
      // errors[]) AND backoff-skipped (skippedSourceIds, already computed
      // above) source ids, against the full count of ENABLED sources this
      // cycle was supposed to cover -- so src/lib/status/status-strip.ts's
      // freshness label can honestly distinguish a fully-completed cycle
      // from a partial one, instead of only ever reflecting
      // MAX(gig.lastSeen) (per-gig recency, not per-cycle completion; see
      // that file's own header comment for the real gap this closes).
      // Never derives a NEW judgment about cycle health -- just persists
      // the exact same errored/skipped sets this function already computed
      // for backoff-tracking and issue-raising above.
      const cycleId = recordScanCycle({
        sourcesTotal: config.sources.filter((s) => s.enabled).length,
        incompleteSourceIds: [...skippedSourceIds, ...erroredIds],
      });
      linkSourceRunsToCycle(result.sourceRunIds ?? [], cycleId);

      // notifications-epic: a source erroring isn't catastrophic (backoff
      // above already handles repeats), but the owner should be able to
      // SEE it without tailing logs. Deduped by raiseIssue() itself on
      // (source, title) -- a source failing every cycle raises exactly
      // once until resolved, not once per cycle.
      //
      // verification-copilot epic: a VerificationChallengeError (flagged
      // via result.errors[].needsVerification -- see runner.ts's own doc
      // comment) routes to its OWN distinctly-titled issue instead of the
      // generic "Source fetch failed" -- a DIFFERENT (source, title)
      // dedupe key, so the two issue types never collide/mask each other
      // for the same source.
      const staleNote = result.errors.length > 0 ? staleIssueNoteFn() : null;
      for (const e of result.errors) {
        // Stored on the Issues page only. The person is told by the outage, once it has lasted (PANT-4782).
        recordSourceFailure({ sourceId: e.sourceId, channel: "scan", needsSignIn: e.needsVerification && e.outcome === "needs-sign-in" });
        const message = staleNote ? `${e.message}\n\n${staleNote.messageSuffix}` : e.message;
        if (e.needsVerification) {
          await raiseIssue({
            severity: "warning",
            source: `runRadar:${e.sourceId}`,
            title: e.outcome === "needs-sign-in" ? "Needs sign-in" : "Needs human verification",
            message,
            notify: false,
            context: {
              sourceId: e.sourceId,
              blockedUrl: e.blockedUrl,
              ...(e.outcome && { outcome: e.outcome, pageUrls: e.pageUrls, importCall: e.importCall }),
              ...(staleNote ? staleNote.context : {}),
            },
          });
        } else {
          await raiseIssue({
            severity: "warning",
            source: `runRadar:${e.sourceId}`,
            title: "Source fetch failed",
            message,
            notify: false,
            context: {
              sourceId: e.sourceId,
              ...(staleNote ? staleNote.context : {}),
            },
          });
        }
      }

      // Stale-gig rescore/maintenance runs BEFORE drafting and applying so
      // newly-stale or re-tiered listings are pruned prior to spending LLM or
      // daily apply quota on them. Uses the FULL config (not cycleConfig) so a
      // source in backoff still has its stored gigs re-tiered/archived.
      const { retiered, rebanded, archived } = runStaleGigMaintenance(config);
      if (retiered > 0 || rebanded > 0 || archived > 0) {
        console.log(
          `gigradar scheduler: stale-gig maintenance — ${retiered} re-tiered, ${rebanded} re-banded, ${archived} archived (expired_unapplied).`,
        );
      }

      // auto-draft-on-scan epic: opt-in, off by default (config.autoDraftOnScan
      // unset/false is a no-op inside runAutoDraft() itself) — see that
      // function's own doc comment above for the full behavior.
      const applications = await runAutoDraft(config, result.passed, stageApplicationFn, getDraftFn);

      // notify-on-green-match story: opt-in, off by default (same no-op
      // pattern as runAutoDraft() above) — see that function's own doc
      // comment for the full behavior.
      runNotifyOnGreenMatch(config, result.passed, result.newlyInsertedKeys);

      // company-slot budgeting (#434): after this cycle's new, closed and
      // archived roles, re-rank siblings at budgeted employers so a closed
      // locked role hands its slot to the best waitlisted one (before the
      // paced apply below claims against those slots).
      rebalanceAllCompanySlots(config);

      // Paced post-scan apply: when `config.apply.pacing` is configured with
      // `runAfterScan` (default true), always execute paced apply AFTER the
      // crawl/fetch + stale-maintenance/rescore + auto-draft sequence completes.
      if (config.apply?.pacing && resolveApplyPacing(config).runAfterScan) {
        try {
          await (options.runDailyApplyFn ?? runDailyApply)({
            config: loadConfigFn,
            timezone: config.profile.timezone,
            now: () => new Date(nowFn()).toISOString(),
            paced: true,
          });
        } catch (e) {
          console.warn(
            `gigradar scheduler: post-scan paced apply failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }

      const summary = {
        finishedAt: new Date(nowFn()).toISOString(),
        found: result.results.length,
        passed: result.passed.length,
        failedSources: [...erroredIds],
        skippedSources: skippedSourceIds,
        applications,
      };
      console.log(`gigradar scheduler: sweep summary ${JSON.stringify(summary)}`);
    } catch (e) {
      // Anything that reaches here is, by construction, OUTSIDE runRadar()'s
      // own per-source try/catch (that function never throws for a single
      // source's failure — see apply/runner.ts) — a genuine top-level fault.
      fatal(e);
    }
  }

  function activate(config: Config): void {
    // Config.schedule/Profile.timezone are validated non-empty by ConfigSchema
    // before loadConfig() ever returns them; the `!` below just narrows past
    // `schedule`'s optional-field type after the `if (!config.schedule)` guard
    // in idleTick() already confirmed it's set for this call.
    const schedule = config.schedule as string;
    const timezone = config.profile.timezone;

    const baseIntervalMs = deriveBaseIntervalMs(schedule, timezone);
    tracker = new BackoffTracker({ baseIntervalMs, maxIntervalMs: maxBackoffMs, now: nowFn });

    job = new Cron(
      schedule,
      {
        timezone,
        catch: (err: unknown) => fatal(err), // defense-in-depth: runCycle() already catches everything itself, but a croner-internal fault would otherwise become a silent unhandled rejection.
      },
      () => {
        const cycleConfig = reloadConfigForCycle();
        if (cycleConfig) return runCycle(cycleConfig);
      },
    );

    console.log(
      `gigradar scheduler: scheduled — cron "${schedule}" in timezone "${timezone}", next run ${job.nextRun()?.toISOString() ?? "unknown"}.`,
    );
    options.onScheduled?.(job);

  }

  // Inbox-only accounts need health checks even when scan scheduling is off.
  function activateKeepalive(timezone: string): void {
    if (keepaliveJob) return;
    const keepaliveBaseIntervalMs = deriveBaseIntervalMs(keepaliveIntervalCron, timezone);
    keepaliveTracker = new BackoffTracker({ baseIntervalMs: keepaliveBaseIntervalMs, maxIntervalMs: maxBackoffMs, now: nowFn });

    keepaliveJob = new Cron(
      keepaliveIntervalCron,
      { timezone, protect: true, catch: (err: unknown) => console.warn(`gigradar scheduler: keepalive cycle's own croner job faulted (non-fatal): ${err instanceof Error ? err.message : String(err)}`) },
      () => {
        const current = reloadConfigForCycle();
        if (!stopped && current) return runKeepaliveCycle(current);
      },
    );
    console.log(`gigradar scheduler: keepalive scheduled — cron "${keepaliveIntervalCron}" in timezone "${timezone}".`);
    options.onKeepaliveScheduled?.(keepaliveJob);
  }

  function activateDailyApply(config: Config): void {
    const time = config.apply?.dailyDrainTime;
    const hasStandalonePacing = Boolean(config.apply?.pacing && !resolveApplyPacing(config).runAfterScan);
    if ((!time && !hasStandalonePacing) || dailyApplyJob) return;
    const timezone = config.profile.timezone;
    const localDate = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, dateStyle: "short" });
    const localTime = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    let attemptedDay: string | undefined;
    const attemptedSlots = new Set<string>();
    dailyApplyJob = new Cron(
      "* * * * *",
      { protect: true, catch: (error: unknown) => console.warn("gigradar scheduler: daily apply drain failed:", error) },
      () => {
        if (stopped) return;
        const instant = new Date(nowFn());
        const day = localDate.format(instant);
        const hhmm = localTime.format(instant);
        const current = reloadConfigForCycle();
        if (!current) return;

        // Multi-slot paced drain when configured independently of scan cycles (`runAfterScan: false`).
        if (current.apply?.pacing && !resolveApplyPacing(current).runAfterScan) {
          const activePacing = resolveApplyPacing(current);
          const slots = activePacing.slotTimes.slice(0, activePacing.runsPerDay);
          let dueSlotIndex = 0;
          for (let i = 0; i < slots.length; i += 1) {
            if (hhmm >= slots[i]!) dueSlotIndex = i + 1;
          }
          if (dueSlotIndex === 0) return;
          const slotKey = `${day}#slot-${dueSlotIndex}`;
          if (attemptedSlots.has(slotKey)) return;
          attemptedSlots.add(slotKey);
          return (options.runDailyApplyFn ?? runDailyApply)({
            config: loadConfigFn,
            timezone,
            now: () => new Date(nowFn()).toISOString(),
            paced: true,
            slotIndex: dueSlotIndex,
            slotKey,
          });
        }

        // Run on the first available tick at or after the configured time.
        // This also catches a missed startup minute or a clock change.
        const activeTime = current.apply?.dailyDrainTime;
        if (!activeTime || attemptedDay === day || hhmm < activeTime) return;
        attemptedDay = day;
        return (options.runDailyApplyFn ?? runDailyApply)({ config: loadConfigFn, timezone, now: () => new Date(nowFn()).toISOString() });
      },
    );
  }

  function activateDailyTrackers(): void {
    if (dailyTrackerJob) return;
    let completedDay: string | undefined;
    dailyTrackerJob = new Cron(
      "* * * * *",
      { protect: true, catch: (error: unknown) => console.warn("gigradar scheduler: application status sync failed:", error) },
      async () => {
        if (stopped) return;
        const config = reloadConfigForCycle();
        if (!config) return;
        const instant = new Date(nowFn());
        const timezone = config.profile.timezone;
        const day = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, dateStyle: "short" }).format(instant);
        if (day === completedDay) return;
        const summary = await (options.runDailyTrackerSyncFn ?? runDailyTrackerSync)({
          config,
          timezone,
          now: instant.toISOString(),
        });
        if (summary) completedDay = day;
      },
    );
  }

  // #294: every connected mailbox is read once a day, with or without a scan schedule.
  function activateDailyMail(): void {
    if (dailyMailJob) return;
    let completedDay: string | undefined;
    let resumeAt = 0;
    dailyMailJob = new Cron(
      "* * * * *",
      { protect: true, catch: (error: unknown) => console.warn("gigradar scheduler: daily mail sweep failed:", error) },
      async () => {
        if (stopped) return;
        const config = reloadConfigForCycle();
        if (!config) return;
        const instant = new Date(nowFn());
        const timezone = config.profile.timezone;
        const day = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, dateStyle: "short" }).format(instant);
        if (day === completedDay && instant.getTime() < resumeAt) return;
        const summary = await (options.runDailyMailSweepFn ?? runDailyInboxes)({
          config,
          timezone,
          now: instant.toISOString(),
        });
        if (summary !== undefined) {
          completedDay = day;
          resumeAt = typeof summary === "number" ? summary : Infinity;
        }
      },
    );
  }

  // PANT-2180: Circleback and git episodes are read and consolidated once a
  // day; the claim lives in the database, so a restart does not re-run it.
  function activateEpisodeIntake(): void {
    if (episodeIntakeJob) return;
    episodeIntakeJob = new Cron(
      "*/5 * * * *",
      { protect: true, catch: (error: unknown) => console.warn("gigradar scheduler: episode intake failed:", error) },
      async () => {
        if (stopped) return;
        const config = reloadConfigForCycle();
        if (!config?.episodes) return;
        const summary = await (options.runDailyEpisodeIntakeFn ?? runDailyEpisodeIntake)({
          config,
          timezone: config.profile.timezone,
          now: new Date(nowFn()).toISOString(),
        });
        if (summary) console.log(`gigradar scheduler: episode intake ${JSON.stringify(summary)}`);
      },
    );
  }

  function idleTick(): void {
    if (stopped) return;
    try {
      const config = loadConfigFn();
      ensureMatchingRules(config);
      // Applications can be reported even when periodic discovery is off.
      reportJob ??= new Cron("5 0 * * *", {
        timezone: config.profile.timezone,
        catch: () => console.warn("Daily report snapshot failed. The day will be reconstructed on read."),
      }, () => { if (!stopped) closePreviousDay({ now: new Date(nowFn()) }); });
      if (!stuckJob) {
        stuckJob = new Cron("*/5 * * * *", {
          timezone: config.profile.timezone,
          catch: (err: unknown) => console.warn("gigradar scheduler: stuck sweep failed", err),
        }, () => {
          if (stopped) return;
          const latest = reloadConfigForCycle();
          if (latest) sweepStuck(nowFn(), { config: latest });
        });
        options.onStuckScheduled?.(stuckJob);
      }
      activateDailyApply(config);
      activateDailyTrackers();
      activateDailyMail();
      activateEpisodeIntake();
      weeklyReviewJob ??= new Cron(
        "* * * * *",
        { protect: true, catch: (error: unknown) => console.warn("gigradar scheduler: weekly account review failed:", error) },
        async () => {
          const current = reloadConfigForCycle();
          if (!stopped && current) {
            await (options.runDueWeeklyReviewFn ?? runDueWeeklyReview)(current, new Date(nowFn()));
          }
        },
      );
      applicationDueJob ??= new Cron(
        "0 9 * * *",
        {
          timezone: config.profile.timezone,
          protect: true,
          catch: (error: unknown) => console.warn("gigradar scheduler: daily application follow-ups failed:", error),
        },
        () => {
          const current = reloadConfigForCycle();
          if (!stopped && current) return runDailyApplicationDue(current.applicationDue ?? {}, nowFn(), { policy: current.assessmentPolicy, timezone: readDailyConfig(current).timezone });
        },
      );
      // The only sender of popups: everything else records what happened, and this decides (PANT-4782).
      notifyJob ??= new Cron(
        "* * * * *",
        { protect: true, catch: (error: unknown) => console.warn("gigradar scheduler: notifications failed:", error instanceof Error ? error.message : error) },
        async () => {
          if (!stopped) await tickNotifications({ now: new Date(nowFn()), send: notifyFn });
        },
      );
      schedulingJob ??= new Cron(
        "*/15 * * * *",
        { protect: true, catch: (error: unknown) => console.warn("gigradar scheduler: scheduling review failed:", error) },
        async () => {
          const current = reloadConfigForCycle();
          if (stopped || !current) return;
          await runSchedulingReview(current, { getConfig: loadConfigFn }, new Date(nowFn()).getTime());
          if (!stopped) await runAssessmentReplies(current, { getConfig: loadConfigFn }, new Date(nowFn()).getTime());
        },
      );
      dailyBriefJob ??= new Cron(
        "* * * * *",
        {
          protect: true,
          catch: (error: unknown) => console.warn("gigradar scheduler: daily brief refresh failed:", error),
        },
        () => {
          const current = reloadConfigForCycle();
          if (stopped || !current) return;
          // Board care first, so a new account's day is in the brief built next. It gets only
          // the fields the rota reads (account ids, boardCare, the time zone): no secret field.
          try {
            const rotaFields = {
              accounts: (current.accounts ?? []).map((a) => ({ id: a.id, platform: a.platform })),
              boardCare: current.boardCare,
              profile: { timezone: current.profile.timezone },
            };
            const placed = (options.refreshBoardCareFn ?? refreshBoardCareRota)(rotaFields, { now: new Date(nowFn()) });
            if (placed.length) console.log(`gigradar scheduler: board care day set for ${placed.join(", ")}`);
          } catch (error) {
            console.warn("gigradar scheduler: board care rota refresh failed:", error instanceof Error ? error.message : error);
          }
          const rebuilt = (options.refreshDailyBriefsFn ?? refreshDueDailyBriefs)(current, { now: new Date(nowFn()) });
          if (rebuilt.length) console.log(`gigradar scheduler: daily brief rebuilt for ${rebuilt.join(", ")}`);
        },
      );
      // Reads its own settings from the raw config: the DealFrame reference must stay a reference here.
      twoTodayJob ??= new Cron(
        "*/5 * * * *",
        { protect: true, catch: (error: unknown) => console.warn("gigradar scheduler: two for today failed:", error instanceof Error ? error.message : "unknown error") },
        async () => {
          if (stopped) return;
          const { welcomes, day } = await (options.runTwoTodayFn ?? runTwoToday)(new Date(nowFn()).toISOString());
          if (welcomes.length) console.log(`gigradar scheduler: ${welcomes.length} welcome draft(s) ready`);
          if (day) console.log(`gigradar scheduler: two for today picked ${day.picked.length}${day.problems.length ? `; ${day.problems.join("; ")}` : ""}`);
        },
      );
      activateKeepalive(config.profile.timezone);
      if (!config.schedule) {
        console.log(
          `gigradar scheduler: Config.schedule is unset — idling, rechecking in ${idleRecheckMs}ms. Set a cron expression in /config to start scheduled scans.`,
        );
        options.onIdleTick?.();
        idleTimer = setTimeoutFn(idleTick, idleRecheckMs);
        return;
      }
      activate(config);
    } catch (e) {
      fatal(e);
    }
  }

  idleTick();

  return {
    stop,
    getJob: () => job,
    getDailyApplyJob: () => dailyApplyJob,
    getDailyTrackerJob: () => dailyTrackerJob,
    getWeeklyReviewJob: () => weeklyReviewJob,
    getDailyMailJob: () => dailyMailJob,
    getEpisodeIntakeJob: () => episodeIntakeJob,
    getDailyBriefJob: () => dailyBriefJob,
    getNotifyJob: () => notifyJob,
    getTwoTodayJob: () => twoTodayJob,
    getTracker: () => tracker,
    getKeepaliveJob: () => keepaliveJob,
    getKeepaliveTracker: () => keepaliveTracker,
  };
}

// CLI entrypoint: `npm run scheduler`. runner-registry-and-sidecar-lifecycle
// epic: registration is now shared with src/lib/apply/runner.ts's own CLI
// main() (and src/app/issues/actions.ts's retrySourceAction) via
// register-all.ts — see that file's own doc comment for why this must stay
// a dynamic-import call inside a function, never a static top-level import
// of this module (this module's own tests import startScheduler() directly
// and register their own network-free test-double sources under the SAME
// ids — a top-level import here would collide with "duplicate source id"
// in that same test process).
async function main(): Promise<void> {
  startProcessHeartbeat("scheduler");
  await registerAllSources();
  registerAllTrackers();

  startScheduler();
  startSidecarHealthCheck();
  // PANT-4904: pending urgent texts go to Cardea once their time comes.
  startUrgentAlertDelivery();
}

// Only run when invoked directly (`npm run scheduler`), not when imported by
// tests that just need startScheduler()/buildCycleConfig()/deriveBaseIntervalMs()
// — mirrors src/lib/apply/runner.ts's and src/mcp/server.ts's identical
// process.argv[1] guard around their own main().
if (process.argv[1] && process.argv[1].endsWith("scheduler/index.ts")) {
  main().catch((e) => {
    console.error("gigradar scheduler: fatal error starting scheduler:", e instanceof Error ? e.message : e);
    process.exitCode = 1;
  });
}
