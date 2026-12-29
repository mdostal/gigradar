import { sweepPlatforms } from "./daily-platforms.js";
// The scheduler's once-a-day mail sweep (#294): every connected mailbox is
// read once per local day, whether or not a scan is scheduled, so replies
// and outcomes keep arriving and a mailbox whose grant has expired is
// noticed the day it happens. A mailbox that needs sign-in gets its own
// issue; a later read that works resolves it (see sweepMailbox()).
import { isMailboxSource, MAILBOX_ISSUE_SOURCE, sweepMailbox, type MailboxSweepResult } from "../lib/inbox/mailboxes.js";
import { raiseIssue } from "../lib/notify/issues.js";
import type { DbOption } from "../lib/store/gigs.js";
import { claimMailSweepDay } from "../lib/store/mailbox-runs.js";
import { withWorkInProgress } from "../lib/store/work-in-progress.js";
import type { Config, SourceConfig } from "../lib/types.js";

export interface DailyMailSweepOptions extends DbOption {
  /** The resolved config (the scheduler's own `loadConfig()`): a mailbox needs its credentials. */
  config: Config;
  timezone: string;
  now?: string;
  sweepMailboxFn?: typeof sweepMailbox;
}

export interface DailyMailSummary {
  day: string;
  /** Source ids, by how the read went. */
  read: string[];
  needsSignIn: string[];
  failed: string[];
}

function signInIssue(source: SourceConfig, result: MailboxSweepResult) {
  const name = result.mailbox ?? source.id;
  const how = source.kind === "imap-mailbox"
    ? "Create a new app password, set it for this mailbox in Config, and press Verify."
    : "Open Config and connect this mailbox to Google again.";
  return {
    severity: "warning" as const,
    source: MAILBOX_ISSUE_SOURCE,
    title: `Mailbox needs sign-in: ${name}`,
    message: `gigradar can no longer read ${name}, so replies and outcomes sent there are not seen. ${how}`,
    context: { sourceId: source.id, kind: source.kind, url: "/" },
  };
}

/**
 * Reads every enabled mailbox once per local day; a second call the same
 * day does nothing and returns undefined, as does a config with no enabled
 * mailbox. One mailbox failing never stops the others.
 */
export async function runDailyMailSweep(options: DailyMailSweepOptions): Promise<DailyMailSummary | undefined> {
  const now = new Date(options.now ?? Date.now());
  const mailboxes = options.config.sources.filter((s) => s.enabled && isMailboxSource(s));
  if (mailboxes.length === 0) return undefined;
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: options.timezone, dateStyle: "short" }).format(now);
  if (!claimMailSweepDay(day, { db: options.db })) return undefined;

  const summary: DailyMailSummary = { day, read: [], needsSignIn: [], failed: [] };
  const swept = new Set<string>();
  for (const source of mailboxes) {
    const result = await (options.sweepMailboxFn ?? sweepMailbox)(source, swept, { db: options.db, now: now.getTime() });
    if (result.outcome === "ok") summary.read.push(source.id);
    else if (result.outcome === "failed") summary.failed.push(source.id);
    else {
      summary.needsSignIn.push(source.id);
      await raiseIssue(signInIssue(source, result), { db: options.db, now: now.toISOString() });
    }
  }
  return summary;
}

/** Portal-only owners also get the daily job. Both branches settle before the cron lock releases. */
export async function runDailyInboxes(options: DailyMailSweepOptions) {
  // Marked as work in progress so an update waits for the sweep to end (#667).
  const [mail, portals] = await withWorkInProgress(
    "mail-sweep",
    () => Promise.allSettled([runDailyMailSweep(options), sweepPlatforms(options)]),
    { db: options.db },
  );
  if (mail.status === "rejected") throw mail.reason;
  if (portals.status === "rejected") throw new Error("Daily platform sweep unavailable");
  return portals.value;
}
