// #670: a board found signed out is reported to the owner once, not on every
// paced slot. Derived from the browser reports, no state of its own: a board
// is signed out from its first sign-in block after the last report that proves
// a session (a form opened, filled or asking questions, or an explicit
// signed-in check), until the next such report or until the stretch lapses.
//
// Reports are appended and never rewritten, so whether one report opened a
// stretch is decided from the rows received before it (rowid order). A retry
// of the same report ID therefore answers the same way, and a block that
// arrives late cannot take over a stretch another report already opened.
import { getDb } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";

/** Report statuses that show the board was signed in when observed. */
export const SIGNED_IN_STATUSES = ["started", "filled", "needs-answer", "signed-in"] as const;

/** After this long a stretch lapses: the board leaves the skip list and the next sign-in block asks the owner again. */
export const SIGNED_OUT_RECHECK_MS = 24 * 3_600_000;

export interface SignedOutBoard {
  platform: string;
  /** When the report that opened this stretch was observed. */
  since: string;
  /** The report that opened it: the one that asked the owner. */
  reportId: string;
}

type Db = NonNullable<DbOption["db"]>;
const IN = SIGNED_IN_STATUSES.map(() => "?").join(",");

/**
 * The stretch open on `platform` among the rows received before `beforeRowid`
 * (all rows when omitted), as of `now`. A block and a clearing report observed
 * at the same instant are ordered by arrival.
 */
function openStretch(db: Db, platform: string, now: string, beforeRowid?: number): SignedOutBoard | null {
  const limit = beforeRowid ?? Number.MAX_SAFE_INTEGER;
  const cleared = db.prepare(`
    SELECT observed_at, rowid AS seq FROM apply_browser_reports
    WHERE platform = ? AND status IN (${IN}) AND rowid < ?
    ORDER BY observed_at DESC, rowid DESC LIMIT 1
  `).get(platform, ...SIGNED_IN_STATUSES, limit) as { observed_at: string; seq: number } | undefined;
  const blocks = db.prepare(`
    SELECT report_id, observed_at FROM apply_browser_reports
    WHERE platform = ? AND status = 'blocked' AND reason = 'sign-in' AND rowid < ?
      AND (observed_at > ? OR (observed_at = ? AND rowid > ?))
    ORDER BY rowid
  `).all(platform, limit, cleared?.observed_at ?? "", cleared?.observed_at ?? "", cleared?.seq ?? 0) as
    { report_id: string; observed_at: string }[];
  let open: SignedOutBoard | null = null;
  for (const block of blocks) {
    // A block seen after the open stretch lapsed opens a new one.
    if (!open || Date.parse(block.observed_at) >= Date.parse(open.since) + SIGNED_OUT_RECHECK_MS) {
      open = { platform, since: block.observed_at, reportId: block.report_id };
    }
  }
  if (open && Date.parse(now) >= Date.parse(open.since) + SIGNED_OUT_RECHECK_MS) return null;
  return open;
}

/** The platform's open signed-out stretch, or null while it is signed in (or never reported otherwise). */
export function signedOutBoard(platform: string, opts: DbOption & { now?: string } = {}): SignedOutBoard | null {
  return openStretch(opts.db ?? getDb(), platform, opts.now ?? new Date().toISOString());
}

/** Every platform signed out right now, by platform. */
export function signedOutBoards(opts: DbOption & { now?: string } = {}): Map<string, SignedOutBoard> {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  const platforms = db.prepare("SELECT DISTINCT platform FROM apply_browser_reports WHERE status = 'blocked' AND reason = 'sign-in'")
    .all() as { platform: string }[];
  const boards = new Map<string, SignedOutBoard>();
  for (const { platform } of platforms) {
    const board = openStretch(db, platform, now);
    if (board) boards.set(platform, board);
  }
  return boards;
}

/**
 * Where a stored sign-in block stands: `opened` when it opened its stretch
 * (the owner is asked), `repeat` when a stretch received earlier already
 * covered it, null when it was observed before the board was last seen
 * signed in. Fixed once the report is stored.
 */
export function signInReportStanding(reportId: string, opts: DbOption = {}): { since: string; alreadyReported: boolean } | null {
  const db = opts.db ?? getDb();
  const row = db.prepare(`SELECT rowid AS seq, platform, observed_at FROM apply_browser_reports
    WHERE report_id = ? AND status = 'blocked' AND reason = 'sign-in'`).get(reportId) as
    { seq: number; platform: string; observed_at: string } | undefined;
  if (!row) return null;
  // Rows received up to and including this one, as of when it was observed.
  const withIt = openStretch(db, row.platform, row.observed_at, row.seq + 1);
  if (!withIt) return null;
  if (withIt.reportId === reportId) return { since: withIt.since, alreadyReported: false };
  return { since: withIt.since, alreadyReported: true };
}

/**
 * True when a stored sign-in block asked the owner: it opened its stretch.
 * Repeats and blocks seen before the board was signed in again ask nobody.
 */
export function signInAsksOwner(reportId: string, opts: DbOption = {}): boolean {
  const standing = signInReportStanding(reportId, opts);
  return !!standing && !standing.alreadyReported;
}

/** The report behind a gig's sign-in block observed at `observedAt`, if any. */
export function signInReportFor(gigKey: string, observedAt: string, opts: DbOption = {}): string | null {
  const db = opts.db ?? getDb();
  const row = db.prepare(`SELECT report_id FROM apply_browser_reports
    WHERE gig_key = ? AND observed_at = ? AND status = 'blocked' AND reason = 'sign-in' ORDER BY rowid LIMIT 1`)
    .get(gigKey, observedAt) as { report_id: string } | undefined;
  return row?.report_id ?? null;
}
