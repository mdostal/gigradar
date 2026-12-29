// Persistence for LLM-drafted applications (assisted-apply-drafting epic,
// draft-generation-foundation story). Mirrors gigs.ts's shape: a thin,
// typed layer over one table (`application_drafts`, schema.ts) — the only
// place in the codebase that writes raw SQL against it. Nothing outside
// src/lib/store should ever need to.
import type { AutoFireRuleConfig, DraftContent } from "../types.js";
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";
import { recordApplication } from "./applications.js";
import type { DraftFilter, DraftStatus, StoredAutoFireDecision, StoredDraft } from "./types.js";

interface DraftRow {
  gig_key: string;
  content: string;
  status: string;
  generated_at: string;
  approved_at: string | null;
  submitted_at: string | null;
}

function toStoredDraft(row: DraftRow): StoredDraft {
  return {
    gigKey: row.gig_key,
    content: JSON.parse(row.content) as DraftContent,
    status: row.status as DraftStatus,
    generatedAt: row.generated_at,
    approvedAt: row.approved_at,
    submittedAt: row.submitted_at,
  };
}

/**
 * Persists a freshly-generated draft for `gigKey` — insert-or-replace: a
 * regenerated draft for a gig that already has one REPLACES it wholesale,
 * always resetting `status` back to `'draft'` and clearing
 * `approved_at`/`submitted_at` (a stale approval/submission timestamp must
 * never survive next to brand-new generated content). `gigKey` must already
 * exist in `gigs` — `PRAGMA foreign_keys = ON` (db.ts) enforces the FK for
 * real, not just documents it: an insert for a nonexistent gig throws (see
 * store.test.ts's FK-enforcement test).
 */
export function saveDraft(gigKey: string, content: DraftContent, opts: DbOption & { now?: string } = {}): void {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  const result = db.prepare(
    `INSERT INTO application_drafts (gig_key, content, status, generated_at, approved_at, submitted_at)
     VALUES (:gig_key, :content, 'draft', :now, NULL, NULL)
     ON CONFLICT(gig_key) DO UPDATE SET
       content = excluded.content,
       status = 'draft',
       generated_at = excluded.generated_at,
       approved_at = NULL,
       submitted_at = NULL
     WHERE application_drafts.status <> 'submitting'`,
  ).run({ gig_key: gigKey, content: JSON.stringify(content), now });
  // A draft with a submission in flight must not be replaced: resetting it
  // to 'draft' would let a second submit start for the same gig.
  if (Number(result.changes) === 0) {
    throw new Error(`gigradar store: saveDraft: draft "${gigKey}" has a submission in flight and can't be replaced`);
  }
}

/**
 * so-07: stamps what asking Sosia found onto the draft `saveDraft()` wrote
 * at `generatedAt`. Only `content.sosia` changes, so an edit or approval
 * made while Sosia was being asked is kept; a draft replaced since then is
 * left alone. Returns whether a draft was stamped.
 */
export function stampDraftSosia(gigKey: string, generatedAt: string, sosia: NonNullable<DraftContent["sosia"]>, opts: DbOption = {}): boolean {
  const db = opts.db ?? getDb();
  const result = db.prepare(
    "UPDATE application_drafts SET content = json_set(content, '$.sosia', json(?)) WHERE gig_key = ? AND generated_at = ?",
  ).run(JSON.stringify(sosia), gigKey, generatedAt);
  return Number(result.changes) > 0;
}

/** Fetch one draft by its linked gig's key. */
export function getDraft(gigKey: string, opts: DbOption = {}): StoredDraft | undefined {
  const db = opts.db ?? getDb();
  const row = db.prepare("SELECT * FROM application_drafts WHERE gig_key = ?").get(gigKey) as DraftRow | undefined;
  return row ? toStoredDraft(row) : undefined;
}

/** List drafts, optionally filtered by status. Newest-generated-first. */
export function listDrafts(filter: DraftFilter = {}, opts: DbOption = {}): StoredDraft[] {
  const db = opts.db ?? getDb();
  const where = filter.status ? "WHERE status = :status" : "";
  const rows = db
    .prepare(`SELECT * FROM application_drafts ${where} ORDER BY generated_at DESC`)
    .all(filter.status ? { status: filter.status } : {}) as unknown as DraftRow[];
  return rows.map(toStoredDraft);
}

/**
 * Sets a draft's status directly — the `'draft' -> 'approved'` /
 * `'draft' -> 'rejected'` transitions the review/approve UI (a sibling
 * story) drives. Stamps `approved_at` when transitioning TO `'approved'`.
 * Throws if no draft exists for `gigKey`, matching gigs.ts's `setStatus()`
 * convention.
 *
 * Deliberately does NOT touch the linked gig's own status — rejecting a
 * draft isn't a claim about the gig itself, just that draft. See
 * `markDraftSubmitted()` below for the one status transition that DOES also
 * update the gig, and why that one must be a single atomic transaction
 * rather than this function plus a separate `gigs.setStatus()` call.
 */
export function setDraftStatus(gigKey: string, status: DraftStatus, opts: DbOption & { now?: string } = {}): void {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  const result = db
    .prepare(
      `UPDATE application_drafts SET
         status = :status,
         approved_at = CASE WHEN :status = 'approved' THEN :now ELSE approved_at END
       WHERE gig_key = :gig_key`,
    )
    .run({ status, now, gig_key: gigKey });
  if (Number(result.changes) === 0) {
    throw new Error(`gigradar store: setDraftStatus: no draft with gig_key "${gigKey}"`);
  }
}

