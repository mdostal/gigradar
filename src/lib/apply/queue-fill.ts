// Fills the apply queue with open gigs from the owner's priority levels
// (Config.apply.queueFill), after each scan or on request. It only queues:
// nothing is researched, reserved or sent here, and caps and the submit
// policy still decide every send. A result holds counts, titles and reasons,
// never a pay figure.
import { listIssues, raiseIssue, resolveIssue } from "../notify/issues.js";
import { effectiveAnnualPostedPay } from "../matching/posted-pay.js";
import { compareApplyRankKeys, listApplyQueue, reviveEvictedApplyItems } from "../store/apply-queue.js";
import { getDb, withRolledBackSavepoint, withTransaction } from "../store/db.js";
import { getDraft } from "../store/drafts.js";
import { getGig, listGigs, type DbOption } from "../store/gigs.js";
import type { StoredGig } from "../store/types.js";
import type { Config } from "../types.js";
import { enqueueGigForApply } from "./apply-loop.js";
import { findDuplicateApplication } from "./dedupe.js";
import { queueEvictionReason, RED_EVICTION, refreshStoredMatch } from "./pacing.js";
import { buildRankKey, levelPosition, PAY_NOT_POSTED } from "./queue-ranking.js";

/**
 * Why an open gig was not added. `check-failed` covers what the other reasons
 * do not: no group's needs let it through, pay below a private floor, a fit
 * score cleanup would evict, or a draft the owner rejected.
 */
export type LeftOutReason = "limit" | "no-position" | "level-not-chosen" | "red-title"
  | "already-applied" | "already-queued" | "check-failed";

export interface QueueFillResult {
  dryRun: boolean;
  /** Rows added or brought back, per level id or "pay-not-posted". */
  added: Record<string, number>;
  /** With `added` this accounts for every open gig. */
  leftOut: Record<LeftOutReason, number>;
  /** The best paid gigs left out for `limit`, `level-not-chosen`, `red-title` or `no-position`, at most ten. */
  topLeftOut: { gigKey: string; title: string; company: string | null; reason: LeftOutReason }[];
}

export type StoredQueueFill = QueueFillResult & { ranAt: string };

export const QUEUE_FILL_ISSUE = "queue-fill";
const DEFAULT_PER_RUN = 20;
const TOP_LEFT_OUT = 10;
/** Reasons the owner can act on by raising the limit or changing a level or word list. */
const NAMED: readonly LeftOutReason[] = ["limit", "level-not-chosen", "red-title", "no-position"];

/** One open gig. `reason` is null while it may still be added. */
interface Judged {
  gig: StoredGig;
  place: string;
  /** Empty for a gig that is left out. */
  rankKey: readonly number[];
  reason: LeftOutReason | null;
  revive: boolean;
}

/**
 * Adds open, available gigs in the chosen levels to the apply queue, in the
 * order the queue hands them out, up to `perRun`. A gig left out by the limit
 * gets its turn in a later fill. A dry run counts the same and writes nothing.
 * `queueFill.enabled` is for the caller to check. `config` must hold every
 * source, because a source decides a gig's groups.
 */
export function fillApplyQueue(config: Config, opts: DbOption & { dryRun?: boolean; now?: string } = {}): QueueFillResult {
  const db = opts.db ?? getDb();
  const now = new Date(opts.now ?? Date.now()).toISOString();
  const dryRun = opts.dryRun ?? false;
  const dailyTarget = config.apply?.pacing?.dailyTarget;
  const perRun = config.apply?.queueFill?.perRun ?? (dailyTarget ? 2 * dailyTarget : DEFAULT_PER_RUN);

  // Judging refreshes stored matches and tries out revivals, as cleanup does. None of that is kept.
  const judged = withTransaction(db, () => withRolledBackSavepoint(db, () => judge(config, db, now)));
  // Each check reads every application, so they run without the write lock: other programs must not wait for them.
  for (const entry of judged) if (!entry.reason && isApplied(entry.gig, db, now)) entry.reason = "already-applied";

  const wanted = judged.filter((entry) => !entry.reason).sort((a, b) => compareApplyRankKeys(a.rankKey, b.rankKey));
  for (const entry of wanted.slice(perRun)) entry.reason = "limit";
  const chosen = wanted.slice(0, perRun);
  const topLeftOut = nameTopLeftOut(judged, db, now);
  if (dryRun) return { dryRun, ...count(judged), topLeftOut };

  return withTransaction(db, () => {
    const revived = new Set(reviveEvictedApplyItems(config, { db, now, gigKeys: new Set(chosen.filter((entry) => entry.revive).map(({ gig }) => gig.key)) })
      .map((row) => row.gigKey));
    for (const entry of chosen) {
      // Another program may have changed the gig or its rows since it was judged.
      const gig = getGig(entry.gig.key, { db });
      if (gig?.status !== "new") entry.reason = "check-failed";
      else if (entry.revive) entry.reason = revived.has(gig.key) ? null : "already-queued";
      else {
        refreshStoredMatch(gig, config, db);
        const { created } = enqueueGigForApply(gig.key, { db, now, config, allowDeferredOnCap: true });
        if (!created) entry.reason = "already-queued";
      }
    }
    const result = { dryRun, ...count(judged), topLeftOut };
    db.prepare("INSERT INTO queue_fill_runs (ran_at, result_json) VALUES (?, ?)").run(now, JSON.stringify(result));
    // A fill works again, so an earlier report that it could not is out of date.
    for (const issue of listIssues({ open: true }, { db })) {
      if (issue.source === QUEUE_FILL_ISSUE) resolveIssue(issue.id, { db, now });
    }
    return result;
  });
}

