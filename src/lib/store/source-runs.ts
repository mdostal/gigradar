// One row per enabled source per runRadar() call (#505): whether the board
// was read, its counts, and whether the source says it read every page.
// Counts and a core error class only: never page text, a URL or a raw
// error message. An agent-attested T3-tab visit (#506) is a row too, with
// `attestedBy = "agent"` and the tab and last listing URLs the agent gave.
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

/** `headless-blocked`: a headless 403/429 or a verification page. It says nothing about the owner's signed-in board, so it is never `failed`. */
export type SourceRunOutcome = "ok" | "partial" | "headless-blocked" | "needs-sign-in" | "failed";

/** Core strings only, never derived from the source's own text. */
export type SourceRunErrorClass =
  | "verification-challenge"
  | "http-403"
  | "http-429"
  | "sign-in"
  | "partial-fetch"
  | "timeout"
  | "unregistered-source"
  | "http-error"
  | "error";

export interface SourceRunInput {
  sourceId: string;
  outcome: SourceRunOutcome;
  cycleId?: number | null;
  fetched?: number | null;
  new?: number | null;
  passed?: number | null;
  /** True when the source read every page, false when it knows it did not, null when it can't tell. */
  complete?: boolean | null;
  errorClass?: SourceRunErrorClass | null;
  ranAt?: string;
  /** "agent" for a visit an agent attests it worked in the visible T3 tab; absent for a headless scan. */
  attestedBy?: "agent" | null;
  tabUrl?: string | null;
  listingsSeen?: number | null;
  lastListingUrl?: string | null;
}

export interface StoredSourceRun {
  id: number;
  sourceId: string;
  cycleId: number | null;
  ranAt: string;
  outcome: SourceRunOutcome;
  fetched: number | null;
  new: number | null;
  passed: number | null;
  complete: boolean | null;
  errorClass: SourceRunErrorClass | null;
  attestedBy: "agent" | null;
  tabUrl: string | null;
  listingsSeen: number | null;
  lastListingUrl: string | null;
}

interface Row {
  id: number;
  source_id: string;
  cycle_id: number | null;
  ran_at: string;
  outcome: string;
  fetched: number | null;
  new: number | null;
  passed: number | null;
  complete: number | null;
  error_class: string | null;
  attested_by: string | null;
  tab_url: string | null;
  listings_seen: number | null;
  last_listing_url: string | null;
}

function toRun(row: Row): StoredSourceRun {
  return {
    id: row.id,
    sourceId: row.source_id,
    cycleId: row.cycle_id,
    ranAt: row.ran_at,
    outcome: row.outcome as SourceRunOutcome,
    fetched: row.fetched,
    new: row.new,
    passed: row.passed,
    complete: row.complete === null ? null : row.complete === 1,
    errorClass: row.error_class as SourceRunErrorClass | null,
    attestedBy: row.attested_by === "agent" ? "agent" : null,
    tabUrl: row.tab_url,
    listingsSeen: row.listings_seen,
    lastListingUrl: row.last_listing_url,
  };
}

/** Inserts one row and returns its id. */
export function recordSourceRun(run: SourceRunInput, opts: DbOption = {}): number {
  const result = (opts.db ?? getDb()).prepare(
    `INSERT INTO source_runs (source_id, cycle_id, ran_at, outcome, fetched, new, passed, complete, error_class,
                              attested_by, tab_url, listings_seen, last_listing_url)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    run.sourceId,
    run.cycleId ?? null,
    new Date(run.ranAt ?? Date.now()).toISOString(),
    run.outcome,
    run.fetched ?? null,
    run.new ?? null,
    run.passed ?? null,
    run.complete === undefined || run.complete === null ? null : run.complete ? 1 : 0,
    run.errorClass ?? null,
    run.attestedBy ?? null,
    run.tabUrl ?? null,
    run.listingsSeen ?? null,
    run.lastListingUrl ?? null,
  );
  return Number(result.lastInsertRowid);
}

/** Points rows written before their cycle was recorded at that cycle. */
export function linkSourceRunsToCycle(runIds: readonly number[], cycleId: number, opts: DbOption = {}): void {
  if (runIds.length === 0) return;
  (opts.db ?? getDb()).prepare(
    `UPDATE source_runs SET cycle_id = ? WHERE id IN (${runIds.map(() => "?").join(", ")})`,
  ).run(cycleId, ...runIds);
}

/** Rows oldest first, optionally for one source (or any of `sourceIds`) and within `[since, until)` (ISO datetimes). */
export function listSourceRuns(
  filter: { sourceId?: string; sourceIds?: readonly string[]; since?: string; until?: string } = {},
  opts: DbOption = {},
): StoredSourceRun[] {
  const where: string[] = [];
  const params: string[] = [];
  if (filter.sourceId !== undefined) { where.push("source_id = ?"); params.push(filter.sourceId); }
  if (filter.sourceIds !== undefined) {
    if (filter.sourceIds.length === 0) return [];
    where.push(`source_id IN (${filter.sourceIds.map(() => "?").join(", ")})`);
    params.push(...filter.sourceIds);
  }
  if (filter.since !== undefined) { where.push("ran_at >= ?"); params.push(new Date(filter.since).toISOString()); }
  if (filter.until !== undefined) { where.push("ran_at < ?"); params.push(new Date(filter.until).toISOString()); }
  const sql = `SELECT * FROM source_runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ran_at, id`;
  return ((opts.db ?? getDb()).prepare(sql).all(...params) as unknown as Row[]).map(toRun);
}
