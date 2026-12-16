// Estimated, unconfirmed application volume (#442): a window of time in which
// applications were sent that cannot be listed one by one (a blast service
// that applied on the owner's behalf, a board whose forms send no receipt).
// Kept in its own table so it never becomes an `applications` row: caps,
// duplicate checks and per-day metrics count only verified applications, and
// a report can show "verified" and "estimated" side by side.
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

export interface ApplicationCohortInput {
  /** Stable id of the cohort; upserting the same key again replaces it. */
  cohortKey: string;
  label: string;
  /** Which service or board sent them (`applyblast`, `fractionaljobs`...). */
  platform: string;
  /** First and last day of the window, `YYYY-MM-DD`, inclusive. */
  startDate: string;
  endDate: string;
  /** Applications from the window that something on record proves (an employer reply relayed by the service). */
  verifiedRelayedCount?: number;
  /** The range the owner estimates was sent in the window, when known. */
  estimatedMin?: number | null;
  estimatedMax?: number | null;
  /** What the estimate rests on. Never a secret. */
  evidenceNotes?: string | null;
}

export interface ApplicationCohort {
  cohortKey: string;
  label: string;
  platform: string;
  startDate: string;
  endDate: string;
  verifiedRelayedCount: number;
  estimatedMin: number | null;
  estimatedMax: number | null;
  evidenceNotes: string | null;
  createdAt: string;
  updatedAt: string;
}

interface CohortRow {
  cohort_key: string;
  label: string;
  platform: string;
  start_date: string;
  end_date: string;
  verified_relayed_count: number;
  estimated_min: number | null;
  estimated_max: number | null;
  evidence_notes: string | null;
  created_at: string;
  updated_at: string;
}

function toCohort(row: CohortRow): ApplicationCohort {
  return {
    cohortKey: row.cohort_key,
    label: row.label,
    platform: row.platform,
    startDate: row.start_date,
    endDate: row.end_date,
    verifiedRelayedCount: row.verified_relayed_count,
    estimatedMin: row.estimated_min,
    estimatedMax: row.estimated_max,
    evidenceNotes: row.evidence_notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function day(value: string, field: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`)) ||
      new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) {
    throw new Error(`"${field}" must be a YYYY-MM-DD date`);
  }
  return value;
}

function count(value: number | null | undefined, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value < 0) throw new Error(`"${field}" must be a whole number of applications, 0 or more`);
  return value;
}

/** Checks a cohort and returns it trimmed. Throws naming the bad field. */
export function validateApplicationCohort(input: ApplicationCohortInput): ApplicationCohortInput {
  const text = (value: string | undefined, field: string) => {
    const trimmed = value?.trim();
    if (!trimmed) throw new Error(`"${field}" is required`);
    return trimmed;
  };
  const startDate = day(input.startDate, "startDate");
  const endDate = day(input.endDate, "endDate");
  if (endDate < startDate) throw new Error(`"endDate" ${endDate} is before "startDate" ${startDate}`);
  const estimatedMin = count(input.estimatedMin, "estimatedMin");
  const estimatedMax = count(input.estimatedMax, "estimatedMax");
  if (estimatedMin !== null && estimatedMax !== null && estimatedMin > estimatedMax) {
    throw new Error(`"estimatedMin" ${estimatedMin} is more than "estimatedMax" ${estimatedMax}`);
  }
  return {
    cohortKey: text(input.cohortKey, "cohortKey"),
    label: text(input.label, "label"),
    platform: text(input.platform, "platform").toLowerCase(),
    startDate,
    endDate,
    verifiedRelayedCount: count(input.verifiedRelayedCount, "verifiedRelayedCount") ?? 0,
    estimatedMin,
    estimatedMax,
    evidenceNotes: input.evidenceNotes?.trim() || null,
  };
}

/**
 * Stores a cohort, replacing the one with the same key. Returns it and
 * whether anything changed: the same cohort upserted again changes nothing
 * and keeps its `updatedAt`.
 */
export function upsertApplicationCohort(
  input: ApplicationCohortInput,
  opts: DbOption & { now?: string } = {},
): { cohort: ApplicationCohort; changed: boolean } {
  const db = opts.db ?? getDb();
  const c = validateApplicationCohort(input);
  const now = new Date(opts.now ?? Date.now()).toISOString();
  const result = db.prepare(`INSERT INTO application_cohorts
    (cohort_key, label, platform, start_date, end_date, verified_relayed_count, estimated_min, estimated_max, evidence_notes, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(cohort_key) DO UPDATE SET label = excluded.label, platform = excluded.platform,
      start_date = excluded.start_date, end_date = excluded.end_date,
      verified_relayed_count = excluded.verified_relayed_count, estimated_min = excluded.estimated_min,
      estimated_max = excluded.estimated_max, evidence_notes = excluded.evidence_notes, updated_at = excluded.updated_at
    WHERE (label, platform, start_date, end_date, verified_relayed_count, estimated_min, estimated_max, evidence_notes)
      IS NOT (excluded.label, excluded.platform, excluded.start_date, excluded.end_date, excluded.verified_relayed_count,
        excluded.estimated_min, excluded.estimated_max, excluded.evidence_notes)`)
    .run(c.cohortKey, c.label, c.platform, c.startDate, c.endDate, c.verifiedRelayedCount ?? 0,
      c.estimatedMin ?? null, c.estimatedMax ?? null, c.evidenceNotes ?? null, now, now);
  return { cohort: getApplicationCohort(c.cohortKey, { db })!, changed: Number(result.changes) > 0 };
}

export function getApplicationCohort(cohortKey: string, opts: DbOption = {}): ApplicationCohort | undefined {
  const row = (opts.db ?? getDb()).prepare("SELECT * FROM application_cohorts WHERE cohort_key = ?").get(cohortKey) as CohortRow | undefined;
  return row ? toCohort(row) : undefined;
}

/** Every cohort, oldest window first. */
export function listApplicationCohorts(opts: DbOption = {}): ApplicationCohort[] {
  const rows = (opts.db ?? getDb()).prepare("SELECT * FROM application_cohorts ORDER BY start_date, cohort_key").all() as unknown as CohortRow[];
  return rows.map(toCohort);
}

/** Removes a cohort; false when there was none with that key. */
export function deleteApplicationCohort(cohortKey: string, opts: DbOption = {}): boolean {
  const result = (opts.db ?? getDb()).prepare("DELETE FROM application_cohorts WHERE cohort_key = ?").run(cohortKey);
  return Number(result.changes) > 0;
}
