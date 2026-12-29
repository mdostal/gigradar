// Whether priority levels act on this install, and which setting stops them
// if not. Read-only. Names settings, never their values: no text here may
// hold a threshold, floor, ceiling or target figure.
import { LEGACY_DEFAULT_SUBMIT_MODE } from "../apply/submit-policy.js";
import { lastQueueFill, QUEUE_FILL_ISSUE, type StoredQueueFill } from "../apply/queue-fill.js";
import { listIssues } from "../notify/issues.js";
import { levelPosition, PAY_NOT_POSTED } from "../apply/queue-ranking.js";
import { listApplyQueue } from "../store/apply-queue.js";
import { localDay, localDayStartMs, validTimezone } from "../daily/settings.js";
import { readSnapshotJson } from "../store/application-snapshot.js";
import { closedGigReason } from "../store/apply-reservations.js";
import { getDb } from "../store/db.js";
import { getGig, type DbOption } from "../store/gigs.js";
import { lastMatchingRulesRun, MATCHING_RULES_VERSION, type MatchingRulesRun } from "../store/matching-rules.js";
import type { Config } from "../types.js";
import { describeProcess, evaluateCodeFreshness } from "./code-freshness.js";

export type ReadinessCheck = { id: string; ok: boolean; setting: string; why: string; fix: string };

export type LevelReadiness = {
  ready: boolean;
  checks: ReadinessCheck[];
  /** One entry per configured level in order, then `null` for gigs in none. */
  counts: { levelId: string | null; openGigs: number; queued: number }[];
  /** Gigs in the "pay not posted" position. It is not a level, so `counts` has them under `null` too. */
  payNotPosted: { openGigs: number; queued: number };
  /** Why open gigs have no level, with how many; `unknown` when no cause is stored. */
  causes: Record<string, number>;
  /** The last time core placed stored gigs again after an upgrade, with open gigs per level before and after. */
  rules: MatchingRulesRun | null;
  /** What the last real fill of the queue added and left out. */
  lastFill: StoredQueueFill | null;
  /** Whether the run of one day took its work from core. Not part of `ready`. */
  cutover: Cutover;
};

/** Counts gigs, not rows. All of them are about one day in the owner's zone. */
export interface Cutover {
  day: string;
  /** Open gigs in a level on the queue now, plus those handed out that day. Read it on the day itself. */
  liveLeveledRowsAtStart: number;
  /** Applications sent that day on a slot reserved that day. */
  takenFromCore: number;
  /** Gigs reserved and opened that day (`started`), then ignored with a written reason. */
  judgedFromCore: number;
  /** How many of `takenFromCore` have a snapshot. */
  withSnapshot: number;
  passed: boolean;
  /** Each condition that does not hold, starting with the count it is about. */
  missing: string[];
}

export interface CutoverOptions {
  /** Default 10. */
  minLiveRows?: number;
  /** Default 3. */
  minFromCore?: number;
  /** YYYY-MM-DD in the owner's zone. Default today. */
  day?: string;
  now?: string;
}

interface CheckInput extends Required<DbOption>, Pick<LevelReadiness, "counts" | "rules" | "lastFill"> {
  config: Partial<Config>;
}

/** `why` says what the setting does to levels now; `fix` is empty when there is nothing to do. */
function result(id: string, setting: string, ok: boolean, text: { good: string; bad: string; fix: string }): ReadinessCheck {
  return { id, ok, setting, why: ok ? text.good : text.bad, fix: ok ? "" : text.fix };
}