function count(judged: Judged[]): Pick<QueueFillResult, "added" | "leftOut"> {
  const added: QueueFillResult["added"] = {};
  const leftOut: QueueFillResult["leftOut"] = {
    limit: 0, "no-position": 0, "level-not-chosen": 0, "red-title": 0, "already-applied": 0, "already-queued": 0, "check-failed": 0,
  };
  for (const { reason, place } of judged) {
    if (reason) leftOut[reason]++;
    else added[place] = (added[place] ?? 0) + 1;
  }
  return { added, leftOut };
}

type Db = NonNullable<DbOption["db"]>;

/** Every reason but `limit` and an application on record. */
function judge(config: Config, db: Db, now: string): Judged[] {
  const { levels, includePayNotPosted = true } = config.apply?.queueFill ?? {};
  const buildKey = buildRankKey(config, { db, now });
  const queued = new Set(listApplyQueue({}, { db }).map((row) => row.gigKey));
  const revivable = new Set(reviveEvictedApplyItems(config, { db, now }).map((row) => row.gigKey));

  return listGigs({ status: "new", unavailable: false }, { db }).map((stored) => {
    // The current criteria decide, not the tier and band of the last scan that saw the gig.
    const gig = refreshStoredMatch(stored, config, db);
    const { slot, levelId } = levelPosition(gig, config);
    const draft = getDraft(gig.key, { db });
    const revive = revivable.has(gig.key);

    // The first reason that holds counts.
    const findReason = (): LeftOutReason | null => {
      if (queued.has(gig.key) && !revive) return "already-queued";
      if (draft?.status === "submitting" || draft?.status === "submitted") return "already-applied";
      if (slot === "none") return "no-position";
      if (levelId ? levels && !levels.includes(levelId) : !includePayNotPosted) return "level-not-chosen";
      if (!revive) { // reviveEvictedApplyItems() has its own checks
        if (draft?.status === "rejected") return "check-failed";
        // An empty list means every group's needs turned it down. A level set by hand is the owner's own decision.
        if (gig.matchedGroupIds?.length === 0 && gig.priorityLevelSource !== "manual") return "check-failed";
        const eviction = queueEvictionReason(gig, { createdAt: now, hasDraft: draft !== undefined }, config, Date.parse(now));
        if (eviction) return eviction === RED_EVICTION ? "red-title" : "check-failed";
      }
      return null;
    };
    const reason = findReason();
    const meta = { payTop: effectiveAnnualPostedPay(gig), hasDraft: draft !== undefined, createdAt: now };
    return { gig, place: levelId ?? PAY_NOT_POSTED, rankKey: reason ? [] : buildKey(gig.key, false, meta), reason, revive };
  });
}

const isApplied = (gig: StoredGig, db: Db, now: string) =>
  findDuplicateApplication({ gigKey: gig.key, company: gig.company, role: gig.title }, { db, now }) !== null;

/** Best paid first. A gig that turns out to be applied to is no missed chance: it is counted as that instead. */
function nameTopLeftOut(judged: Judged[], db: Db, now: string): QueueFillResult["topLeftOut"] {
  const named: QueueFillResult["topLeftOut"] = [];
  const byPay = judged.filter(({ reason }) => reason && NAMED.includes(reason))
    .map((entry) => ({ entry, pay: effectiveAnnualPostedPay(entry.gig) ?? 0 }))
    .sort((a, b) => b.pay - a.pay);
  for (const { entry } of byPay) {
    if (named.length === TOP_LEFT_OUT) break;
    const { gig, reason } = entry;
    if (reason !== "limit" && isApplied(gig, db, now)) entry.reason = "already-applied";
    else named.push({ gigKey: gig.key, title: gig.title, company: gig.company ?? null, reason: reason! });
  }
  return named;
}

/** The last real fill, or null when none has run on this store. */
export function lastQueueFill(opts: DbOption = {}): StoredQueueFill | null {
  const row = (opts.db ?? getDb()).prepare("SELECT ran_at, result_json FROM queue_fill_runs ORDER BY id DESC LIMIT 1").get();
  return row ? { ranAt: String(row.ran_at), ...(JSON.parse(String(row.result_json)) as QueueFillResult) } : null;
}

/**
 * The scan's fill: does nothing unless `queueFill.enabled`. A failure leaves
 * the queue as it was, raises one issue and never throws.
 */
export function fillAfterScan(config: Config, opts: DbOption & { now?: string } = {}): void {
  if (!config.apply?.queueFill?.enabled) return;
  try {
    const started = performance.now();
    const { added, leftOut } = fillApplyQueue(config, opts);
    // stderr: an MCP server's stdout carries only its protocol.
    console.error(`gigradar: queue fill added ${JSON.stringify(added)}, left out ${JSON.stringify(leftOut)}, in ${Math.round(performance.now() - started)} ms.`);
  } catch (e) {
    // The error text can quote stored rows, so only its kind is logged.
    console.error(`gigradar: the apply queue could not be filled after the scan (${e instanceof Error ? e.name : "unknown error"}).`);
    void raiseIssue({
      severity: "warning", source: QUEUE_FILL_ISSUE, title: "Apply queue could not be filled",
      message: "The scan is complete, but no gigs were added to the apply queue. The next scan tries again.",
    }, opts).catch(() => console.error("gigradar: could not report the queue fill failure."));
  }
}
