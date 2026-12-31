import { Cron } from "croner";
import type { Browser, BrowserContext } from "playwright";
import { drainApplyQueue, type ApplyLoopOptions } from "../lib/apply/apply-loop.js";
import { createPlaywrightActuator, type PageLike } from "../lib/apply/engine/playwright-actuator.js";
import {
  computeSlotBudget,
  rescoreAndPruneApplyQueue,
  resolveApplyPacing,
  resolveApplyRanking,
  resolveSlotIndex,
} from "../lib/apply/pacing.js";
import { raiseIssue } from "../lib/notify/issues.js";
import { reconcileApplyQueue, remainingToday } from "../lib/apply/queue.js";
import { compareApplyRankKeys, getDb, listApplyQueue, peekNextApplyItem } from "../lib/store/index.js";
import { closedGigReason } from "../lib/store/apply-reservations.js";
import type { Config } from "../lib/types.js";

export interface DailyApplyOptions extends Pick<ApplyLoopOptions, "db" | "now" | "settle"> {
  config: () => Config;
  timezone: string;
  openActuator?: ApplyLoopOptions["openActuator"];
  /**
   * When true, paces each platform to its current daily slot budget
   * (`computeSlotBudget`) and claims a per-slot durable key
   * (`YYYY-MM-DD#slot-N`) so multiple daily runs execute cleanly.
   */
  paced?: boolean;
  /** Optional explicit 1-based daily slot index (`1..runsPerDay`) when `paced` is true. */
  slotIndex?: number;
  /** Optional custom durable claim key (defaults to `day` or `${day}#slot-${slotIndex}`). */
  slotKey?: string;
}

