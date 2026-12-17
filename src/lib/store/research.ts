// Public research dossiers (PANT-2754): what gigradar read on public pages
// about an employer, a listing, a funding program or an agency before
// applying, one row per (subject kind, subject key). A newer run replaces the
// row. A bypass is a row too: status "bypassed" with the owner's reason, so
// the gate's audit trail is the table itself.
//
// Like warm-leads.ts, this module creates its own table on first use.
import type { DatabaseSync } from "node:sqlite";

import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

export const RESEARCH_SUBJECT_KINDS = ["company", "gig", "funding_opportunity", "agency"] as const;
export type ResearchSubjectKind = (typeof RESEARCH_SUBJECT_KINDS)[number];

export const RESEARCH_STATUSES = ["verified", "partial", "blocked-login", "failed", "bypassed"] as const;
export type ResearchStatus = (typeof RESEARCH_STATUSES)[number];

/** One fact read off a public page, with the page it came from and the words that support it. */
export interface ResearchFact {
  kind: string;
  value: string;
  sourceUrl: string;
  evidence?: string;
}

export interface ResearchDossier {
  id: number;
  subjectKind: ResearchSubjectKind;
  subjectKey: string;
  status: ResearchStatus;
  seedUrls: string[];
  fetchedUrls: string[];
  facts: ResearchFact[];
  warnings: string[];
  bypassReason: string | null;
  fetchedAt: string;
  expiresAt: string;
}

export interface ResearchDossierInput {
  subjectKind: ResearchSubjectKind;
  subjectKey: string;
  status: ResearchStatus;
  seedUrls?: string[];
  fetchedUrls?: string[];
  facts?: ResearchFact[];
  warnings?: string[];
  bypassReason?: string | null;
  fetchedAt: string;
  expiresAt: string;
}

const initialized = new WeakSet<DatabaseSync>();

export function ensureResearchSchema(db: DatabaseSync): DatabaseSync {
  if (initialized.has(db)) return db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS public_research_dossiers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      subject_kind TEXT NOT NULL CHECK (subject_kind IN ('company','gig','funding_opportunity','agency')),
      subject_key TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('verified','partial','blocked-login','failed','bypassed')),
      seed_urls_json TEXT NOT NULL DEFAULT '[]',
      fetched_urls_json TEXT NOT NULL DEFAULT '[]',
      extracted_facts_json TEXT NOT NULL DEFAULT '[]',
      warnings_json TEXT NOT NULL DEFAULT '[]',
      bypass_reason TEXT,
      fetched_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      UNIQUE(subject_kind, subject_key)
    );
  `);
  initialized.add(db);
  return db;
}

function open(opts: DbOption): DatabaseSync {
  return ensureResearchSchema(opts.db ?? getDb());
}

function list<T>(json: unknown): T[] {
  try {
    const value = JSON.parse(String(json ?? "[]"));
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function toDossier(row: Record<string, unknown>): ResearchDossier {
  return {
    id: Number(row.id),
    subjectKind: row.subject_kind as ResearchSubjectKind,
    subjectKey: String(row.subject_key),
    status: row.status as ResearchStatus,
    seedUrls: list(row.seed_urls_json),
    fetchedUrls: list(row.fetched_urls_json),
    facts: list(row.extracted_facts_json),
    warnings: list(row.warnings_json),
    bypassReason: row.bypass_reason == null ? null : String(row.bypass_reason),
    fetchedAt: String(row.fetched_at),
    expiresAt: String(row.expires_at),
  };
}

/** Saves a dossier, replacing the subject's previous one. */
export function saveResearchDossier(input: ResearchDossierInput, opts: DbOption = {}): ResearchDossier {
  const db = open(opts);
  db.prepare(`INSERT INTO public_research_dossiers
    (subject_kind,subject_key,status,seed_urls_json,fetched_urls_json,extracted_facts_json,warnings_json,bypass_reason,fetched_at,expires_at)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(subject_kind,subject_key) DO UPDATE SET
    status=excluded.status,seed_urls_json=excluded.seed_urls_json,fetched_urls_json=excluded.fetched_urls_json,
    extracted_facts_json=excluded.extracted_facts_json,warnings_json=excluded.warnings_json,
    bypass_reason=excluded.bypass_reason,fetched_at=excluded.fetched_at,expires_at=excluded.expires_at`)
    .run(input.subjectKind, input.subjectKey, input.status, JSON.stringify(input.seedUrls ?? []),
      JSON.stringify(input.fetchedUrls ?? []), JSON.stringify(input.facts ?? []), JSON.stringify(input.warnings ?? []),
      input.bypassReason ?? null, input.fetchedAt, input.expiresAt);
  return getResearchDossier(input.subjectKind, input.subjectKey, opts)!;
}

export function getResearchDossier(subjectKind: ResearchSubjectKind, subjectKey: string, opts: DbOption = {}): ResearchDossier | undefined {
  const row = open(opts).prepare("SELECT * FROM public_research_dossiers WHERE subject_kind=? AND subject_key=?")
    .get(subjectKind, subjectKey) as Record<string, unknown> | undefined;
  return row ? toDossier(row) : undefined;
}

export function listResearchDossiers(opts: DbOption & { subjectKind?: ResearchSubjectKind; limit?: number } = {}): ResearchDossier[] {
  return (open(opts).prepare(`SELECT * FROM public_research_dossiers WHERE (? IS NULL OR subject_kind=?)
    ORDER BY fetched_at DESC, id DESC LIMIT ?`)
    .all(opts.subjectKind ?? null, opts.subjectKind ?? null, opts.limit ?? 100) as Record<string, unknown>[]).map(toDossier);
}
