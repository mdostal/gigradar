import { TrackerCountGap, TrackerParseFailed } from "./count-gap.js";
// Rows read by any signed-in browser, run through the same reconciler as
// a tracker's own fetch (#302). A board that blocks an automated browser
// still has an owner who can open its applications page: an agent's
// browser (or the owner's) evaluates the tracker's `extractorScript`
// there, or saves the page, and hands the result here.
//
// Needs no config and no session, so nothing here can touch a secret, and
// it opens no network connection.
import { registerAllTrackers } from "./register-all.js";
import { MAX_IMPORT_ROWS, parseTrackerRows } from "./extract.js";
import { applyTrackerRows, recordParseFailedTrackerRun, recordPartialTrackerRun, reconcileTrackerThreads, type ReconcileOptions, type TrackerSyncResult } from "./reconcile.js";
import { parseTrackerThreads } from "./threads.js";
import { getTracker, listTrackers, type TrackerRow } from "./tracker.js";

export interface TrackerImportInput {
  /** Rows as the tracker's page-side extractor returned them. */
  rows?: unknown;
  /** Or a saved copy of one applications page, parsed by the tracker. */
  html?: string;
  /** When the page was read (ISO). Defaults to now. Dates the snapshot and the stage changes learned from it. */
  takenAt?: string;
  /** Which of the board's lists the page is (a LinkedIn tab), for rows that do not say. A row that names its list keeps it. */
  list?: string;
  reportedRows?: number;
}

export function importTrackerRows(trackerId: string, input: TrackerImportInput, opts: Omit<ReconcileOptions, "now"> = {}): TrackerSyncResult {
  registerAllTrackers();
  const tracker = getTracker(trackerId);
  if (!tracker) throw new Error(`no status tracker "${trackerId}". Registered: ${listTrackers().map((t) => t.id).join(", ") || "none"}.`);
  if (tracker.statusSource === "mail-only") throw new Error(`status tracker "${trackerId}" uses application email for status updates`);
  if ((input.rows === undefined) === (input.html === undefined)) throw new Error("give either rows or html, not both and not neither");

  const takenAt = parseTakenAt(input.takenAt);

  const list = input.list?.trim();
  let rows: TrackerRow[];
  if (input.html !== undefined) {
    if (!tracker.parse) throw new Error(`status tracker "${trackerId}" cannot parse a saved page; pass rows instead`);
    try {
      rows = parseTrackerRows(tracker.parse(input.html, list));
    } catch (error) {
      if (error instanceof TrackerCountGap) return recordPartialTrackerRun(tracker.id, error, { ...opts, now: takenAt });
      if (error instanceof TrackerParseFailed) return recordParseFailedTrackerRun(tracker.id, error, { ...opts, now: takenAt });
      throw error;
    }
    // A sign-in page, a challenge page or the wrong page all parse to
    // nothing. Never a silent zero: an empty list is said with rows: [].
    if (!tracker.parseEmptyList && rows.length === 0 && !(input.reportedRows && input.reportedRows > 0)) {
      throw new Error(`no application rows found in that page for "${trackerId}". If it is the signed-in applications page and the list is empty, pass rows: [] instead.`);
    }
  } else {
    if (Array.isArray(input.rows) && input.rows.length > MAX_IMPORT_ROWS) throw new Error(`too many rows (${input.rows.length}); at most ${MAX_IMPORT_ROWS} per import`);
    rows = parseTrackerRows(input.rows);
  }
  if (tracker.id === "linkedin" && list && rows.some((row) => row.list && row.list !== list)) {
    throw new Error(`linkedin tracker: the imported rows do not belong to the requested ${list} list.`);
  }
  if (input.reportedRows !== undefined) {
    if (!Number.isSafeInteger(input.reportedRows) || input.reportedRows < 0) throw new Error("reportedRows must be a nonnegative integer");
    if (input.reportedRows > rows.length) {
      const gap = new TrackerCountGap(rows.length, input.reportedRows, "The board reported more rows than were read.");
      return recordPartialTrackerRun(tracker.id, gap, { ...opts, now: takenAt });
    }
  }
  if (list) rows = rows.map((row) => (row.list === undefined ? { ...row, list } : row));
  return applyTrackerRows(tracker, rows, "import", { ...opts, now: takenAt });
}

function parseTakenAt(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) throw new Error("takenAt is not a date");
  if (at.getTime() > Date.now() + 60_000) throw new Error("takenAt is in the future");
  return at.toISOString();
}

/** Import message previews directly into local thread storage, without an application snapshot. */
export function importTrackerThreads(
  trackerId: string,
  input: Pick<TrackerImportInput, "rows" | "html" | "takenAt">,
  opts: Omit<ReconcileOptions, "now"> = {},
): { trackerId: string; threadsSynced: number } {
  registerAllTrackers();
  const tracker = getTracker(trackerId);
  if (!tracker?.threads) throw new Error(`status tracker "${trackerId}" has no board messages page`);
  if ((input.rows === undefined) === (input.html === undefined)) throw new Error("give either thread rows or thread HTML");
  const now = parseTakenAt(input.takenAt);
  const threads = parseTrackerThreads(input.html === undefined ? input.rows : tracker.threads.parse(input.html));
  if (input.html !== undefined && threads.length === 0) {
    throw new Error("No message threads found in that page. If the signed-in inbox is empty, pass an empty thread rows array.");
  }
  return { trackerId, threadsSynced: reconcileTrackerThreads(tracker, threads, { ...opts, now }) };
}