/** Each entry is one check. Add a check by adding a function. */
const CHECKS: ((input: CheckInput) => ReadinessCheck)[] = [
  ({ config }) => result("levels-configured", "apply.priorityLevels", !!config.apply?.priorityLevels?.length, {
    good: "Priority levels are configured.",
    bad: "No priority levels are set, so nothing is ordered by level.",
    fix: "Add your levels to apply.priorityLevels, most wanted first.",
  }),
  ({ rules }) => result("rules-current", "matching rules", (rules?.version ?? 0) >= MATCHING_RULES_VERSION, {
    good: "Open gigs were placed by the current matching rules.",
    bad: "Open gigs were placed by older matching rules, so some may have the wrong level or none.",
    fix: "Restart the scheduler or run a scan. If this stays, read the open issues.",
  }),
  ({ counts }) => result("open-gigs-in-levels", "apply.priorityLevels", counts.some((c) => c.levelId !== null && c.openGigs > 0), {
    good: "Open gigs are placed in levels.",
    bad: "No open gig is in a level, so levels have nothing to order.",
    fix: "Run a scan. If gigs still have no level, read `causes` and adjust the rules in apply.priorityLevels.",
  }),
  ({ counts }) => result("queued-gigs-in-levels", "apply queue", counts.some((c) => c.levelId !== null && c.queued > 0), {
    good: "Open gigs in levels are waiting on the apply queue.",
    bad: "No open gig in a level is on the apply queue, so level order has nothing to hand out.",
    fix: "Queue open gigs from your levels with fill_apply_queue, or one gig with enqueue_application.",
  }),
  ({ config }) => result("queue-fill-on", "apply.queueFill.enabled", config.apply?.queueFill?.enabled === true, {
    good: "Open gigs from your levels enter the apply queue after each scan.",
    bad: "The queue does not fill itself, so a new gig waits until someone queues it.",
    fix: "Restart every GigRadar program on this build, preview with fill_apply_queue, then set apply.queueFill.enabled to true.",
  }),
  lastFillWorked,
  ({ config }) => result("daily-target", "apply.pacing.dailyTarget", !!config.apply?.pacing?.dailyTarget, {
    good: "A daily target is set, so slots can be reserved.",
    bad: "The daily target is not set, so slots are never reserved.",
    fix: "Set apply.pacing.dailyTarget to the applications you want per day.",
  }),
  ({ config }) => {
    const ceilings = config.apply?.pacing?.levelCeilings;
    const levels = config.apply?.priorityLevels ?? [];
    return result("levels-have-room", "apply.pacing.levelCeilings", !levels.length || levels.some((level) => ceilings?.[level.id] !== 0), {
      good: "At least one level may take slots.",
      bad: "Every level is shut by its own ceiling, so each reservation of a gig in a level is refused.",
      fix: "Raise or remove the ceiling of the levels you want applications for.",
    });
  },
  eligibleLevels,
  ({ config }) => result("dry-run-off", "submitPolicy.dryRun", config.submitPolicy?.dryRun !== true, {
    good: "Dry run is off.",
    bad: "Dry run is on, so every submit check is a refusal and runs that work from core will send nothing.",
    fix: "Turn submitPolicy.dryRun off when you want applications to be sent.",
  }),
  ({ config }) => result("kill-switch-off", "autoFire.killSwitch", config.autoFire?.killSwitch !== true, {
    good: "The kill switch is off.",
    bad: "The kill switch is on, so nothing is sent in any mode.",
    fix: "The owner turns autoFire.killSwitch off in the dashboard's config page.",
  }),
  currentBuild,
];

/** An open issue means a fill failed after the stored one. */
function lastFillWorked({ db, lastFill }: CheckInput): ReadinessCheck {
  const failed = listIssues({ open: true }, { db }).some((issue) => issue.source === QUEUE_FILL_ISSUE);
  return result("last-fill", "apply queue", lastFill !== null && !failed, {
    good: "The last fill of the apply queue finished. `lastFill` has its counts.",
    bad: failed ? "The last fill after a scan failed, so it added nothing." : "The apply queue has never been filled from your levels.",
    fix: failed ? "Run a scan to try again. If this stays, read the program's log." : "Turn on apply.queueFill and run a scan, or call fill_apply_queue with dryRun false.",
  });
}

