import { listNetworkingOpportunities } from "./networking.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";
import type { WeeklyReview } from "../accounts/weekly-review.js";

export const REVIEW_ACTION_STATUSES = ["open", "done", "dismissed"] as const;
export type ReviewActionStatus = typeof REVIEW_ACTION_STATUSES[number];

export interface ReviewAction {
  id: string;
  accountId: string;
  title: string;
  url: string;
  proposedText: string;
  prep: string;
  rank: number;
  introId?: number;
  introAction?: string;
}

export function hasWeeklyReview(slot: string, opts: DbOption = {}) {
  return Boolean((opts.db ?? getDb()).prepare("SELECT 1 FROM weekly_reviews WHERE slot = ?").get(slot));
}

export function saveWeeklyReview(review: WeeklyReview, actions: ReviewAction[], opts: DbOption = {}) {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    if (hasWeeklyReview(review.slot, { db })) return false;
    const insert = db.prepare("INSERT OR IGNORE INTO weekly_review_actions VALUES (?, ?, 'open', ?)");
    const lookup = db.prepare("SELECT status FROM weekly_review_actions WHERE id = ?");
    const active = new Set<string>();
    for (const action of actions) {
      insert.run(action.id, review.takenAt, JSON.stringify(action));
      if (lookup.get(action.id)?.status === "open") active.add(action.id);
    }
    for (const account of review.accounts) {
      account.suggestions = account.suggestions.filter(({ id }) => active.has(id));
    }
    db.prepare("INSERT INTO weekly_reviews VALUES (?, ?, ?)")
      .run(review.slot, review.takenAt, JSON.stringify(review));
    return true;
  });
}

// Keep the saved report intact, but retire superseded asks on read.
function currentAction(opts: DbOption) {
  let intros: ReturnType<typeof listNetworkingOpportunities> | undefined;
  return (action: ReviewAction) => {
    if (!action.introId) return true;
    intros ??= listNetworkingOpportunities(opts);
    const intro = intros.find(item => item.id === action.introId);
    return intro?.status === "open" && intro.reconciliation?.action === action.introAction;
  };
}

export function getWeeklyReview(slot?: string, opts: DbOption = {}) {
  const db = opts.db ?? getDb();
  const current = currentAction(opts);
  const history = db.prepare("SELECT slot, taken_at AS takenAt FROM weekly_reviews ORDER BY slot DESC")
    .all() as { slot: string; takenAt: string }[];
  const selected = slot ?? history[0]?.slot;
  const row = selected && db.prepare("SELECT review FROM weekly_reviews WHERE slot = ?").get(selected);
  const review = row ? JSON.parse(String(row.review)) as WeeklyReview : null;
  const lookup = db.prepare("SELECT status FROM weekly_review_actions WHERE id = ?");
  return {
    history,
    review: review && {
      ...review,
      accounts: review.accounts.map((account) => ({
        ...account,
        suggestions: account.suggestions.filter(current).map((action) => ({
          ...action,
          status: lookup.get(action.id)?.status as ReviewActionStatus,
        })),
      })),
    },
  };
}

export function listOpenReviewActions(opts: DbOption = {}) {
  return (opts.db ?? getDb()).prepare(
    "SELECT action, created_at FROM weekly_review_actions WHERE status = 'open' ORDER BY created_at DESC, id",
  ).all().map((row) => ({
    ...JSON.parse(String(row.action)) as ReviewAction,
    createdAt: String(row.created_at),
    status: "open" as const,
  })).filter(currentAction(opts)).sort((a, b) => a.rank - b.rank);
}

export function setReviewActionStatus(id: string, status: ReviewActionStatus, opts: DbOption = {}) {
  const result = (opts.db ?? getDb()).prepare("UPDATE weekly_review_actions SET status = ? WHERE id = ?").run(status, id);
  if (!result.changes) throw new Error("Unknown weekly review action.");
  return { id, status };
}
