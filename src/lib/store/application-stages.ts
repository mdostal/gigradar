// The applications ledger's stage model (#288). One enum covers the whole
// path of an application, and every change of stage is one row in
// `application_stage_history`, so "what moved, when, and how did we learn
// it" is a query and not a reading of gig status plus free-text notes.
//
// This module only touches `applications` and `application_stage_history`
// and takes the connection it is given: `db.ts` (the migration), `gigs.ts`
// (status/outcome writes) and `applications.ts` all call into it, so it
// imports none of them. Callers own the transaction.
import type { DatabaseSync } from "node:sqlite";
import type { GigStatus, OutcomeReason } from "./types.js";

export const APPLICATION_STAGES = [
  "applied",
  "viewed",
  "assessment",
  "screen",
  "proposed",
  "interview",
  "offer",
  "rejected",
  "withdrawn",
  "expired",
  "ghosted",
] as const;
export type ApplicationStage = (typeof APPLICATION_STAGES)[number];

/**
 * Where a stage change or event was learned:
 * - `tracker`: the board's own applications page
 * - `mail`: a message in the applicant's inbox
 * - `manual`: the owner (dashboard, MCP `update_gig_status`, `record_application`)
 * - `apply-engine`: gigradar sent the application itself
 * - `import`: a bulk import of applications made elsewhere
 * - `scan`: a scan noticed the listing was gone
 * - `automation`: an inactivity rule
 * - `cardea`: an event from Cardea, the assistant that owns mail, messages, calendars and calls
 * - `migration`: derived from what the store held before the ledger existed
 */
export const STAGE_SOURCES = ["tracker", "mail", "manual", "apply-engine", "import", "scan", "automation", "cardea", "migration"] as const;
export type StageSource = (typeof STAGE_SOURCES)[number];

export function isApplicationStage(value: unknown): value is ApplicationStage {
  return typeof value === "string" && (APPLICATION_STAGES as readonly string[]).includes(value);
}

/** The gig status a stage implies. A ghosted application is still an open one. */
export function gigStatusForStage(stage: ApplicationStage): GigStatus {
  switch (stage) {
    case "screen":
    case "proposed":
    case "interview":
    case "offer":
      return "interview";
    case "rejected":
    case "withdrawn":
    case "expired":
      return "archived";
    default:
      return "applied";
  }
}

/** The gig outcome a stage implies, if any (`expired` and `withdrawn` are both the store's "withdrawn"). */
export function outcomeForStage(stage: ApplicationStage): OutcomeReason | null {
  if (stage === "rejected") return "rejected";
  if (stage === "withdrawn" || stage === "expired") return "withdrawn";
  return null;
}

export interface StageChangeMeta {
  source: StageSource;
  /** What backs the change: a tracker row's URL, a mail id, the board's own label. Never an answer or a secret. */
  evidence?: string | null;
  /** When the change happened or was observed. Defaults to now. */
  at?: string;
}

export interface StageChange {
  gigKey: string;
  from: ApplicationStage | null;
  to: ApplicationStage;
  changed: boolean;
}

function iso(at: string | undefined): string {
  return new Date(at ?? Date.now()).toISOString();
}

export function currentStage(db: DatabaseSync, gigKey: string): ApplicationStage | undefined {
  const row = db.prepare("SELECT stage FROM applications WHERE gig_key = ?").get(gigKey) as { stage: string } | undefined;
  return row ? (row.stage as ApplicationStage) : undefined;
}

/** A status update can establish that an application exists without establishing when it was sent. */
export function recordUndatedApplication(db: DatabaseSync, gigKey: string, meta: StageChangeMeta): void {
  const at = iso(meta.at);
  const inserted = db.prepare(`INSERT INTO applications (gig_key, channel, submitted_at, date_known)
    VALUES (?, 'unknown', ?, 0) ON CONFLICT(gig_key) DO NOTHING`).run(gigKey, at);
  if (inserted.changes) writeInitialStage(db, gigKey, { ...meta, at });
}

/** The first history row of a new application: nothing -> applied. */
export function writeInitialStage(db: DatabaseSync, gigKey: string, meta: StageChangeMeta): void {
  const at = iso(meta.at);
  db.prepare(`INSERT INTO application_stage_history (gig_key, kind, from_stage, to_stage, at, learned_from, evidence, recorded_at)
    VALUES (?, 'stage', NULL, 'applied', ?, ?, ?, ?)`).run(gigKey, at, meta.source, meta.evidence ?? null, new Date().toISOString());
  db.prepare("UPDATE applications SET stage = 'applied', stage_updated_at = ? WHERE gig_key = ?").run(at, gigKey);
}