/** Only `graduated` and `auto` check fit, so only they need levels marked eligible. */
function eligibleLevels({ config }: CheckInput): ReadinessCheck {
  const policy = config.submitPolicy;
  const used = [policy?.default ?? LEGACY_DEFAULT_SUBMIT_MODE, ...(policy?.overrides ?? []).map((o) => o.mode)];
  const levelIds = (config.apply?.priorityLevels ?? []).map((level) => level.id);
  const missing = (["graduated", "auto"] as const).filter((mode) =>
    used.includes(mode) && !policy?.eligibleLevels?.[mode]?.some((id) => levelIds.includes(id)));
  const setting = missing.map((mode) => `submitPolicy.eligibleLevels.${mode}`).join(", ") || "submitPolicy.eligibleLevels";
  return result("eligible-levels", setting, missing.length === 0, {
    good: "Every automatic submit mode in use names eligible levels, or none is in use.",
    bad: `The submit policy uses ${missing.join(" and ")} mode without an eligible level, so levels are ignored there and tier and rate band decide alone.`,
    // A policy without a default is not a valid config.
    fix: `List level ids in ${setting}${policy ? "" : `, and set submitPolicy.default (${LEGACY_DEFAULT_SUBMIT_MODE} is the mode in use now)`}.`,
  });
}

/**
 * The running programs and the code they run. Never passes without a sign of
 * life in the store. Whether the checkout is behind its remote is not asked:
 * that needs the network.
 */
function currentBuild({ db }: CheckInput): ReadinessCheck {
  const { processes, signsOfLife, hasWarnings, warnings } = evaluateCodeFreshness({ db, includeRemote: false });
  const list = processes.map(describeProcess).join("; ");
  const onDifferentCode = warnings.filter((w) => w.kind === "stale-process");
  let seen = `Seen in the last two minutes, none on different code: ${list}.`;
  if (processes.length === 0) seen = "No running program was seen in the last two minutes, so nothing is known about the code they run.";
  else if (processes.every((proc) => proc.self)) seen = `Only the program that answers was seen in the last two minutes: ${list}. Nothing is known about others.`;
  return result("current-build", "running processes", signsOfLife > 0 && !hasWarnings, {
    good: seen,
    bad: hasWarnings
      ? `${onDifferentCode.map((w) => w.message).join(" ")} It may ignore newer level settings. Seen in the last two minutes: ${list}.`
      : seen,
    fix: [...new Set(onDifferentCode.map((w) => w.restartStep))].join(" ")
      || "Ask again in a minute. If still nothing is seen, restart the dashboard, the scheduler and every MCP client.",
  });
}