export async function runDailyApply(options: DailyApplyOptions): Promise<void> {
  const now = options.now ?? (() => new Date().toISOString());
  const startedAt = now();
  const initialConfig = options.config();
  const pacing = resolveApplyPacing(initialConfig);
  const ranking = resolveApplyRanking(initialConfig);
  const isPaced = options.paced === true;
  const slotIndex = isPaced
    ? Math.min(pacing.runsPerDay, Math.max(1, Math.floor(options.slotIndex ?? resolveSlotIndex(startedAt, options.timezone, pacing))))
    : undefined;

  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: options.timezone, dateStyle: "short" }).format(new Date(startedAt));
  const claimKey = options.slotKey ?? (isPaced ? `${day}#slot-${slotIndex}` : day);
  const db = options.db ?? getDb();
  // The durable claim prevents another scheduler process or a restart
  // from draining the same local date (or paced slot) again.
  const claim = db.prepare("INSERT OR IGNORE INTO scheduled_apply_runs (local_day) VALUES (?)").run(claimKey);
  if (claim.changes === 0) return;

  const killSwitchedAtStart = initialConfig.autoFire?.killSwitch === true;
  let evictedCount = 0;
  let revivedCount = 0;
  // Rescoring and eviction come with pacing or ranking: a plain daily drain
  // with neither configured leaves the queue as it is.
  const pruneBeforeApply = isPaced || initialConfig.apply?.ranking !== undefined;
  if (!killSwitchedAtStart && pruneBeforeApply && ranking.rescoreBeforeApply) {
    const rescored = rescoreAndPruneApplyQueue(initialConfig, { db, now: startedAt });
    evictedCount = rescored.evicted.length;
    revivedCount = rescored.revived;
  }

  const waiting = () => listApplyQueue({ state: ["queued", "deferred", "running"] }, { db });
  const initial = waiting();
  const platformSizes = new Map<string, number>();
  for (const item of initial) platformSizes.set(item.platform, (platformSizes.get(item.platform) ?? 0) + 1);

  const midnight = new Cron("0 0 * * *", { timezone: options.timezone, paused: true });
  const policyRetryAt = () => midnight.nextRun(new Date(now()))!.toISOString();
  let browser: Browser | undefined;
  let context: Promise<BrowserContext> | undefined;
  const openActuator: ApplyLoopOptions["openActuator"] = options.openActuator ?? (async () => {
    context ??= (async () => {
      const { chromium } = await import("playwright");
      browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] });
      return browser.newContext();
    })();
    const page = await (await context).newPage();
    return createPlaywrightActuator(page as unknown as PageLike);
  });

  const summary = { submitted: 0, needsAnswer: 0, needsHuman: 0, deferred: 0, closed: 0, evicted: evictedCount, revived: revivedCount };
  let stopped: "kill-switch" | "error" | undefined;
  try {
    if (killSwitchedAtStart || options.config().autoFire?.killSwitch) stopped = "kill-switch";
    if (!stopped) reconcileApplyQueue(initialConfig, { db, now: startedAt });

    // Freeze each allowance once. Recomputing a non-carryover slot after
    // each send would grant the same slot's quota over and over.
    const budgets = new Map<string, number>();
    for (const platform of platformSizes.keys()) {
      if (stopped) break;
      const allowance = isPaced
        ? computeSlotBudget({ platform, config: initialConfig, now: startedAt, timezone: options.timezone, slotIndex }, { db }).slotBudget
        : remainingToday(platform, initialConfig, { db, now: startedAt });
      budgets.set(platform, allowance ?? Infinity);
    }

    while (!stopped) {
      const config = options.config();
      if (config.autoFire?.killSwitch) {
        stopped = "kill-switch";
        break;
      }
      const at = now();
      let best: ReturnType<typeof peekNextApplyItem> = null;
      for (const [platform, left] of budgets) {
        if (left <= 0 || !platformSizes.get(platform)) continue;
        const head = peekNextApplyItem({ platform, config, now: at }, { db });
        if (head && (!best || compareApplyRankKeys(head.rankKey, best.rankKey) < 0)) best = head;
      }
      if (!best) break;
      const platform = best.item.platform;
      const outcome = await drainApplyQueue({
        db,
        now,
        platform,
        max: 1,
        maxSubmitted: 1,
        openActuator,
        policyRetryAt,
        config: options.config,
        settle: options.settle,
        lane: `scheduled-${process.pid}-${claimKey}`,
        onStep: ({ result, ignored }) => {
          if (ignored) return;
          if (result.status === "submitted") {
            summary.submitted++;
            budgets.set(platform, budgets.get(platform)! - 1);
          } else if (result.status === "needs-answer") summary.needsAnswer++;
          else if (result.status === "needs-human") summary.needsHuman++;
        },
      });
      // A lost race, cap or rate limit must not spin on the same head.
      if (!outcome.steps.length || outcome.stopped.reason === "rate-limited") budgets.delete(platform);
      else platformSizes.set(platform, platformSizes.get(platform)! - 1);
      if (outcome.stopped.reason === "kill-switch" || options.config().autoFire?.killSwitch) stopped = "kill-switch";
    }
  } catch (error) {
    stopped = "error";
    throw error;
  } finally {
    midnight.stop();
    await browser?.close().catch(() => undefined);
    const startingIds = new Set(initial.map(({ id }) => id));
    const left = waiting().filter(({ id }) => startingIds.has(id));
    summary.closed = left.filter((item) => !item.needsCheck && closedGigReason(db, item.gigKey)).length;
    summary.deferred = left.length - summary.closed;
    const slotSuffix = isPaced ? ` Slot ${slotIndex}/${pacing.runsPerDay}.` : "";
    const closedSuffix = summary.closed > 0 ? ` Closed: ${summary.closed}.` : "";
    const evictedSuffix = summary.evicted > 0 ? ` Evicted: ${summary.evicted}.` : "";
    const revivedSuffix = summary.revived > 0 ? ` Back in the queue: ${summary.revived}.` : "";
    const message = `Submitted: ${summary.submitted}. Needs answer: ${summary.needsAnswer}. Needs human: ${summary.needsHuman}. Deferred: ${summary.deferred}.${closedSuffix}${evictedSuffix}${revivedSuffix}${slotSuffix}`;
    await raiseIssue({
      severity: stopped === "error" ? "error" : "warning",
      source: `scheduled-apply:${claimKey}`,
      title: "Daily apply queue summary",
      message: stopped ? `${message} Stopped by ${stopped === "error" ? "an error" : "the kill switch"}.` : message,
      context: { ...summary, ...(isPaced ? { paced: true, slotIndex, runsPerDay: pacing.runsPerDay } : {}), stopped },
      notify: stopped === "error"
        ? { kind: "problem", key: "scheduled-apply:error", title: "An apply run stopped on an error", body: "" }
        : summary.submitted > 0 && {
          kind: "activity", key: `scheduled-apply:${claimKey}`, page: "/applied", action: "Open applied", body: "",
          title: `${summary.submitted} ${summary.submitted === 1 ? "application" : "applications"} sent`,
        },
    }, { db, now: now() });
  }
}