/**
 * Moves an application to `to` and writes the history row. Returns
 * undefined when the gig has no application (nothing to track), and
 * `changed: false` when it is already at that stage (no row written).
 * Only the ledger is touched; see `setApplicationStage()` for the call
 * that also keeps the gig's status in step.
 */
export function writeStage(db: DatabaseSync, gigKey: string, to: ApplicationStage, meta: StageChangeMeta): StageChange | undefined {
  const from = currentStage(db, gigKey);
  if (from === undefined) return undefined;
  if (from === to) return { gigKey, from, to, changed: false };
  const at = iso(meta.at);
  db.prepare(`INSERT INTO application_stage_history (gig_key, kind, from_stage, to_stage, at, learned_from, evidence, recorded_at)
    VALUES (?, 'stage', ?, ?, ?, ?, ?, ?)`).run(gigKey, from, to, at, meta.source, meta.evidence ?? null, new Date().toISOString());
  db.prepare("UPDATE applications SET stage = ?, stage_updated_at = ? WHERE gig_key = ?").run(to, at, gigKey);
  return { gigKey, from, to, changed: true };
}

/**
 * The stage an application was at when a scan moved it to `expired`, if that
 * is its latest change and nothing else says the posting closed. Undefined
 * otherwise: then there is no earlier stage that is safe to go back to.
 */
export function stageBeforeScanExpiry(db: DatabaseSync, gigKey: string): ApplicationStage | undefined {
  if (currentStage(db, gigKey) !== "expired") return undefined;
  const last = db.prepare(`SELECT from_stage, to_stage, learned_from FROM application_stage_history
    WHERE gig_key = ? AND kind = 'stage' ORDER BY id DESC LIMIT 1`).get(gigKey) as
    | { from_stage: string | null; to_stage: string; learned_from: string }
    | undefined;
  if (last?.to_stage !== "expired" || last.learned_from !== "scan" || !isApplicationStage(last.from_stage)) return undefined;
  const closed = db.prepare("SELECT 1 FROM application_stage_history WHERE gig_key = ? AND kind = 'event' AND event = 'posting closed'").get(gigKey);
  return closed ? undefined : last.from_stage;
}

/**
 * Records something that happened to an application without moving its
 * stage ("resume downloaded", "posting closed", "status tracked offsite").
 * One row per (application, event): seeing the same signal again on a
 * later sync writes nothing. Returns whether a row was written.
 */
export function writeEvent(db: DatabaseSync, gigKey: string, event: string, meta: StageChangeMeta): boolean {
  const stage = currentStage(db, gigKey);
  if (stage === undefined) return false;
  const seen = db.prepare("SELECT 1 FROM application_stage_history WHERE gig_key = ? AND kind = 'event' AND event = ?").get(gigKey, event);
  if (seen) return false;
  db.prepare(`INSERT INTO application_stage_history (gig_key, kind, from_stage, to_stage, event, at, learned_from, evidence, recorded_at)
    VALUES (?, 'event', ?, ?, ?, ?, ?, ?, ?)`).run(gigKey, stage, stage, event, iso(meta.at), meta.source, meta.evidence ?? null, new Date().toISOString());
  return true;
}

/**
 * A gig's status was set directly (dashboard, MCP, mail sweep). When the
 * gig has an application whose stage implies a different status, the
 * stage follows: "interview" and "applied" name a stage; "archived" does
 * not by itself (the outcome that comes with it does), and "new"/"ignored"
 * say nothing about the application.
 */
export function syncStageFromGigStatus(db: DatabaseSync, gigKey: string, status: GigStatus, meta: StageChangeMeta): void {
  if (status !== "interview" && status !== "applied") return;
  const stage = currentStage(db, gigKey);
  if (stage === undefined || gigStatusForStage(stage) === status) return;
  writeStage(db, gigKey, status, meta);
}

/** A gig's outcome was set directly. Same rule as `syncStageFromGigStatus()`. */
export function syncStageFromOutcome(db: DatabaseSync, gigKey: string, reason: OutcomeReason | null, meta: StageChangeMeta): void {
  if (!reason || reason === "expired_unapplied") return;
  const stage = currentStage(db, gigKey);
  if (stage === undefined || outcomeForStage(stage) === reason) return;
  writeStage(db, gigKey, reason === "rejected" || reason === "withdrawn" ? reason : "expired", meta);
}

interface BackfillRow {
  gig_key: string;
  submitted_at: string;
  status: string;
  outcome_reason: string | null;
  outcome_note: string | null;
}

/**
 * Gives every application that has no history its rows: nothing -> applied
 * at its submission time, then the stage its gig's status and outcome say
 * it reached. When a mail decision is on file for the gig, that message's
 * time and id are used; otherwise the change is dated now, because the
 * store never held when it happened. Run inside a transaction on every
 * open (`db.ts`); it does nothing once every application has history.
 */
