import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

export interface ConsentDecision {
  gigKey: string;
  channel: string;
  text: string;
  decision: "given" | "declined";
  source: "saved-answer" | "engine-rule";
}

export interface ConsentLogEntry extends ConsentDecision {
  id: number;
  recordedAt: string;
}

const columns = `
  id, gig_key AS gigKey, channel, consent_text AS text,
  decision, source, recorded_at AS recordedAt
`;

export function appendConsentDecision(decision: ConsentDecision, opts: DbOption = {}): ConsentLogEntry {
  const db = opts.db ?? getDb();
  return db.prepare(`
    INSERT INTO consent_log (gig_key, channel, consent_text, decision, source, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?)
    RETURNING ${columns}
  `).get(
    decision.gigKey, decision.channel, decision.text, decision.decision, decision.source, new Date().toISOString(),
  ) as unknown as ConsentLogEntry;
}

export function listConsentLog(
  { beforeId, limit = 50 }: { beforeId?: number; limit?: number } = {},
  opts: DbOption = {},
): ConsentLogEntry[] {
  const db = opts.db ?? getDb();
  return db.prepare(`
    SELECT ${columns} FROM consent_log
    WHERE (? IS NULL OR id < ?)
    ORDER BY id DESC
    LIMIT ?
  `).all(beforeId ?? null, beforeId ?? null, limit) as unknown as ConsentLogEntry[];
}
