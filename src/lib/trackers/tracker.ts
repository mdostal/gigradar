import type { ApplicationStage } from "../store/application-stages.js";
import type { SourceConfig } from "../types.js";
import type { Source } from "../sources/source.js";

/**
 * One application as a board's own tracker page shows it. A tracker returns
 * what the page says and nothing else: an unknown field stays unset, and
 * `stageLabel` is the board's wording, verbatim.
 */
export interface TrackerRow {
  company: string;
  title: string;
  /** The board's own status label, verbatim ("Pending", "Not selected"). Empty when the row shows none. */
  stageLabel: string;
  /** The board's "updated" text, verbatim ("2 months ago"). */
  updatedText?: string;
  role?: string;
  statusReason?: string;
  /** The row's own page on the board (absolute). */
  applicationUrl?: string;
  /** The job listing's page, when the row links to it (absolute). */
  jobUrl?: string;
  /** The board's id for the job listing, when the row carries it. The strongest thing to match on. */
  jobId?: string;
  /** When the application was sent (ISO), when the row says. May be approximate ("3 months ago"). */
  appliedAt?: string;
  /** Other things the row shows, verbatim ("Application viewed"). Looked up in the tracker's `labels` like the stage label. */
  signals?: string[];
  /** Whatever else the row says about something due, verbatim ("Assessment deadline: ..."). Read for deadlines and assessment requests; never matched on. */
  deadlineText?: string;
  /** Hosts the row links to (https only), which can name an assessment platform. */
  assessmentDomains?: string[];
  /** The pay the row shows, verbatim ("$130-$155/hr"). Shown, never matched on. */
  rate?: string;
  /** The time the row asks for, verbatim ("5–10 h a week"). Shown, never matched on. */
  hours?: string;
  /** Which of the board's lists the row came from ("ongoing", "archived"). */
  list?: string;
  pageNumber?: number;
  pageCount?: number;
  /**
   * The application's message thread on the board, when it has one: when
   * the company last wrote (ISO), and whether the applicant has written
   * back since. An opt-in snapshot can include the latest inbound text and sender for scheduling.
   */
  thread?: { lastInboundAt: string; replied: boolean; inboundText?: string; sender?: string };
}

/** The newest message visible in one conversation, as of the page read. */
export interface TrackerThread {
  id: string;
  counterpart: string;
  counterpartHandle?: string;
  company?: string;
  lastMessageAt: string;
  direction: "inbound" | "outbound";
  excerpt?: string;
  url: string;
  title?: string;
  applicationUrl?: string;
  jobUrl?: string;
  jobId?: string;
}

export interface TrackerThreadsPage {
  pageUrls: readonly string[];
  extractorScript: string;
  parse(html: string): TrackerThread[];
  fetch?(cfg: SourceConfig): Promise<TrackerThread[]>;
}

/**
 * What one of the board's labels means. `stage` moves the application;
 * `event` records the fact and leaves the stage alone ("Status Updates
 * Offsite": the company tracks status in its own system).
 */
export type TrackerLabel = { stage: ApplicationStage } | { event: string };

/**
 * The plugin contract for a board's application-status page, next to
 * `Source`. A tracker knows one board: how to read its applications list
 * and what its labels mean. Matching rows to stored applications and
 * writing stage history is the shared reconciler's job
 * (`reconcileTrackerRows()`), never the tracker's.
 *
 * Register with `registerTracker()`. A private tracker registers from the
 * user layer the same way and needs no edit here.
 */
