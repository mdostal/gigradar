// Persistence for the consent log (PANT-1865): every consent given or
// declined on the applicant's behalf, wording verbatim. Append-only by
// construction: this module exports a write and a read, nothing that
// updates or deletes.
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";
import type { ConsentDecision, StoredConsent } from "./types.js";

interface ConsentRow {
  id: number;
  gig_key: string;
  platform: string;
  consent_text: string;
  decision: ConsentDecision;
  source: string;
  created_at: string;
}

function toStored(row: ConsentRow): StoredConsent {
  return {
    id: row.id,
    gigKey: row.gig_key,
    platform: row.platform,
    consentText: row.consent_text,
    decision: row.decision,
    source: row.source,
    createdAt: row.created_at,
  };
}

function iso(value: string | undefined): string {
  return (value === undefined ? new Date() : new Date(value)).toISOString();
}

export interface LogConsentInput {
  gigKey: string;
  platform: string;
  /** The consent wording exactly as the form shows it. */
  consentText: string;
  decision: ConsentDecision;
  /** What decided it: a saved answer or a config rule, e.g. "answer-memory:privacy-notice". */
  source: string;
}

/** Appends one consent decision. */
export function logConsent(input: LogConsentInput, opts: DbOption & { now?: string } = {}): StoredConsent {
  const db = opts.db ?? getDb();
  if (!input.consentText.trim()) throw new Error("gigradar store: a consent log entry needs the consent text");
  if (input.decision !== "given" && input.decision !== "declined") {
    throw new Error(`gigradar store: consent decision must be "given" or "declined", got "${String(input.decision)}"`);
  }
  const result = db
    .prepare("INSERT INTO consent_log (gig_key, platform, consent_text, decision, source, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(input.gigKey, input.platform, input.consentText, input.decision, input.source, iso(opts.now));
  return toStored(db.prepare("SELECT * FROM consent_log WHERE id = ?").get(Number(result.lastInsertRowid)) as unknown as ConsentRow);
}

export interface ConsentFilter {
  gigKey?: string;
  platform?: string;
  decision?: ConsentDecision;
  /** Only entries logged at or after this. */
  sinceIso?: string;
  limit?: number;
}

/** Logged consents, newest first. */
export function listConsents(filter: ConsentFilter = {}, opts: DbOption = {}): StoredConsent[] {
  const db = opts.db ?? getDb();
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filter.gigKey !== undefined) {
    clauses.push("gig_key = ?");
    params.push(filter.gigKey);
  }
  if (filter.platform !== undefined) {
    clauses.push("platform = ?");
    params.push(filter.platform);
  }
  if (filter.decision !== undefined) {
    clauses.push("decision = ?");
    params.push(filter.decision);
  }
  if (filter.sinceIso !== undefined) {
    clauses.push("created_at >= ?");
    params.push(iso(filter.sinceIso));
  }
  let sql = `SELECT * FROM consent_log${clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC`;
  if (filter.limit !== undefined) {
    sql += " LIMIT ?";
    params.push(Math.max(0, Math.floor(filter.limit)));
  }
  return (db.prepare(sql).all(...params) as unknown as ConsentRow[]).map(toStored);
}