/** Whether one day's run worked from core, by counts alone. */
function readCutover(db: Required<DbOption>["db"], config: Partial<Config>, liveLeveled: ReadonlySet<string>, opts: CutoverOptions): Cutover {
  const { minLiveRows = 10, minFromCore = 3 } = opts;
  const zone = validTimezone(config.profile?.timezone);
  const day = opts.day ?? localDay(new Date(opts.now ?? Date.now()), zone);
  const nextDay = new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);
  const [start, end] = [day, nextDay].map((date) => new Date(localDayStartMs(date, zone)).toISOString()) as [string, string];

  const levelIds = new Set((config.apply?.priorityLevels ?? []).map((level) => level.id));
  const handedOut = db.prepare("SELECT gig_key, level_id FROM apply_reservations WHERE local_day = ?").all(day)
    .filter((row) => levelIds.has(String(row.level_id))).map((row) => String(row.gig_key));
  const liveLeveledRowsAtStart = new Set([...liveLeveled, ...handedOut]).size;

  const sent = db.prepare(`SELECT a.snapshot_json FROM applications a
    WHERE a.date_known = 1 AND a.submitted_at >= ? AND a.submitted_at < ? AND EXISTS (SELECT 1 FROM apply_reservations r
      WHERE r.gig_key = a.gig_key AND r.local_day = ? AND r.state = 'consumed')`).all(start, end, day);
  const takenFromCore = sent.length;
  const withSnapshot = sent.filter((row) => readSnapshotJson(row.snapshot_json as string | null) !== null).length;

  // `ignored` with a note is how the owner and agents close a gig; a scan archives.
  const judgedFromCore = db.prepare(`SELECT g.key FROM gigs g
    WHERE g.status = 'ignored' AND length(trim(g.outcome_note)) > 0
      AND EXISTS (SELECT 1 FROM apply_reservations r WHERE r.gig_key = g.key AND r.local_day = ?)
      AND EXISTS (SELECT 1 FROM apply_browser_reports b WHERE b.gig_key = g.key AND b.status = 'started'
        AND b.observed_at >= ? AND b.observed_at < ?)
      AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.gig_key = g.key)`).all(day, start, end).length;

  const fromCore = takenFromCore + judgedFromCore;
  const missing = [
    ...(liveLeveledRowsAtStart < minLiveRows ? [`liveLeveledRowsAtStart: ${liveLeveledRowsAtStart} of at least ${minLiveRows} open gigs in levels were waiting`] : []),
    ...(takenFromCore === 0 ? ["takenFromCore: no application was sent on a slot from core"] : []),
    ...(fromCore < minFromCore ? [`takenFromCore + judgedFromCore: ${fromCore} of at least ${minFromCore} gigs from core were applied to, or opened and closed with a reason`] : []),
    ...(withSnapshot < takenFromCore ? [`withSnapshot: ${takenFromCore - withSnapshot} of ${takenFromCore} applications from core have no snapshot`] : []),
  ];
  return { day, liveLeveledRowsAtStart, takenFromCore, judgedFromCore, withSnapshot, passed: missing.length === 0, missing };
}

export function getLevelReadiness(config: Partial<Config>, opts: DbOption & CutoverOptions = {}): LevelReadiness {
  const db = opts.db ?? getDb();
  const counts: LevelReadiness["counts"] = [...(config.apply?.priorityLevels ?? []).map((level) => level.id), null]
    .map((levelId) => ({ levelId, openGigs: 0, queued: 0 }));
  const none = counts.at(-1)!;
  const causes: Record<string, number> = {};
  const payNotPosted = { openGigs: 0, queued: 0 };
  const unposted = new Set<string>();
  const placed = new Map<string, LevelReadiness["counts"][number]>();
  for (const { key } of db.prepare("SELECT key FROM gigs").all() as { key: string }[]) {
    if (closedGigReason(db, key)) continue;
    const gig = getGig(key, { db, readOnly: true });
    const count = counts.find((c) => c.levelId === (gig?.priorityLevel ?? null)) ?? none;
    count.openGigs++;
    placed.set(key, count);
    if (levelPosition(gig, config).slot === PAY_NOT_POSTED) {
      payNotPosted.openGigs++;
      unposted.add(key);
    }
    if (count === none) {
      const cause = gig?.unleveledCause ?? "unknown";
      causes[cause] = (causes[cause] ?? 0) + 1;
    }
  }
  const liveLeveled = new Set<string>();
  for (const { gigKey } of listApplyQueue({ state: ["queued", "deferred"] }, { db })) {
    const count = placed.get(gigKey);
    if (count) count.queued++;
    if (count && count !== none) liveLeveled.add(gigKey);
    if (unposted.has(gigKey)) payNotPosted.queued++;
  }
  const rules = lastMatchingRulesRun({ db });
  const lastFill = lastQueueFill({ db });
  const checks = CHECKS.map((check) => check({ config, db, counts, rules, lastFill }));
  return { ready: checks.every((check) => check.ok), checks, counts, payNotPosted, causes, rules, lastFill,
    cutover: readCutover(db, config, liveLeveled, opts) };
}