/** Record a submission through the same transaction used for browser applications. */
export function markDraftSubmitted(
  gigKey: string,
  opts: DbOption & { now?: string; channel?: string; atsUrl?: string | null; boardUrl?: string | null; /** The owner's zone (#501). */ timeZone?: string } = {},
): void {
  recordApplication({
    gigKey,
    channel: opts.channel?.trim() || "manual",
    atsUrl: opts.atsUrl,
    boardUrl: opts.boardUrl,
    resumeUsed: null,
    answersUsed: null,
    confirmation: null,
    submittedAt: opts.now,
  }, { db: opts.db, requireDraft: true, timeZone: opts.timeZone });
}

/**
 * The double-submit safety net (graduated-auto-fire-trust epic,
 * design-discussion.md §4's critical risk): marks a draft `'submitting'`
 * BEFORE the orchestration layer calls a real `SubmitAdapter.submit()`. A
 * draft found in `'submitting'` on a later pass is an in-flight (or
 * crashed-mid-flight) attempt, never something safe to re-fire — see
 * `markDraftFailed()` below for the ONLY way back out of this state short
 * of `markDraftSubmitted()`'s own success path. Only valid from `'approved'`
 * (the caller is expected to have already checked that, same
 * throw-on-missing-row discipline as `setDraftStatus()`).
 */
export function markDraftSubmitting(gigKey: string, opts: DbOption & { now?: string } = {}): void {
  setDraftStatus(gigKey, "submitting", opts);
}

/**
 * Reverses `markDraftSubmitting()` after a CONFIRMED submit failure —
 * `'submitting'` -> back to `'approved'`, so the draft returns to the exact
 * state it was in before the attempt (still eligible for a future
 * evaluateAutoFire() pass, or a manual retry). `reason` is not persisted on
 * the draft row itself (no column for it) — the caller is expected to log
 * the real failure via its own autofire_decisions entry (evaluateAutoFire()
 * already records fired:false decisions with real reasons); this is
 * surfaced to stderr here too so a failure is never completely silent even
 * if the caller's own logging path is somehow skipped.
 */
export function markDraftFailed(
  gigKey: string,
  reason: string,
  opts: DbOption & { now?: string; restoreTo?: "draft" | "approved" } = {},
): void {
  console.error(`gigradar: auto-fire submit failed for "${gigKey}": ${reason}`);
  // `restoreTo` is the status the draft had before markDraftSubmitting().
  // A draft that was never approved (graduated or auto mode) must go back
  // to 'draft', not be recorded as approved: 'approved' counts toward
  // graduation and stamps approved_at.
  // The status is put back directly, never through setDraftStatus(): the
  // original approved_at must survive a failed attempt.
  const restoreTo = opts.restoreTo ?? "approved";
  const db = opts.db ?? getDb();
  const result = db
    .prepare(`UPDATE application_drafts SET status = :status WHERE gig_key = :gig_key`)
    .run({ status: restoreTo, gig_key: gigKey });
  if (Number(result.changes) === 0) {
    throw new Error(`gigradar store: markDraftFailed: no draft with gig_key "${gigKey}"`);
  }
}

interface AutoFireDecisionRow {
  gig_key: string;
  decided_at: string;
  fired: number;
  allowed: number;
  daily_cap: number | null;
  reasons: string;
  rule_snapshot: string | null;
}

function toStoredAutoFireDecision(row: AutoFireDecisionRow): StoredAutoFireDecision {
  return {
    gigKey: row.gig_key,
    decidedAt: row.decided_at,
    fired: row.fired === 1,
    allowed: row.allowed === 1,
    dailyCap: row.daily_cap,
    reasons: JSON.parse(row.reasons) as string[],
    ruleSnapshot: row.rule_snapshot ? (JSON.parse(row.rule_snapshot) as AutoFireRuleConfig) : null,
  };
}

/**
 * Appends one row to `autofire_decisions` (graduated-auto-fire-trust epic)
 * — the audit trail `evaluateAutoFire()` writes for EVERY decision, fired or
 * not. Deliberately append-only (no upsert-by-gig_key, unlike saveDraft()):
 * a gig can be re-evaluated many times across scan cycles before it either
 * fires or leaves rotation, and every one of those evaluations is real
 * history worth keeping, not just the latest.
 */
export function recordAutoFireDecision(
  decision: { gigKey: string; fired: boolean; allowed?: boolean; dailyCap?: number; reasons: string[]; ruleSnapshot?: AutoFireRuleConfig },
  opts: DbOption & { now?: string } = {},
): void {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  db.prepare(
    `INSERT INTO autofire_decisions (gig_key, decided_at, fired, allowed, daily_cap, reasons, rule_snapshot)
     VALUES (:gig_key, :decided_at, :fired, :allowed, :daily_cap, :reasons, :rule_snapshot)`,
  ).run({
    gig_key: decision.gigKey,
    decided_at: now,
    fired: decision.fired ? 1 : 0,
    allowed: decision.allowed ? 1 : 0,
    daily_cap: decision.dailyCap ?? null,
    reasons: JSON.stringify(decision.reasons),
    rule_snapshot: decision.ruleSnapshot ? JSON.stringify(decision.ruleSnapshot) : null,
  });
}

/** List every autofire_decisions row for one gig, newest-decided-first. */
export function listAutoFireDecisions(gigKey: string, opts: DbOption = {}): StoredAutoFireDecision[] {
  const db = opts.db ?? getDb();
  const rows = db
    .prepare(`SELECT * FROM autofire_decisions WHERE gig_key = ? ORDER BY decided_at DESC, rowid DESC`)
    .all(gigKey) as unknown as AutoFireDecisionRow[];
  return rows.map(toStoredAutoFireDecision);
}