export interface StatusTracker {
  /** Stable id. For a board that is also a source, the same id as its `Source`. */
  id: string;
  label: string;
  auth: Source["auth"];
  /** Status comes from application email when the board has no applied list. */
  statusSource?: "mail-only";
  /**
   * `ats-portal`: the candidate account on an applicant tracking system
   * (MyGreenhouse, a Workday tenant), not a job board. Its rows are about
   * jobs posted on many employers' boards, so a gig made for an unmatched
   * row is stored under source `ats-portal` (see `ATS_PORTAL_SOURCE_ID`)
   * and the application's channel is `ats-portal:<tracker id>`. It has no
   * configured source of its own: it runs when the accounts list names its
   * platform. Absent means a job board.
   */
  kind?: "board" | "ats-portal";
  /**
   * For an `ats-portal` tracker: the accounts-list platform id
   * (`AccountConfig.platform`) whose account makes it join the daily sync.
   * Defaults to `id`.
   */
  platform?: string;
  /**
   * What a person does to read the list when gigradar cannot (how to sign
   * in, which page to open). Shown with the import command when the daily
   * sync records the tracker as needing a human.
   */
  humanStep?: string;
  /**
   * The configured source whose settings (session file) this tracker reads
   * and whose gigs carry this board's job ids as `externalId`. Defaults to
   * `id`.
   */
  sourceId?: string;
  /** The board's applications page: the URL given to a gig created for a row that links nowhere. */
  listUrl: string;
  /**
   * Label -> meaning, keyed by the label in lower case. A label that is not
   * here is reported and kept verbatim; the reconciler never guesses.
   */
  labels: Readonly<Record<string, TrackerLabel>>;
  /** The pages that hold the list, when it is more than `listUrl` (an "archived" page). Each one is read, or saved, on its own. */
  pageUrls?: readonly string[];
  /** The board’s messaging pages, when this tracker can read them. */
  threads?: TrackerThreadsPage;
  /**
   * Read the board's applications with gigradar's own browser session.
   * Optional (#302): a tracker without it is fed through
   * `importTrackerRows()` only, from a page some other signed-in browser
   * read. Throw on a sign-in page or any page that is not the list (no
   * silent zero); let a `VerificationChallengeError` through.
   */
  fetchApplications?(cfg: SourceConfig): Promise<TrackerRow[]>;
  /**
   * The rows in a saved copy of one of the board's applications pages.
   * No browser, no network. A page with no rows gives [].
   */
  parse?(html: string, list?: string): TrackerRow[];
  /** Parser rejects every zero-row page except a confirmed empty list. */
  parseEmptyList?: boolean;
  /** Require a stable identity even when only one stored title matches. */
  identityOnly?: boolean;
  validateCapture?(rows: readonly TrackerRow[]): void;
  /**
   * The page-side extractor: a JavaScript expression that, evaluated in
   * one of the board's applications pages in any signed-in browser,
   * returns that page's rows as JSON-safe `TrackerRow`s. The same code as
   * `parse()` and `fetchApplications()` run (see extract.ts).
   */
  extractorScript?: string;
  /**
   * Fills in what the row itself implies (the job id in an application
   * URL, which list a row is on, a date from "Applied 3d ago"). The
   * reconciler applies it to every row, however the row arrived. `readAt`
   * is when the page was read (ISO). Must leave a value the row already
   * has alone, so applying it twice changes nothing.
   */
  normalizeRow?(row: TrackerRow, ctx: { readAt: string }): TrackerRow;
  /**
   * Whether the source is set up for this tracker's own fetch. For a board
   * whose source works without signing in (so being enabled says nothing
   * about a session): the daily sync and the tracker panel leave the
   * tracker out until this is true or a snapshot has been imported,
   * instead of asking for one every day. Absent means an enabled source
   * is enough.
   */
  isConfigured?(cfg: SourceConfig): boolean;
  /**
   * Lists on the board whose rows are not sent applications, by
   * `TrackerRow.list`. `unfinished`: started and not submitted; reported,
   * never recorded as applied. `not-applied`: nothing to do with an
   * application (saved jobs); ignored. A list not named here holds
   * applications.
   */
  lists?: Readonly<Record<string, "unfinished" | "not-applied">>;
  /**
   * This board's job id from a listing URL on it, so a gig stored under any
   * source (a digest mail, an import) matches a row by id.
   */
  jobIdFromUrl?(url: string): string | undefined;
}

const registry = new Map<string, StatusTracker>();

export function registerTracker(t: StatusTracker): void {
  if (registry.has(t.id)) throw new Error(`duplicate tracker id: ${t.id}`);
  registry.set(t.id, t);
}

export function getTracker(id: string): StatusTracker | undefined {
  return registry.get(id);
}

export function listTrackers(): StatusTracker[] {
  return [...registry.values()];
}

/** The source id gigs made for rows from an ATS candidate portal are stored under. */
export const ATS_PORTAL_SOURCE_ID = "ats-portal";

/** The source id a gig made for one of this tracker's unmatched rows gets. */
export function trackerGigSourceId(t: StatusTracker): string {
  return t.kind === "ats-portal" ? ATS_PORTAL_SOURCE_ID : t.id;
}

/** The configured source a tracker reads its settings from. */
export function trackerSourceId(t: StatusTracker): string {
  return t.sourceId ?? t.id;
}
