// Recording a stage after the fact (PANT-1966, MCP `set_application_stage`):
// the owner withdrew, or declined an assessment, somewhere gigradar did not
// see. `import_applications` leaves an already recorded application as it
// is, so this is the way to move one that exists.
import { APPLICATION_STAGES, type ApplicationStage } from "./application-stages.js";
import { recordApplicationEvent, setApplicationStage } from "./applications.js";
import { recordAssessmentDecision } from "./assessments.js";
import { withTransaction, getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

/** Every ledger stage, plus "assessment-declined": an event, the stage itself is unchanged. */
export const RECORDABLE_STAGES = [...APPLICATION_STAGES, "assessment-declined"] as const;
export type RecordableStage = (typeof RECORDABLE_STAGES)[number];

export interface RecordedStage {
  gigKey: string;
  stage: RecordableStage;
  /** False when the application already stood there (or the event was already recorded). */
  changed: boolean;
  from?: ApplicationStage | null;
  /** How many assessment invites for the gig were marked declined. */
  assessmentsDeclined: number;
}

/**
 * Records `stage` for an existing application at `at`, with the owner's note
 * as evidence. Throws when the gig has no application. Repeating a call
 * changes nothing.
 */
export function recordApplicationStage(gigKey: string, stage: RecordableStage, at: string | undefined,
  note: string | undefined, opts: DbOption & { scam?: { reason: string; exposed: string[] } } = {}): RecordedStage {
  const db = opts.db ?? getDb();
  const when = new Date(at ?? Date.now()).toISOString();
  const meta = { source: "manual" as const, at: when, evidence: note?.trim() || null };
  return withTransaction(db, () => {
    if (stage === "assessment-declined") {
      const changed = recordApplicationEvent(gigKey, "declined assessment", meta, { db });
      const assessmentsDeclined = recordAssessmentDecision(gigKey, "declined", when, { db });
      return { gigKey, stage, changed: changed || assessmentsDeclined > 0, assessmentsDeclined };
    }
    if (opts.scam && stage !== "withdrawn") throw new Error("Scam evidence requires a withdrawal");
    if (opts.scam) meta.evidence = JSON.stringify({ reason: "scam", details: opts.scam.reason, exposed: opts.scam.exposed });
    const change = setApplicationStage(gigKey, stage, meta, { db });
    const assessmentsDeclined = stage === "withdrawn" ? recordAssessmentDecision(gigKey, "declined", when, { db }) : 0;
    const recorded = opts.scam && recordApplicationEvent(gigKey, "withdrawn as scam", meta, { db });
    return { gigKey, stage, changed: change.changed || Boolean(recorded), from: change.from, assessmentsDeclined };
  });
}
