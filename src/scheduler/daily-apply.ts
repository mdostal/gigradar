import { Cron } from "croner";
import type { Browser, BrowserContext } from "playwright";
import { drainApplyQueue, type ApplyLoopOptions } from "../lib/apply/apply-loop.js";
import { createPlaywrightActuator, type PageLike } from "../lib/apply/engine/playwright-actuator.js";
import { createResumeFileResolver } from "../lib/documents/resume-temp-file.js";
import { raiseIssue } from "../lib/notify/issues.js";
import { getDb, listApplyQueue } from "../lib/store/index.js";
import type { Config } from "../lib/types.js";

interface DailyApplyOptions extends Pick<ApplyLoopOptions, "db" | "now" | "settle"> {
  config: () => Config;
  timezone: string;
  openActuator?: ApplyLoopOptions["openActuator"];
}

export async function runDailyApply(options: DailyApplyOptions): Promise<void> {
  const now = options.now ?? (() => new Date().toISOString());
  const startedAt = now();
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: options.timezone, dateStyle: "short" }).format(new Date(startedAt));
  const db = options.db ?? getDb();
  // The durable claim prevents another scheduler process or a restart
  // from draining the same local date again.
  const claim = db.prepare("INSERT OR IGNORE INTO scheduled_apply_runs (local_day) VALUES (?)").run(day);
  if (claim.changes === 0) return;

  const waiting = () => listApplyQueue({ state: ["queued", "deferred", "running"] }, { db });
  const initial = waiting();
  const platformSizes = new Map<string, number>();
  for (const item of initial) platformSizes.set(item.platform, (platformSizes.get(item.platform) ?? 0) + 1);

  const midnight = new Cron("0 0 * * *", { timezone: options.timezone, paused: true });
  const policyRetryAt = () => midnight.nextRun(new Date(now()))!.toISOString();
  let browser: Browser | undefined;
  let context: Promise<BrowserContext> | undefined;
  const fileResolver = createResumeFileResolver({ getConfig: options.config });
  const openActuator: ApplyLoopOptions["openActuator"] = options.openActuator ?? (async () => {
    context ??= (async () => {
      const { chromium } = await import("playwright");
      browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] });
      return browser.newContext();
    })();
    const page = await (await context).newPage();
    return createPlaywrightActuator(page as unknown as PageLike, { resolveFile: fileResolver.resolveFile });
  });

  const summary = { submitted: 0, needsAnswer: 0, needsHuman: 0, deferred: 0 };
  let stopped: "kill-switch" | "error" | undefined;
  try {
    if (options.config().autoFire?.killSwitch) stopped = "kill-switch";
    for (const [platform, max] of platformSizes) {
      if (stopped) break;
      const outcome = await drainApplyQueue({
        db, now, platform, max, openActuator, policyRetryAt, config: options.config, settle: options.settle,
        lane: `scheduled-${process.pid}-${day}`,
        onStep: ({ result, ignored }) => {
          if (ignored) return;
          if (result.status === "submitted") summary.submitted++;
          else if (result.status === "needs-answer") summary.needsAnswer++;
          else if (result.status === "needs-human") summary.needsHuman++;
        },
      });
      if (outcome.stopped.reason === "kill-switch" || options.config().autoFire?.killSwitch) stopped = "kill-switch";
    }
  } catch (error) {
    stopped = "error";
    throw error;
  } finally {
    midnight.stop();
    fileResolver.dispose();
    await browser?.close().catch(() => undefined);
    const startingIds = new Set(initial.map(({ id }) => id));
    summary.deferred = waiting().filter(({ id }) => startingIds.has(id)).length;
    const message = `Submitted: ${summary.submitted}. Needs answer: ${summary.needsAnswer}. Needs human: ${summary.needsHuman}. Deferred: ${summary.deferred}.`;
    await raiseIssue({
      severity: stopped === "error" ? "error" : "warning",
      source: `scheduled-apply:${day}`,
      title: "Daily apply queue summary",
      message: stopped ? `${message} Stopped by ${stopped === "error" ? "an error" : "the kill switch"}.` : message,
      context: { ...summary, stopped },
    }, { db, now: now() });
  }
}