export function backfillStageHistory(db: DatabaseSync, now: string = new Date().toISOString()): number {
  db.prepare(`INSERT INTO applications (gig_key, channel, submitted_at, date_known)
    SELECT key, 'unknown', ?, 0 FROM gigs
    WHERE (status IN ('applied', 'interview') OR (status = 'archived' AND outcome_reason = 'rejected'))
      AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.gig_key = gigs.key)`).run(now);
  const rows = db.prepare(`SELECT a.gig_key, a.submitted_at, g.status, g.outcome_reason, g.outcome_note
    FROM applications a JOIN gigs g ON g.key = a.gig_key
    WHERE NOT EXISTS (SELECT 1 FROM application_stage_history h WHERE h.gig_key = a.gig_key)`).all() as unknown as BackfillRow[];
  if (rows.length === 0) return 0;
  const mailDecision = db.prepare(`SELECT message_id, received_at FROM inbox_followups
    WHERE gig_key = ? AND mail_outcome = ? ORDER BY received_at DESC LIMIT 1`);
  for (const row of rows) {
    writeInitialStage(db, row.gig_key, { source: "migration", at: row.submitted_at });
    let stage: ApplicationStage | undefined;
    if (row.status === "interview") stage = "interview";
    else if (row.status === "archived" && row.outcome_reason === "rejected") stage = "rejected";
    else if (row.status === "archived" && row.outcome_reason === "withdrawn") {
      stage = /^(expired$|listing disappeared)/i.test(row.outcome_note ?? "") ? "expired" : "withdrawn";
    }
    if (!stage) continue;
    const mailKind = stage === "interview" ? "interview" : stage === "rejected" ? "rejection" : undefined;
    const mail = mailKind
      ? (mailDecision.get(row.gig_key, mailKind) as { message_id: string; received_at: number } | undefined)
      : undefined;
    writeStage(db, row.gig_key, stage, mail
      ? { source: "mail", at: new Date(mail.received_at).toISOString(), evidence: `mail:${mail.message_id}` }
      : { source: "migration", at: now, evidence: row.outcome_note });
  }
  return rows.length;
}

/** Reconcile linked rejections previously skipped because an import's observation date looked like its submission date. */
export function repairUndatedMailRejections(db: DatabaseSync): void {
  const rows = db.prepare(`
    SELECT a.gig_key, f.message_id, f.received_at
    FROM applications a
    JOIN gigs g ON g.key = a.gig_key
    JOIN inbox_followups f ON f.gig_key = a.gig_key
    WHERE a.date_known = 0 AND g.status <> 'ignored'
      AND (a.stage IN ('applied', 'viewed', 'ghosted') OR
        (a.stage = 'expired' AND EXISTS (
          SELECT 1 FROM application_stage_history h WHERE h.id = (
            SELECT max(id) FROM application_stage_history
            WHERE gig_key = a.gig_key AND kind = 'stage'
          ) AND h.learned_from = 'scan'
        )))
      AND (a.stage <> 'applied' OR NOT EXISTS (
        SELECT 1 FROM application_stage_history h
        WHERE h.gig_key = a.gig_key AND h.kind = 'stage' AND h.to_stage = 'applied' AND h.from_stage IS NOT NULL AND h.learned_from <> 'scan'
      ))
      AND f.mail_outcome = 'rejection' AND f.received_at < unixepoch(a.submitted_at, 'subsec') * 1000
      AND NOT EXISTS (
        SELECT 1 FROM inbox_followups newer WHERE newer.gig_key = a.gig_key
          AND newer.mail_outcome IN ('closed', 'rejection', 'interview', 'offer', 'assessment')
          AND (newer.received_at, newer.mail_outcome = 'rejection', newer.message_id, newer.mailbox)
            > (f.received_at, 1, f.message_id, f.mailbox)
      )
      AND NOT EXISTS (
        SELECT 1 FROM application_stage_history h
        WHERE h.gig_key = a.gig_key AND h.kind = 'stage' AND h.from_stage IS NOT NULL
          AND h.learned_from IN ('manual', 'mail')
          AND unixepoch(h.at, 'subsec') * 1000 >= f.received_at
      )
  `).all() as { gig_key: string; message_id: string; received_at: number }[];
  const archive = db.prepare(`UPDATE gigs
    SET status = 'archived', outcome_source = 'email', outcome_reason = 'rejected', outcome_note = 'Decline received in Gmail'
    WHERE key = ?`);
  for (const row of rows) {
    writeStage(db, row.gig_key, "rejected", {
      source: "mail", at: new Date(row.received_at).toISOString(), evidence: `mail:${row.message_id}`,
    });
    archive.run(row.gig_key);
  }
}
