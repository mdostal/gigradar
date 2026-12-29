// #670: a board found signed out is reported to the owner once, not on every
// paced slot. Derived from the browser reports, no state of its own: a board
// is signed out from its first sign-in block after the last report that proves
// a session (a form opened, filled or asking questions, or an explicit
// signed-in check), until the next such report.
import { getDb, type DbOption } from "../store/index.js";

/** Report statuses that show the board was signed in when observed. */
export const SIGNED_IN_STATUSES = ["started", "filled", "needs-answer", "signed-in"] as const;

export interface SignedOutBoard {
  platform: string;
  /** When the first sign-in block of this stretch was observed. */
  since: string;
  /** The report that first said so: the one that asked the owner. */
  reportId: string;
}

const IN = SIGNED_IN_STATUSES.map(() => "?").join(",");

/** The platform's open signed-out stretch, or null while it is signed in (or never reported otherwise). */
export function signedOutBoard(platform: string, opts: DbOption = {}): SignedOutBoard | null {
  const db = opts.db ?? getDb();
  const cleared = db.prepare(`SELECT MAX(observed_at) AS at FROM apply_browser_reports WHERE platform = ? AND status IN (${IN})`)
    .get(platform, ...SIGNED_IN_STATUSES) as { at: string | null };
  // A block observed at the same instant as the clearing report counts as later: an opened form that then asked to sign in.
  const first = db.prepare(`
    SELECT report_id, observed_at FROM apply_browser_reports
    WHERE platform = ? AND status = 'blocked' AND reason = 'sign-in' AND observed_at >= ?
    ORDER BY observed_at, rowid LIMIT 1
  `).get(platform, cleared.at ?? "") as { report_id: string; observed_at: string } | undefined;
  return first ? { platform, since: first.observed_at, reportId: first.report_id } : null;
}

/** Every platform signed out right now, by platform. */
export function signedOutBoards(opts: DbOption = {}): Map<string, SignedOutBoard> {
  const db = opts.db ?? getDb();
  const platforms = db.prepare("SELECT DISTINCT platform FROM apply_browser_reports WHERE status = 'blocked' AND reason = 'sign-in'")
    .all() as { platform: string }[];
  const boards = new Map<string, SignedOutBoard>();
  for (const { platform } of platforms) {
    const board = signedOutBoard(platform, { db });
    if (board) boards.set(platform, board);
  }
  return boards;
}
