// People and company memory (#301): who the owner dealt with, at which
// company or agency, about which application, and what was said.
//
// This module owns its own tables and creates them itself on first use
// (ensurePeopleSchema()), separate from schema.ts, so it does not depend on
// the shape of any other table. An application is referenced only by its
// gig key, which is deliberately not a foreign key: a person can be tied to
// a posting whether or not a scan stored it. Company rollups read
// applications and gigs through their own store functions, never by SQL.
//
// Everything here is the owner's personal data about other people. It lives
// only in the owner's database; what leaves it is decided one layer up, in
// src/lib/people/.
import type { DatabaseSync } from "node:sqlite";

import { listApplications, listStageHistory } from "./applications.js";
import { listAssessmentHistory, type AssessmentHistoryEntry } from "./assessments.js";
import { getDb, withTransaction } from "./db.js";
import { getGig, listGigs, type DbOption } from "./gigs.js";
import { foldText, keyTokens } from "./text-key.js";

/** One statement per entry, each idempotent. */
export const PEOPLE_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS companies (
     id            INTEGER PRIMARY KEY AUTOINCREMENT,
     key           TEXT NOT NULL UNIQUE,     -- companyMemoryKey(name)
     name          TEXT NOT NULL,
     kind          TEXT NOT NULL DEFAULT 'company' CHECK (kind IN ('company', 'agency')),
     domain        TEXT,
     first_contact TEXT,
     last_contact  TEXT,
     created_at    TEXT NOT NULL,
     updated_at    TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS people (
     id            INTEGER PRIMARY KEY AUTOINCREMENT,
     name          TEXT NOT NULL,
     name_key      TEXT NOT NULL,
     role          TEXT,
     company_id    INTEGER REFERENCES companies(id) ON DELETE SET NULL,
     first_contact TEXT,
     last_contact  TEXT,
     created_at    TEXT NOT NULL,
     updated_at    TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_people_name_key ON people(name_key)`,
  `CREATE INDEX IF NOT EXISTS idx_people_company ON people(company_id)`,
  // One row per way of reaching a person. A handle belongs to one person.
  `CREATE TABLE IF NOT EXISTS person_handles (
     person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
     channel   TEXT NOT NULL,                -- 'email', 'linkedin', 'phone', a board id, ...
     handle    TEXT NOT NULL,                -- trimmed, lower-cased
     PRIMARY KEY (channel, handle)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_person_handles_person ON person_handles(person_id)`,
  // How a person is connected to an application. gig_key is not a foreign key.
  `CREATE TABLE IF NOT EXISTS person_applications (
     person_id  INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
     gig_key    TEXT NOT NULL,
     relation   TEXT NOT NULL,               -- 'recruiter', 'hiring-manager', 'interviewer', 'referrer', 'contact', ...
     created_at TEXT NOT NULL,
     PRIMARY KEY (person_id, gig_key)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_person_applications_gig ON person_applications(gig_key)`,
  // How a company is connected to an application: the employer, or the agency it went through.
  `CREATE TABLE IF NOT EXISTS company_applications (
     company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
     gig_key    TEXT NOT NULL,
     relation   TEXT NOT NULL CHECK (relation IN ('employer', 'agency')),
     created_at TEXT NOT NULL,
     PRIMARY KEY (company_id, gig_key)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_company_applications_gig ON company_applications(gig_key)`,
  // One dated thing that happened or was learned, attached to a person, a company, an application, or any mix.
  `CREATE TABLE IF NOT EXISTS interactions (
     id           INTEGER PRIMARY KEY AUTOINCREMENT,
     person_id    INTEGER REFERENCES people(id) ON DELETE SET NULL,
     company_id   INTEGER REFERENCES companies(id) ON DELETE SET NULL,
     gig_key      TEXT,
     kind         TEXT NOT NULL CHECK (kind IN (
                    'inbound-message', 'outbound-message', 'board-thread', 'interview',
                    'call-note', 'application-viewed', 'fact', 'note')),
     outcome      TEXT CHECK (outcome IS NULL OR outcome IN ('confirmation', 'viewed', 'replied', 'interview', 'rejected', 'offer')),
     occurred_at  TEXT NOT NULL,             -- ISO timestamp of the event, or of when the fact was learned
     summary      TEXT NOT NULL,
     source       TEXT NOT NULL,             -- where this came from: 'mail', 'owner', a board id, ...
     external_ref TEXT UNIQUE,               -- set by importers so the same event is recorded once
     created_at   TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_interactions_person ON interactions(person_id, occurred_at)`,
  `CREATE INDEX IF NOT EXISTS idx_interactions_company ON interactions(company_id, occurred_at)`,
  `CREATE INDEX IF NOT EXISTS idx_interactions_gig ON interactions(gig_key, occurred_at)`,
  // How the owner knows a person (warm leads, #391). One row per person. The
  // owner's own words (how_known, warmth_tier, shared_context, notes) are
  // only ever written by setRelationshipContext(); a detected connection
  // only sets connection_degree.
  `CREATE TABLE IF NOT EXISTS person_relationships (
     person_id          INTEGER PRIMARY KEY REFERENCES people(id) ON DELETE CASCADE,
     connection_degree  INTEGER CHECK (connection_degree IS NULL OR connection_degree IN (1, 2, 3)),
     degree_source      TEXT,                -- where the degree came from: 'linkedin', 'owner', ...
     how_known          TEXT,
     warmth_tier        TEXT CHECK (warmth_tier IS NULL OR warmth_tier IN ('close', 'warm', 'acquaintance', 'dormant', 'never-met')),
     shared_context     TEXT,
     relationship_notes TEXT,
     updated_at         TEXT NOT NULL
   )`,
];

const ready = new WeakSet<DatabaseSync>();

/** Creates the people tables on this connection if they are not there yet. Idempotent. */
export function ensurePeopleSchema(db: DatabaseSync): void {
  if (ready.has(db)) return;
  withTransaction(db, () => {
    for (const statement of PEOPLE_SCHEMA_STATEMENTS) db.prepare(statement).run();
  });
  ready.add(db);
}

function open(opts: DbOption): DatabaseSync {
  const db = opts.db ?? getDb();
  ensurePeopleSchema(db);
  return db;
}

export const COMPANY_KINDS = ["company", "agency"] as const;
export type CompanyKind = (typeof COMPANY_KINDS)[number];

export const INTERACTION_KINDS = [
  "inbound-message",
  "outbound-message",
  "board-thread",
  "interview",
  "call-note",
  "application-viewed",
  "fact",
  "note",
] as const;
export type InteractionKind = (typeof INTERACTION_KINDS)[number];

export const INTERACTION_OUTCOMES = ["confirmation", "viewed", "replied", "interview", "rejected", "offer"] as const;
export type InteractionOutcome = (typeof INTERACTION_OUTCOMES)[number];

/** Kinds that are something learned, not a contact. They do not move first/last contact. */
const NON_CONTACT_KINDS = new Set<InteractionKind>(["fact", "note"]);
/** Kinds in which the other side said something. */
const INBOUND_KINDS = new Set<InteractionKind>(["inbound-message", "board-thread", "interview", "call-note"]);

export interface StoredCompany {
  id: number;
  key: string;
  name: string;
  kind: CompanyKind;
  domain: string | null;
  firstContact: string | null;
  lastContact: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PersonHandle {
  channel: string;
  handle: string;
}

export interface PersonApplicationLink {
  gigKey: string;
  relation: string;
}

export interface StoredPerson {
  id: number;
  name: string;
  role: string | null;
  company: { id: number; name: string; kind: CompanyKind } | null;
  handles: PersonHandle[];
  applications: PersonApplicationLink[];
  firstContact: string | null;
  lastContact: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StoredInteraction {
  id: number;
  personId: number | null;
  companyId: number | null;
  gigKey: string | null;
  kind: InteractionKind;
  outcome: InteractionOutcome | null;
  occurredAt: string;
  summary: string;
  source: string;
  externalRef: string | null;
  createdAt: string;
}

const LEGAL_SUFFIXES = new Set(["inc", "incorporated", "llc", "llp", "lp", "corp", "corporation", "ltd", "limited", "plc", "gmbh", "co", "company"]);

/**
 * The key two spellings of one company share: case, accents, punctuation, a
 * leading "the" and trailing legal suffixes ignored. Deliberately no looser
 * than that: two names that differ in any other word are two companies.
 */
export function companyMemoryKey(name: string): string {
  const words = keyTokens(foldText(name));
  if (words[0] === "the" && words.length > 1) words.shift();
  while (words.length > 1 && LEGAL_SUFFIXES.has(words[words.length - 1]!)) words.pop();
  if (words.length > 1 && words[words.length - 1] === "and") words.pop();
  return words.join(" ");
}

function nameKey(name: string): string {
  return keyTokens(foldText(name)).join(" ");
}

function normalizeHandle(handle: PersonHandle): PersonHandle {
  return { channel: handle.channel.trim().toLowerCase(), handle: handle.handle.trim().toLowerCase() };
}

function iso(value: string | number | Date | undefined, fallback: string): string {
  if (value === undefined) return fallback;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`people memory: "${String(value)}" is not a date`);
  return date.toISOString();
}

interface CompanyRow {
  id: number;
  key: string;
  name: string;
  kind: string;
  domain: string | null;
  first_contact: string | null;
  last_contact: string | null;
  created_at: string;
  updated_at: string;
}

function toCompany(row: CompanyRow): StoredCompany {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    kind: row.kind as CompanyKind,
    domain: row.domain,
    firstContact: row.first_contact,
    lastContact: row.last_contact,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface UpsertCompanyInput {
  name: string;
  /** Changes the kind when given. A new company defaults to "company". */
  kind?: CompanyKind;
  domain?: string;
}

/** Finds the company by its normalised name, or creates it. Given values replace stored ones; omitted values are kept. */
export function upsertCompany(input: UpsertCompanyInput, opts: DbOption & { now?: string } = {}): StoredCompany {
  const db = open(opts);
  const name = input.name.trim();
  const key = companyMemoryKey(name);
  if (!key) throw new Error("people memory: a company needs a name");
  const now = opts.now ?? new Date().toISOString();
  const domain = input.domain?.trim().toLowerCase() || null;
  const existing = db.prepare("SELECT * FROM companies WHERE key = ?").get(key) as unknown as CompanyRow | undefined;
  if (!existing) {
    db.prepare("INSERT INTO companies (key, name, kind, domain, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(key, name, input.kind ?? "company", domain, now, now);
  } else {
    const kind = input.kind ?? existing.kind;
    const nextDomain = domain ?? existing.domain;
    if (kind !== existing.kind || nextDomain !== existing.domain) {
      db.prepare("UPDATE companies SET kind = ?, domain = ?, updated_at = ? WHERE id = ?").run(kind, nextDomain, now, existing.id);
    }
  }
  return toCompany(db.prepare("SELECT * FROM companies WHERE key = ?").get(key) as unknown as CompanyRow);
}

export function getCompany(ref: { id: number } | { name: string }, opts: DbOption = {}): StoredCompany | undefined {
  const db = open(opts);
  const row =
    "id" in ref
      ? db.prepare("SELECT * FROM companies WHERE id = ?").get(ref.id)
      : db.prepare("SELECT * FROM companies WHERE key = ?").get(companyMemoryKey(ref.name));
  return row ? toCompany(row as unknown as CompanyRow) : undefined;
}

export function listCompanies(opts: DbOption = {}): StoredCompany[] {
  const db = open(opts);
  return (db.prepare("SELECT * FROM companies ORDER BY name COLLATE NOCASE, id").all() as unknown as CompanyRow[]).map(toCompany);
}

/** Ties a company to an application as its employer or the agency it went through. Saving the pair again updates the relation. */
export function linkCompanyToApplication(companyId: number, gigKey: string, relation: "employer" | "agency", opts: DbOption & { now?: string } = {}): void {
  const db = open(opts);
  db.prepare(
    `INSERT INTO company_applications (company_id, gig_key, relation, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(company_id, gig_key) DO UPDATE SET relation = excluded.relation`,
  ).run(companyId, gigKey, relation, opts.now ?? new Date().toISOString());
}

interface PersonRow {
  id: number;
  name: string;
  name_key: string;
  role: string | null;
  company_id: number | null;
  first_contact: string | null;
  last_contact: string | null;
  created_at: string;
  updated_at: string;
}

function toPerson(db: DatabaseSync, row: PersonRow): StoredPerson {
  const company = row.company_id === null ? undefined : (db.prepare("SELECT id, name, kind FROM companies WHERE id = ?").get(row.company_id) as { id: number; name: string; kind: string } | undefined);
  const handles = db.prepare("SELECT channel, handle FROM person_handles WHERE person_id = ? ORDER BY channel, handle").all(row.id) as unknown as PersonHandle[];
  const applications = db
    .prepare("SELECT gig_key, relation FROM person_applications WHERE person_id = ? ORDER BY created_at, gig_key")
    .all(row.id) as unknown as Array<{ gig_key: string; relation: string }>;
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    company: company ? { id: company.id, name: company.name, kind: company.kind as CompanyKind } : null,
    handles: handles.map((h) => ({ channel: h.channel, handle: h.handle })),
    applications: applications.map((a) => ({ gigKey: a.gig_key, relation: a.relation })),
    firstContact: row.first_contact,
    lastContact: row.last_contact,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface UpsertPersonInput {
  /** Update this person. Without it the person is found by a handle, then by name and company. */
  id?: number;
  name?: string;
  role?: string;
  company?: UpsertCompanyInput;
  handles?: PersonHandle[];
  /** Connections to applications, by gig key. */
  applications?: PersonApplicationLink[];
}

/**
 * Finds or creates a person and merges what is given into the record.
 *
 * Who counts as the same person, in order: the `id`; any handle already on
 * record; the same name at the same company. A name given with no company
 * matches the only person of that name, or, when several share the name,
 * the only one of them with no company on record. Otherwise a new person
 * is created: a name given with a company never matches a person at a
 * different company.
 *
 * Throws when a handle already belongs to someone else, rather than moving
 * it or merging two people silently.
 */
export function upsertPerson(input: UpsertPersonInput, opts: DbOption & { now?: string } = {}): StoredPerson {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const handles = (input.handles ?? []).map(normalizeHandle).filter((h) => h.channel && h.handle);
  const name = input.name?.trim();

  return withTransaction(db, () => {
    const company = input.company ? upsertCompany(input.company, { db, now }) : undefined;

    let row: PersonRow | undefined;
    if (input.id !== undefined) {
      row = db.prepare("SELECT * FROM people WHERE id = ?").get(input.id) as unknown as PersonRow | undefined;
      if (!row) throw new Error(`people memory: no person with id ${input.id}`);
    }
    for (const handle of handles) {
      const owner = db.prepare("SELECT person_id FROM person_handles WHERE channel = ? AND handle = ?").get(handle.channel, handle.handle) as { person_id: number } | undefined;
      if (!owner) continue;
      if (row && row.id !== owner.person_id) {
        throw new Error(`people memory: that ${handle.channel} handle already belongs to another person (id ${owner.person_id})`);
      }
      row ??= db.prepare("SELECT * FROM people WHERE id = ?").get(owner.person_id) as unknown as PersonRow;
    }
    if (!row && name) {
      const key = nameKey(name);
      const sameName = db.prepare("SELECT * FROM people WHERE name_key = ? ORDER BY id").all(key) as unknown as PersonRow[];
      if (company) row = sameName.find((p) => p.company_id === company.id);
      else if (sameName.length === 1) row = sameName[0];
      else {
        const noCompany = sameName.filter((p) => p.company_id === null);
        if (noCompany.length === 1) row = noCompany[0];
      }
    }

    if (!row) {
      if (!name) throw new Error("people memory: a new person needs a name");
      const created = db
        .prepare("INSERT INTO people (name, name_key, role, company_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(name, nameKey(name), input.role?.trim() || null, company?.id ?? null, now, now);
      row = db.prepare("SELECT * FROM people WHERE id = ?").get(Number(created.lastInsertRowid)) as unknown as PersonRow;
    } else {
      const next = {
        name: name ?? row.name,
        role: input.role?.trim() || row.role,
        company_id: company?.id ?? row.company_id,
      };
      if (next.name !== row.name || next.role !== row.role || next.company_id !== row.company_id) {
        db.prepare("UPDATE people SET name = ?, name_key = ?, role = ?, company_id = ?, updated_at = ? WHERE id = ?").run(
          next.name,
          nameKey(next.name),
          next.role,
          next.company_id,
          now,
          row.id,
        );
      }
    }

    for (const handle of handles) {
      db.prepare("INSERT OR IGNORE INTO person_handles (person_id, channel, handle) VALUES (?, ?, ?)").run(row.id, handle.channel, handle.handle);
    }
    for (const link of input.applications ?? []) {
      const relation = link.relation.trim() || "contact";
      db.prepare(
        `INSERT INTO person_applications (person_id, gig_key, relation, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(person_id, gig_key) DO UPDATE SET relation = excluded.relation`,
      ).run(row.id, link.gigKey, relation, now);
    }
    return toPerson(db, db.prepare("SELECT * FROM people WHERE id = ?").get(row.id) as unknown as PersonRow);
  });
}

export function getPerson(id: number, opts: DbOption = {}): StoredPerson | undefined {
  const db = open(opts);
  const row = db.prepare("SELECT * FROM people WHERE id = ?").get(id) as unknown as PersonRow | undefined;
  return row ? toPerson(db, row) : undefined;
}

export function findPersonByHandle(handle: PersonHandle, opts: DbOption = {}): StoredPerson | undefined {
  const db = open(opts);
  const wanted = normalizeHandle(handle);
  const owner = db.prepare("SELECT person_id FROM person_handles WHERE channel = ? AND handle = ?").get(wanted.channel, wanted.handle) as { person_id: number } | undefined;
  return owner ? getPerson(owner.person_id, { db }) : undefined;
}

export interface PeopleFilter {
  companyId?: number;
  gigKey?: string;
}

export function listPeople(filter: PeopleFilter = {}, opts: DbOption = {}): StoredPerson[] {
  const db = open(opts);
  const where: string[] = [];
  const args: Array<string | number> = [];
  if (filter.companyId !== undefined) {
    where.push("company_id = ?");
    args.push(filter.companyId);
  }
  if (filter.gigKey !== undefined) {
    where.push("id IN (SELECT person_id FROM person_applications WHERE gig_key = ?)");
    args.push(filter.gigKey);
  }
  const rows = db.prepare(`SELECT * FROM people ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY name COLLATE NOCASE, id`).all(...args) as unknown as PersonRow[];
  return rows.map((row) => toPerson(db, row));
}

/** Removes a person with their handles and application links. Their interactions stay, attached to the company and application. */
export function deletePerson(id: number, opts: DbOption = {}): boolean {
  return open(opts).prepare("DELETE FROM people WHERE id = ?").run(id).changes > 0;
}

interface InteractionRow {
  id: number;
  person_id: number | null;
  company_id: number | null;
  gig_key: string | null;
  kind: string;
  outcome: string | null;
  occurred_at: string;
  summary: string;
  source: string;
  external_ref: string | null;
  created_at: string;
}

function toInteraction(row: InteractionRow): StoredInteraction {
  return {
    id: row.id,
    personId: row.person_id,
    companyId: row.company_id,
    gigKey: row.gig_key,
    kind: row.kind as InteractionKind,
    outcome: row.outcome as InteractionOutcome | null,
    occurredAt: row.occurred_at,
    summary: row.summary,
    source: row.source,
    externalRef: row.external_ref,
    createdAt: row.created_at,
  };
}

export interface RecordInteractionInput {
  personId?: number;
  companyId?: number;
  gigKey?: string;
  kind: InteractionKind;
  outcome?: InteractionOutcome;
  /** When it happened (or when the fact was learned). Default: now. */
  occurredAt?: string | number | Date;
  summary: string;
  source: string;
  /** An importer's id for the event; recording the same one again changes nothing. */
  externalRef?: string;
}

/**
 * Records one dated interaction. It must be attached to a person, a company
 * or an application. Recording is idempotent: the same `externalRef`, or
 * (without one) the same attachment, kind, time, summary and source, is
 * returned as the row already there with `created: false`.
 */
export function recordInteraction(input: RecordInteractionInput, opts: DbOption & { now?: string } = {}): StoredInteraction & { created: boolean } {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const summary = input.summary.trim();
  const source = input.source.trim();
  if (!summary) throw new Error("people memory: an interaction needs a summary");
  if (!source) throw new Error("people memory: an interaction needs a source");
  if (input.personId === undefined && input.companyId === undefined && !input.gigKey) {
    throw new Error("people memory: an interaction must be attached to a person, a company or an application");
  }
  const occurredAt = iso(input.occurredAt, now);

  return withTransaction(db, () => {
    const existing = (
      input.externalRef
        ? db.prepare("SELECT * FROM interactions WHERE external_ref = ?").get(input.externalRef)
        : db
            .prepare(
              `SELECT * FROM interactions WHERE external_ref IS NULL AND person_id IS :person AND company_id IS :company
                 AND gig_key IS :gig AND kind = :kind AND occurred_at = :at AND summary = :summary AND source = :source`,
            )
            .get({ person: input.personId ?? null, company: input.companyId ?? null, gig: input.gigKey ?? null, kind: input.kind, at: occurredAt, summary, source })
    ) as unknown as InteractionRow | undefined;
    if (existing) return { ...toInteraction(existing), created: false };

    const inserted = db
      .prepare(
        `INSERT INTO interactions (person_id, company_id, gig_key, kind, outcome, occurred_at, summary, source, external_ref, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(input.personId ?? null, input.companyId ?? null, input.gigKey ?? null, input.kind, input.outcome ?? null, occurredAt, summary, source, input.externalRef ?? null, now);

    if (!NON_CONTACT_KINDS.has(input.kind)) {
      const touch = (table: "people" | "companies", id: number | undefined): void => {
        if (id === undefined) return;
        db.prepare(
          `UPDATE ${table} SET
             first_contact = CASE WHEN first_contact IS NULL OR first_contact > :at THEN :at ELSE first_contact END,
             last_contact = CASE WHEN last_contact IS NULL OR last_contact < :at THEN :at ELSE last_contact END
           WHERE id = :id`,
        ).run({ at: occurredAt, id });
      };
      touch("people", input.personId);
      touch("companies", input.companyId);
    }
    const row = db.prepare("SELECT * FROM interactions WHERE id = ?").get(Number(inserted.lastInsertRowid)) as unknown as InteractionRow;
    return { ...toInteraction(row), created: true };
  });
}

export interface InteractionFilter {
  personIds?: number[];
  companyIds?: number[];
  gigKeys?: string[];
  kinds?: InteractionKind[];
  limit?: number;
}

/** Interactions attached to ANY of the given people, companies or applications, newest first. With no filter, all of them. */
export function listInteractions(filter: InteractionFilter = {}, opts: DbOption = {}): StoredInteraction[] {
  const db = open(opts);
  const any: string[] = [];
  const args: Array<string | number> = [];
  const within = (column: string, values: Array<string | number> | undefined): void => {
    if (!values?.length) return;
    any.push(`${column} IN (${values.map(() => "?").join(", ")})`);
    args.push(...values);
  };
  within("person_id", filter.personIds);
  within("company_id", filter.companyIds);
  within("gig_key", filter.gigKeys);
  const where: string[] = [];
  const filtered = filter.personIds !== undefined || filter.companyIds !== undefined || filter.gigKeys !== undefined;
  if (filtered) where.push(any.length ? `(${any.join(" OR ")})` : "0");
  if (filter.kinds?.length) {
    where.push(`kind IN (${filter.kinds.map(() => "?").join(", ")})`);
    args.push(...filter.kinds);
  }
  const limit = filter.limit === undefined ? "" : ` LIMIT ${Math.max(0, Math.floor(filter.limit))}`;
  const rows = db
    .prepare(`SELECT * FROM interactions ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY occurred_at DESC, id DESC${limit}`)
    .all(...args) as unknown as InteractionRow[];
  return rows.map(toInteraction);
}

export function getInteraction(id: number, opts: DbOption = {}): StoredInteraction | undefined {
  const row = open(opts).prepare("SELECT * FROM interactions WHERE id = ?").get(id) as unknown as InteractionRow | undefined;
  return row ? toInteraction(row) : undefined;
}

export function deleteInteraction(id: number, opts: DbOption = {}): boolean {
  return open(opts).prepare("DELETE FROM interactions WHERE id = ?").run(id).changes > 0;
}

export type CompanyOutcome = "sent" | "viewed" | "replied" | "interview" | "rejected" | "offer";

export interface CompanyRollup {
  company: StoredCompany;
  /** Applications on record that involve this company (as employer or agency). */
  sent: number;
  /** Of those, how many were seen by the other side. */
  viewed: number;
  /** Of those, how many got an answer from a person (an automatic confirmation does not count; a rejection does). */
  replied: number;
  /** Of those, how many were turned down. */
  rejected: number;
  lastOutcome: { outcome: CompanyOutcome; at: string; gigKey: string } | null;
  /** The applications counted, newest first. */
  gigKeys: string[];
  /**
   * How the company screens with assessments (PANT-1966): every invite on
   * record for its applications or under its name, oldest first, with the
   * kind and the application's step when it came. `algorithmQuizSteps` lists
   * the steps at which it sent an algorithmic puzzle or multiple-choice quiz.
   */
  assessments: {
    invites: Array<Pick<AssessmentHistoryEntry, "gigKey" | "kind" | "step" | "beforeConversation" | "observedAt" | "decision">>;
    algorithmQuizSteps: string[];
  };
}

/**
 * What happened to the applications that involve a company or agency.
 *
 * An application involves the company when its gig names the company, when
 * the company is linked to it (linkCompanyToApplication(): this is how an
 * agency's postings for other employers are counted), when one of the
 * company's people is linked to it, or when an interaction attached to the
 * company names it. Only applications on record (the applications ledger)
 * are counted; the ledger and the gigs are read through their own store
 * functions.
 */
export function companyRollup(companyId: number, opts: DbOption = {}): CompanyRollup | undefined {
  const db = open(opts);
  const company = getCompany({ id: companyId }, { db });
  if (!company) return undefined;

  const linked = new Set<string>();
  const add = (rows: unknown): void => {
    for (const row of rows as Array<{ gig_key: string | null }>) if (row.gig_key) linked.add(row.gig_key);
  };
  add(db.prepare("SELECT gig_key FROM company_applications WHERE company_id = ?").all(companyId));
  add(db.prepare("SELECT pa.gig_key FROM person_applications pa JOIN people p ON p.id = pa.person_id WHERE p.company_id = ?").all(companyId));
  add(db.prepare("SELECT DISTINCT gig_key FROM interactions WHERE company_id = ? AND gig_key IS NOT NULL").all(companyId));

  const applications = listApplications({ db }).filter((application) => {
    if (linked.has(application.gigKey)) return true;
    const gig = getGig(application.gigKey, { db });
    return !!gig?.company && companyMemoryKey(gig.company) === company.key;
  });

  const viewed = new Set<string>();
  const replied = new Set<string>();
  const rejected = new Set<string>();
  const events: Array<{ outcome: CompanyOutcome; at: string; gigKey: string }> = [];
  const applicationKeys = new Set(applications.map((application) => application.gigKey));
  for (const entry of listStageHistory({}, { db })) {
    if (!applicationKeys.has(entry.gigKey)) continue;
    const outcome = entry.kind === "event" ? entry.event : entry.toStage;
    switch (outcome) {
      case "viewed":
        viewed.add(entry.gigKey);
        break;
      case "rejected":
        rejected.add(entry.gigKey);
        break;
      case "screen":
      case "interview":
      case "offer":
        replied.add(entry.gigKey);
        break;
      default:
        continue;
    }
    events.push({ outcome: outcome === "screen" ? "interview" : outcome, at: entry.at, gigKey: entry.gigKey });
  }
  for (const application of applications) {
    const gigKey = application.gigKey;
    events.push({ outcome: "sent", at: application.submittedAt, gigKey });
    for (const interaction of listInteractions({ gigKeys: [gigKey] }, { db })) {
      if (interaction.kind === "application-viewed" || interaction.outcome === "viewed") {
        viewed.add(gigKey);
        events.push({ outcome: "viewed", at: interaction.occurredAt, gigKey });
      } else if (interaction.outcome === "rejected") {
        rejected.add(gigKey);
        replied.add(gigKey);
        events.push({ outcome: "rejected", at: interaction.occurredAt, gigKey });
      } else if (INBOUND_KINDS.has(interaction.kind) && interaction.outcome !== "confirmation") {
        replied.add(gigKey);
        const outcome: CompanyOutcome = interaction.outcome === "offer" ? "offer" : interaction.kind === "interview" || interaction.outcome === "interview" ? "interview" : "replied";
        events.push({ outcome, at: interaction.occurredAt, gigKey });
      }
    }
    if (!rejected.has(gigKey) && getGig(gigKey, { db })?.outcomeReason === "rejected") rejected.add(gigKey);
  }
  events.sort((a, b) => b.at.localeCompare(a.at));

  return {
    company,
    sent: applications.length,
    viewed: viewed.size,
    replied: replied.size,
    rejected: rejected.size,
    lastOutcome: events[0] ?? null,
    gigKeys: applications.map((a) => a.gigKey),
    assessments: companyAssessments(company.key, applicationKeys, db),
  };
}

function companyAssessments(key: string, gigKeys: ReadonlySet<string>, db: ReturnType<typeof open>): CompanyRollup["assessments"] {
  const invites = listAssessmentHistory({ db })
    .filter((entry) => (entry.gigKey && gigKeys.has(entry.gigKey)) || (entry.company && companyMemoryKey(entry.company) === key))
    .map(({ gigKey, kind, step, beforeConversation, observedAt, decision }) => ({ gigKey, kind, step, beforeConversation, observedAt, decision }));
  const steps = invites
    .filter((invite) => invite.kind === "algorithmic" || invite.kind === "multiple-choice")
    .map((invite) => invite.beforeConversation ? `${invite.step ?? "unknown"} (before any conversation)` : invite.step ?? "unknown");
  return { invites, algorithmQuizSteps: [...new Set(steps)] };
}

/** A rollup for every company on record, most applications first. */
export function listCompanyRollups(opts: DbOption = {}): CompanyRollup[] {
  const db = open(opts);
  return listCompanies({ db })
    .map((company) => companyRollup(company.id, { db })!)
    .sort((a, b) => b.sent - a.sent || a.company.name.localeCompare(b.company.name));
}

/** The companies tied to one application: any linked to it, and the gig's own company if it is on record. */
export function companiesForApplication(gigKey: string, opts: DbOption = {}): Array<StoredCompany & { relation: "employer" | "agency" }> {
  const db = open(opts);
  const found = new Map<number, StoredCompany & { relation: "employer" | "agency" }>();
  const rows = db
    .prepare("SELECT c.*, ca.relation AS relation FROM company_applications ca JOIN companies c ON c.id = ca.company_id WHERE ca.gig_key = ? ORDER BY ca.created_at, c.id")
    .all(gigKey) as unknown as Array<CompanyRow & { relation: "employer" | "agency" }>;
  for (const row of rows) found.set(row.id, { ...toCompany(row), relation: row.relation });
  const gigCompany = getGig(gigKey, { db })?.company;
  const own = gigCompany ? getCompany({ name: gigCompany }, { db }) : undefined;
  if (own && !found.has(own.id)) found.set(own.id, { ...own, relation: "employer" });
  return [...found.values()];
}

/** Gig keys whose stored company matches this company's key. */
export function gigKeysForCompany(companyId: number, opts: DbOption = {}): string[] {
  const db = open(opts);
  const company = getCompany({ id: companyId }, { db });
  if (!company) return [];
  return listGigs({}, { db })
    .filter((gig) => gig.company && companyMemoryKey(gig.company) === company.key)
    .map((gig) => gig.key);
}

export const WARMTH_TIERS = ["close", "warm", "acquaintance", "dormant", "never-met"] as const;
export type WarmthTier = (typeof WARMTH_TIERS)[number];
export type ConnectionDegree = 1 | 2 | 3;

/** How the owner knows a person. Every field is null until someone says it. */
export interface RelationshipContext {
  personId: number;
  /** 1 = a direct connection, 2 = a connection of a connection, 3 = further. */
  connectionDegree: ConnectionDegree | null;
  degreeSource: string | null;
  /** In the owner's words: "worked together at X", "met at a meetup". */
  howKnown: string | null;
  warmthTier: WarmthTier | null;
  /** Something both share that an outreach can mention: a past team, a school, a community. */
  sharedContext: string | null;
  relationshipNotes: string | null;
  updatedAt: string | null;
}

interface RelationshipRow {
  person_id: number;
  connection_degree: number | null;
  degree_source: string | null;
  how_known: string | null;
  warmth_tier: string | null;
  shared_context: string | null;
  relationship_notes: string | null;
  updated_at: string;
}

function emptyRelationship(personId: number): RelationshipContext {
  return { personId, connectionDegree: null, degreeSource: null, howKnown: null, warmthTier: null, sharedContext: null, relationshipNotes: null, updatedAt: null };
}

/** How the owner knows this person; all fields null when nothing is on record. */
export function getRelationshipContext(personId: number, opts: DbOption = {}): RelationshipContext {
  const row = open(opts).prepare("SELECT * FROM person_relationships WHERE person_id = ?").get(personId) as unknown as RelationshipRow | undefined;
  if (!row) return emptyRelationship(personId);
  return {
    personId,
    connectionDegree: row.connection_degree as ConnectionDegree | null,
    degreeSource: row.degree_source,
    howKnown: row.how_known,
    warmthTier: row.warmth_tier as WarmthTier | null,
    sharedContext: row.shared_context,
    relationshipNotes: row.relationship_notes,
    updatedAt: row.updated_at,
  };
}

export interface RelationshipContextInput {
  connectionDegree?: ConnectionDegree | null;
  degreeSource?: string | null;
  howKnown?: string | null;
  warmthTier?: WarmthTier | null;
  sharedContext?: string | null;
  relationshipNotes?: string | null;
}

/** Saves what the owner said about how they know a person. Given values replace stored ones, null clears one, omitted values are kept. */
export function setRelationshipContext(personId: number, input: RelationshipContextInput, opts: DbOption & { now?: string } = {}): RelationshipContext {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  if (input.warmthTier && !WARMTH_TIERS.includes(input.warmthTier)) throw new Error(`people memory: "${input.warmthTier}" is not a warmth tier`);
  if (input.connectionDegree != null && ![1, 2, 3].includes(input.connectionDegree)) throw new Error("people memory: a connection degree is 1, 2 or 3");
  return withTransaction(db, () => {
    if (!db.prepare("SELECT 1 FROM people WHERE id = ?").get(personId)) throw new Error(`people memory: no person with id ${personId}`);
    const current = getRelationshipContext(personId, { db });
    const pick = <T>(given: T | null | undefined, stored: T | null): T | null => {
      if (given === undefined) return stored;
      if (typeof given === "string") return (given.trim() || null) as T | null;
      return given;
    };
    const degree = pick(input.connectionDegree, current.connectionDegree);
    const next = {
      degree,
      degreeSource: input.connectionDegree === undefined ? pick(input.degreeSource, current.degreeSource)
        : degree === null ? null : (pick(input.degreeSource, null) ?? "owner"),
      howKnown: pick(input.howKnown, current.howKnown),
      warmthTier: pick(input.warmthTier, current.warmthTier),
      sharedContext: pick(input.sharedContext, current.sharedContext),
      relationshipNotes: pick(input.relationshipNotes, current.relationshipNotes),
    };
    db.prepare(
      `INSERT INTO person_relationships (person_id, connection_degree, degree_source, how_known, warmth_tier, shared_context, relationship_notes, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(person_id) DO UPDATE SET connection_degree = excluded.connection_degree, degree_source = excluded.degree_source,
         how_known = excluded.how_known, warmth_tier = excluded.warmth_tier, shared_context = excluded.shared_context,
         relationship_notes = excluded.relationship_notes, updated_at = excluded.updated_at`,
    ).run(personId, next.degree, next.degreeSource, next.howKnown, next.warmthTier, next.sharedContext, next.relationshipNotes, now);
    return getRelationshipContext(personId, { db });
  });
}

/**
 * The canonical handle for a LinkedIn profile link ("linkedin.com/in/<slug>"),
 * so the same profile seen as a full URL, with a query string or without
 * "www." is one handle. Anything that is not a profile link is returned
 * trimmed and lower-cased.
 */
export function linkedinProfileHandle(value: string): string {
  const match = /(?:^|\/\/|\.)linkedin\.com\/(?:in|pub)\/([^/?#\s]+)/i.exec(value.trim());
  return match ? `linkedin.com/in/${decodeURIComponent(match[1]!).toLowerCase()}` : value.trim().toLowerCase();
}

export interface NetworkConnectionInput {
  name: string;
  role?: string;
  company?: UpsertCompanyInput;
  /** Their LinkedIn profile link; it identifies the person across captures. */
  profileUrl?: string;
  handles?: PersonHandle[];
  degree: ConnectionDegree;
  /** Where the connection was seen: "linkedin", a board id, "owner". */
  source: string;
  /** An application this person is relevant to, and how (default "contact"). */
  gigKey?: string;
  relation?: string;
}

/**
 * Saves a connection found on a network (a LinkedIn "people you know at"
 * list, a hiring-team box) without creating a second row for someone
 * already on record: the person is matched by profile link, any other
 * handle, then by name and company, exactly as upsertPerson() does. The
 * degree only ever moves closer (a 1st-degree tie is never downgraded by a
 * later 2nd-degree sighting), and the owner's own words are never touched.
 */
export function recordNetworkConnection(input: NetworkConnectionInput, opts: DbOption & { now?: string } = {}): { person: StoredPerson; relationship: RelationshipContext; created: boolean } {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const source = input.source.trim();
  if (!source) throw new Error("people memory: a connection needs its source");
  const handles = [...(input.handles ?? [])];
  if (input.profileUrl) handles.push({ channel: "linkedin", handle: linkedinProfileHandle(input.profileUrl) });
  return withTransaction(db, () => {
    // An earlier save may hold the same profile as a raw link.
    const raw = input.profileUrl ? findPersonByHandle({ channel: "linkedin", handle: input.profileUrl }, { db }) : undefined;
    const before = (db.prepare("SELECT max(id) AS id FROM people").get() as { id: number | null }).id ?? 0;
    const person = upsertPerson(
      {
        id: raw?.id,
        name: input.name,
        role: input.role,
        company: input.company,
        handles,
        applications: input.gigKey ? [{ gigKey: input.gigKey, relation: input.relation ?? "contact" }] : undefined,
      },
      { db, now },
    );
    const current = getRelationshipContext(person.id, { db });
    const relationship = current.connectionDegree !== null && current.connectionDegree <= input.degree
      ? current
      : setRelationshipContext(person.id, { connectionDegree: input.degree, degreeSource: source }, { db, now });
    return { person: getPerson(person.id, { db })!, relationship, created: person.id > before };
  });
}
