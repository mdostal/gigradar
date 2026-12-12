// Experience Graph store (PANT-2011, v2 in PANT-2178): one queryable graph
// of the owner's career. Projects, employers, roles, clients, skills (with a
// version timeline), domains, deployments, outcomes, and the learning side
// (education, coursework, concepts, methodologies, certifications,
// milestones) are nodes; how they relate is typed edges, including
// `cross_knowledge` and `transfers_to` edges that say which experience
// transfers where and why. Every node, edge and skill version can carry
// evidence: the document, repo, site or owner answer it came from, with the
// exact passage.
//
// Nodes and edges are bi-temporal: `validFrom`/`validTo` say when a fact
// was true, `recordedAt`/`invalidatedAt` when the graph learned it and when
// it stopped believing it. A superseded fact is invalidated, never deleted.
// Skills, concepts and methodologies also carry a fluency tier and a
// last-practiced date, from which freshness is computed on read
// (freshness.ts).
//
// This module owns its tables (schema.ts) but not the database: the host
// plugs its connection in through storage.ts. It imports nothing from the
// host application, so it can be lifted out as is (see the boundary test).
//
// The graph records only what is known. There is no "does not have" row:
// a fact nobody stated is absent from the graph, and readers must treat
// absence as unknown, never as a negative (see assessKnowledge() in
// src/lib/career-graph/query.ts).
//
// Everything here is the owner's personal data. It lives only in the
// owner's database.
import type { DatabaseSync } from "node:sqlite";

import { computeFreshness, type Freshness } from "./freshness.js";
import {
  CONFIRMATION_STATES,
  FLUENCY_TIERS,
  RATIONALE_RELATIONS,
  ensureCareerGraphSchema,
  type CareerEdgeRelation,
  type CareerEvidenceKind,
  type CareerEvidenceStance,
  type CareerFacet,
  type CareerNodeKind,
  type ConfirmationState,
  type FluencyTier,
} from "./schema.js";
import { inTransaction as withTransaction, resolveDb, type DbOption } from "./storage.js";
import { foldText, keyTokens } from "../store/text-key.js";

export * from "./schema.js";
export type { DbOption } from "./storage.js";

/** True when this evidence backs its node as direct experience. */
export function backsDirectly(evidence: Pick<CareerEvidence, "stance">): boolean {
  return evidence.stance === null || evidence.stance === "affirms";
}

function open(opts: DbOption): DatabaseSync {
  const db = resolveDb(opts);
  ensureCareerGraphSchema(db);
  return db;
}

const LEGAL_SUFFIX = /(?: (?:inc|incorporated|llc|llp|ltd|limited|corp|corporation|co|company|plc|gmbh|ag|sa|bv|pty))+$/;

/** The key two spellings of one name share. An employer or client also loses its legal suffix ("Northwind Ltd." is "Northwind"). */
export function careerNodeKey(kind: CareerNodeKind, name: string): string {
  const key = keyTokens(foldText(name.normalize("NFKC"))).join(" ") || name.trim().toLowerCase();
  return kind === "employer" || kind === "client" ? key.replace(LEGAL_SUFFIX, "") || key : key;
}

export type CareerAttributes = Record<string, string | number | boolean | null | string[]>;

/** Bi-temporal and confirmation fields shared by nodes and edges (PANT-2178). */
export interface CareerTemporal {
  /** When the fact became true in the owner's life (ISO date, partial allowed: "2019", "2019-05"). */
  validFrom: string | null;
  /** When it stopped being true; null while it still is, or when unknown. */
  validTo: string | null;
  /** When the graph first recorded it. */
  recordedAt: string;
  /** When the graph stopped believing it (superseded or retracted); null while current. */
  invalidatedAt: string | null;
  /** The row this one replaced, if any. */
  supersedesId: number | null;
  /** External references backing it (document hash, URL, ticket...), beside the evidence rows. */
  evidenceRefs: string[];
  /** 0..1 when someone rated it; null when unrated. */
  confidence: number | null;
  confirmationState: ConfirmationState;
}

export interface CareerNode extends CareerTemporal {
  id: number;
  kind: CareerNodeKind;
  key: string;
  name: string;
  summary: string | null;
  attributes: CareerAttributes;
  fluencyTier: FluencyTier | null;
  lastPracticedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CareerEdge extends CareerTemporal {
  id: number;
  fromId: number;
  toId: number;
  relation: CareerEdgeRelation;
  rationale: string | null;
  /** transfers_to: the ESCO / O*NET concept that bridges the two ends, when known. */
  bridgeRef: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CareerSkillVersion {
  id: number;
  skillId: number;
  version: string;
  start: string | null;
  end: string | null;
  note: string | null;
}

export interface CareerEvidence {
  id: number;
  target: string;
  sourceKind: CareerEvidenceKind;
  source: string;
  passage: string;
  offset: number | null;
  documentHash: string | null;
  ownerConfirmed: boolean;
  /** Set on an owner's answer: whether it affirms the node. Null for a source's own passage (see backsDirectly()). */
  stance: CareerEvidenceStance | null;
  createdAt: string;
}

export interface CareerFacetValue {
  nodeId: number;
  facet: CareerFacet;
  status: "answered" | "skipped";
  value: string | null;
  source: string;
  updatedAt: string;
}

export type EvidenceInput = {
  sourceKind: CareerEvidenceKind;
  source: string;
  passage: string;
  offset?: number | null;
  documentHash?: string | null;
  ownerConfirmed?: boolean;
  stance?: CareerEvidenceStance | null;
};

type TemporalRow = {
  valid_from: string | null;
  valid_to: string | null;
  recorded_at: string | null;
  invalidated_at: string | null;
  supersedes_id: number | null;
  evidence_refs: string;
  confidence: number | null;
  confirmation_state: ConfirmationState;
};
type NodeRow = TemporalRow & { id: number; kind: CareerNodeKind; key: string; name: string; summary: string | null; attributes: string; fluency_tier: FluencyTier | null; last_practiced_at: string | null; created_at: string; updated_at: string };
type EdgeRow = TemporalRow & { id: number; from_id: number; to_id: number; relation: CareerEdgeRelation; rationale: string | null; bridge_ref: string | null; created_at: string; updated_at: string };
type EvidenceRow = { id: number; target: string; source_kind: CareerEvidenceKind; source: string; passage: string; offset: number | null; document_hash: string | null; owner_confirmed: number; stance: CareerEvidenceStance | null; created_at: string };
type VersionRow = { id: number; skill_id: number; version: string; start: string | null; end: string | null; note: string | null };
type FacetRow = { node_id: number; facet: CareerFacet; status: "answered" | "skipped"; value: string | null; source: string; updated_at: string };

function parseAttributes(text: string): CareerAttributes {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as CareerAttributes) : {};
  } catch {
    return {};
  }
}

function parseRefs(text: string | null): string[] {
  try {
    const value = JSON.parse(text ?? "[]") as unknown;
    return Array.isArray(value) ? value.filter((ref): ref is string => typeof ref === "string") : [];
  } catch {
    return [];
  }
}

const toTemporal = (row: TemporalRow & { created_at: string }): CareerTemporal => ({
  validFrom: row.valid_from,
  validTo: row.valid_to,
  recordedAt: row.recorded_at ?? row.created_at,
  invalidatedAt: row.invalidated_at,
  supersedesId: row.supersedes_id,
  evidenceRefs: parseRefs(row.evidence_refs),
  confidence: row.confidence,
  confirmationState: row.confirmation_state,
});
const toNode = (row: NodeRow): CareerNode => ({
  id: row.id,
  kind: row.kind,
  key: row.key,
  name: row.name,
  summary: row.summary,
  attributes: parseAttributes(row.attributes),
  ...toTemporal(row),
  fluencyTier: row.fluency_tier,
  lastPracticedAt: row.last_practiced_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});
const toEdge = (row: EdgeRow): CareerEdge => ({
  id: row.id,
  fromId: row.from_id,
  toId: row.to_id,
  relation: row.relation,
  rationale: row.rationale,
  bridgeRef: row.bridge_ref,
  ...toTemporal(row),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});
const toEvidence = (row: EvidenceRow): CareerEvidence => ({
  id: row.id,
  target: row.target,
  sourceKind: row.source_kind,
  source: row.source,
  passage: row.passage,
  offset: row.offset,
  documentHash: row.document_hash,
  ownerConfirmed: row.owner_confirmed === 1,
  stance: row.stance ?? null,
  createdAt: row.created_at,
});
const toVersion = (row: VersionRow): CareerSkillVersion => ({
  id: row.id,
  skillId: row.skill_id,
  version: row.version,
  start: row.start,
  end: row.end,
  note: row.note,
});
const toFacet = (row: FacetRow): CareerFacetValue => ({
  nodeId: row.node_id,
  facet: row.facet,
  status: row.status,
  value: row.value,
  source: row.source,
  updatedAt: row.updated_at,
});

type WriteOpts = DbOption & { now?: string };

const PARTIAL_DATE = /^\d{4}(?:-\d{2}(?:-\d{2}(?:[T ][0-9:.]+(?:Z|[+-]\d{2}:?\d{2})?)?)?)?$/;

/** A partial ISO date ("2019", "2019-05", "2019-05-04", or a timestamp), trimmed; throws on anything else. */
function readDate(value: string | null | undefined, field: string): string | null {
  const text = value?.trim();
  if (!text) return null;
  if (!PARTIAL_DATE.test(text)) throw new Error(`"${field}" must be an ISO date such as 2019, 2019-05 or 2019-05-04, not "${text}"`);
  return text;
}

/** Compares two partial dates at the precision they share: "2019" and "2019-05" are equal. */
export function comparePartialDates(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  return a.slice(0, n).localeCompare(b.slice(0, n));
}

/** A dated `start`/`end` attribute, used as valid time when none is given. */
function dateAttribute(attributes: CareerAttributes, field: "start" | "end"): string | null {
  const value = attributes[field];
  return typeof value === "string" && PARTIAL_DATE.test(value.trim()) ? value.trim() : null;
}

/** The higher of two confirmation states: a write never lowers one. */
export function strongerConfirmation(a: ConfirmationState, b: ConfirmationState | null | undefined): ConfirmationState {
  if (!b) return a;
  return CONFIRMATION_STATES.indexOf(b) > CONFIRMATION_STATES.indexOf(a) ? b : a;
}

/** Bi-temporal, confirmation and mastery fields a write may give. Left out or null keeps the stored value. */
export interface CareerTemporalInput {
  validFrom?: string | null;
  validTo?: string | null;
  confidence?: number | null;
  confirmationState?: ConfirmationState | null;
  /** Added to the stored references; never removes one. */
  evidenceRefs?: string[] | null;
}

export interface CareerNodeInput extends CareerTemporalInput {
  kind: CareerNodeKind;
  name: string;
  summary?: string | null;
  attributes?: CareerAttributes;
  fluencyTier?: FluencyTier | null;
  /** Only ever moves later: an older date than the stored one is ignored. */
  lastPracticedAt?: string | null;
}

function checkTemporal(input: CareerTemporalInput & { fluencyTier?: FluencyTier | null }): void {
  if (input.confidence !== undefined && input.confidence !== null && !(input.confidence >= 0 && input.confidence <= 1)) {
    throw new Error("confidence must be between 0 and 1");
  }
  if (input.confirmationState && !CONFIRMATION_STATES.includes(input.confirmationState)) {
    throw new Error(`confirmationState must be one of ${CONFIRMATION_STATES.join(", ")}`);
  }
  if (input.fluencyTier && !FLUENCY_TIERS.includes(input.fluencyTier)) throw new Error(`fluencyTier must be one of ${FLUENCY_TIERS.join(", ")}`);
}

const mergeRefs = (stored: string[], given: string[] | null | undefined) => [...new Set([...stored, ...(given ?? []).map((ref) => ref.trim()).filter(Boolean)])];

function checkValidRange(validFrom: string | null, validTo: string | null): void {
  if (validFrom && validTo && comparePartialDates(validFrom, validTo) > 0) throw new Error(`validFrom ${validFrom} is after validTo ${validTo}`);
}

/**
 * Adds a node, or finds the one with the same kind and key. Attributes are
 * merged: a key given here replaces the stored value, a key not given is
 * kept, and a `null` value is ignored (a missing fact never erases a known
 * one). A summary given replaces the stored one. The same holds for the
 * v2 fields: valid time, tier and confidence given replace, null keeps;
 * evidence references are added; the confirmation state only rises and
 * `lastPracticedAt` only moves later. A dated `start`/`end` attribute
 * fills an unset valid time.
 */
export function upsertCareerNode(input: CareerNodeInput, opts: WriteOpts = {}): CareerNode {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const name = input.name.trim();
  if (!name) throw new Error("A career node needs a name");
  checkTemporal(input);
  const key = careerNodeKey(input.kind, name);
  const givenFrom = readDate(input.validFrom, "validFrom");
  const givenTo = readDate(input.validTo, "validTo");
  const givenPractice = readDate(input.lastPracticedAt, "lastPracticedAt");
  return withTransaction(db, () => {
    const existing = db.prepare("SELECT * FROM career_nodes WHERE kind = ? AND key = ?").get(input.kind, key) as NodeRow | undefined;
    const given = Object.fromEntries(Object.entries(input.attributes ?? {}).filter(([, value]) => value !== null && value !== undefined));
    const attributes = { ...(existing ? parseAttributes(existing.attributes) : {}), ...given };
    const validFrom = givenFrom ?? existing?.valid_from ?? dateAttribute(attributes, "start");
    const validTo = givenTo ?? existing?.valid_to ?? dateAttribute(attributes, "end");
    checkValidRange(validFrom, validTo);
    const stored = existing?.last_practiced_at ?? null;
    const lastPracticedAt = givenPractice && (!stored || comparePartialDates(givenPractice, stored) > 0 || givenPractice.length > stored.length) ? givenPractice : stored;
    const fields = {
      summary: input.summary?.trim() || existing?.summary || null,
      attributes: JSON.stringify(attributes),
      valid_from: validFrom,
      valid_to: validTo,
      evidence_refs: JSON.stringify(mergeRefs(existing ? parseRefs(existing.evidence_refs) : [], input.evidenceRefs)),
      confidence: input.confidence ?? existing?.confidence ?? null,
      confirmation_state: strongerConfirmation(existing?.confirmation_state ?? "inferred", input.confirmationState),
      fluency_tier: input.fluencyTier ?? existing?.fluency_tier ?? null,
      last_practiced_at: lastPracticedAt,
    };
    if (!existing) {
      const row = db
        .prepare(
          `INSERT INTO career_nodes (kind, key, name, summary, attributes, valid_from, valid_to, evidence_refs, confidence, confirmation_state,
             fluency_tier, last_practiced_at, recorded_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        )
        .get(input.kind, key, name, fields.summary, fields.attributes, fields.valid_from, fields.valid_to, fields.evidence_refs, fields.confidence,
          fields.confirmation_state, fields.fluency_tier, fields.last_practiced_at, now, now, now) as NodeRow;
      return toNode(row);
    }
    const row = db
      .prepare(
        `UPDATE career_nodes SET summary = ?, attributes = ?, valid_from = ?, valid_to = ?, evidence_refs = ?, confidence = ?, confirmation_state = ?,
           fluency_tier = ?, last_practiced_at = ?, updated_at = ? WHERE id = ? RETURNING *`,
      )
      .get(fields.summary, fields.attributes, fields.valid_from, fields.valid_to, fields.evidence_refs, fields.confidence, fields.confirmation_state,
        fields.fluency_tier, fields.last_practiced_at, now, existing.id) as NodeRow;
    return toNode(row);
  });
}

export function getCareerNode(id: number, opts: DbOption = {}): CareerNode | null {
  const row = open(opts).prepare("SELECT * FROM career_nodes WHERE id = ?").get(id) as NodeRow | undefined;
  return row ? toNode(row) : null;
}

export function findCareerNode(kind: CareerNodeKind, name: string, opts: DbOption = {}): CareerNode | null {
  const row = open(opts).prepare("SELECT * FROM career_nodes WHERE kind = ? AND key = ?").get(kind, careerNodeKey(kind, name)) as NodeRow | undefined;
  return row ? toNode(row) : null;
}

/**
 * Bi-temporal filters. `validAt` keeps what was true at that date (valid
 * time; an unset bound is open). `knownAt` keeps what the graph believed at
 * that instant (transaction time). `current` drops invalidated rows. With
 * none given, every row is returned, as before v2.
 */
export interface TemporalFilter {
  validAt?: string;
  knownAt?: string;
  current?: boolean;
}

/** True when a node or edge passes a TemporalFilter. */
export function matchesTemporal(row: CareerTemporal, filter: TemporalFilter): boolean {
  if (filter.current && row.invalidatedAt) return false;
  if (filter.validAt) {
    if (row.validFrom && comparePartialDates(row.validFrom, filter.validAt) > 0) return false;
    if (row.validTo && comparePartialDates(row.validTo, filter.validAt) < 0) return false;
  }
  if (filter.knownAt) {
    if (row.recordedAt > filter.knownAt) return false;
    if (row.invalidatedAt && row.invalidatedAt <= filter.knownAt) return false;
  }
  return true;
}

export function listCareerNodes(filter: { kind?: CareerNodeKind } & TemporalFilter = {}, opts: DbOption = {}): CareerNode[] {
  const db = open(opts);
  const rows = (filter.kind
    ? db.prepare("SELECT * FROM career_nodes WHERE kind = ? ORDER BY name COLLATE NOCASE").all(filter.kind)
    : db.prepare("SELECT * FROM career_nodes ORDER BY kind, name COLLATE NOCASE").all()) as unknown as NodeRow[];
  return rows.map(toNode).filter((node) => matchesTemporal(node, filter));
}

/**
 * Marks a node as no longer believed (transaction time), keeping the row
 * and everything attached to it. With `supersededBy`, that node records
 * this one as the one it replaced. Invalidating again keeps the first date.
 */
export function invalidateCareerNode(id: number, input: { supersededBy?: number } = {}, opts: WriteOpts = {}): CareerNode {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  return withTransaction(db, () => {
    if (input.supersededBy === id) throw new Error("A career node cannot supersede itself");
    if (input.supersededBy !== undefined) {
      const changed = db.prepare("UPDATE career_nodes SET supersedes_id = ?, updated_at = ? WHERE id = ?").run(id, now, input.supersededBy).changes;
      if (!changed) throw new Error(`No career node with id ${input.supersededBy}`);
    }
    const row = db
      .prepare("UPDATE career_nodes SET invalidated_at = COALESCE(invalidated_at, ?), updated_at = ? WHERE id = ? RETURNING *")
      .get(now, now, id) as NodeRow | undefined;
    if (!row) throw new Error(`No career node with id ${id}`);
    return toNode(row);
  });
}

/** Adds (or finds) the node that replaces `oldId` and invalidates the old one, in one transaction. */
export function supersedeCareerNode(oldId: number, input: CareerNodeInput, opts: WriteOpts = {}): { node: CareerNode; superseded: CareerNode } {
  const db = open(opts);
  return withTransaction(db, () => {
    const node = upsertCareerNode(input, { ...opts, db });
    if (node.id === oldId) throw new Error("The replacement has the same kind and name as the node it supersedes; update it instead");
    const superseded = invalidateCareerNode(oldId, { supersededBy: node.id }, { ...opts, db });
    return { node: getCareerNode(node.id, { db })!, superseded };
  });
}

/**
 * Adds an edge, or updates the existing one: a rationale or bridge given
 * replaces the stored one, the v2 fields merge as on nodes. A
 * cross_knowledge or transfers_to edge needs a rationale.
 */
export function linkCareerNodes(
  input: { fromId: number; toId: number; relation: CareerEdgeRelation; rationale?: string | null; bridgeRef?: string | null } & CareerTemporalInput,
  opts: WriteOpts = {},
): CareerEdge {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const rationale = input.rationale?.trim() || null;
  const bridgeRef = input.bridgeRef?.trim() || null;
  checkTemporal(input);
  const givenFrom = readDate(input.validFrom, "validFrom");
  const givenTo = readDate(input.validTo, "validTo");
  if (input.fromId === input.toId) throw new Error("A career edge cannot link a node to itself");
  return withTransaction(db, () => {
    for (const id of [input.fromId, input.toId]) {
      if (!db.prepare("SELECT 1 FROM career_nodes WHERE id = ?").get(id)) throw new Error(`No career node with id ${id}`);
    }
    const existing = db
      .prepare("SELECT * FROM career_edges WHERE from_id = ? AND to_id = ? AND relation = ?")
      .get(input.fromId, input.toId, input.relation) as EdgeRow | undefined;
    const fields = {
      rationale: rationale ?? existing?.rationale ?? null,
      bridge_ref: bridgeRef ?? existing?.bridge_ref ?? null,
      valid_from: givenFrom ?? existing?.valid_from ?? null,
      valid_to: givenTo ?? existing?.valid_to ?? null,
      evidence_refs: JSON.stringify(mergeRefs(existing ? parseRefs(existing.evidence_refs) : [], input.evidenceRefs)),
      confidence: input.confidence ?? existing?.confidence ?? null,
      confirmation_state: strongerConfirmation(existing?.confirmation_state ?? "inferred", input.confirmationState),
    };
    if (RATIONALE_RELATIONS.includes(input.relation) && !fields.rationale) {
      throw new Error(`A ${input.relation} edge needs a rationale: why this experience transfers`);
    }
    checkValidRange(fields.valid_from, fields.valid_to);
    if (!existing) {
      return toEdge(db
        .prepare(
          `INSERT INTO career_edges (from_id, to_id, relation, rationale, bridge_ref, valid_from, valid_to, evidence_refs, confidence, confirmation_state,
             recorded_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        )
        .get(input.fromId, input.toId, input.relation, fields.rationale, fields.bridge_ref, fields.valid_from, fields.valid_to, fields.evidence_refs,
          fields.confidence, fields.confirmation_state, now, now, now) as EdgeRow);
    }
    return toEdge(db
      .prepare(
        `UPDATE career_edges SET rationale = ?, bridge_ref = ?, valid_from = ?, valid_to = ?, evidence_refs = ?, confidence = ?, confirmation_state = ?,
           updated_at = ? WHERE id = ? RETURNING *`,
      )
      .get(fields.rationale, fields.bridge_ref, fields.valid_from, fields.valid_to, fields.evidence_refs, fields.confidence, fields.confirmation_state,
        now, existing.id) as EdgeRow);
  });
}

/** Marks an edge as no longer believed, keeping it and its evidence. Invalidating again keeps the first date. */
export function invalidateCareerEdge(id: number, opts: WriteOpts = {}): CareerEdge {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const row = db
    .prepare("UPDATE career_edges SET invalidated_at = COALESCE(invalidated_at, ?), updated_at = ? WHERE id = ? RETURNING *")
    .get(now, now, id) as EdgeRow | undefined;
  if (!row) throw new Error(`No career edge with id ${id}`);
  return toEdge(row);
}

export function listCareerEdges(filter: { nodeId?: number; relation?: CareerEdgeRelation } & TemporalFilter = {}, opts: DbOption = {}): CareerEdge[] {
  const db = open(opts);
  const clauses: string[] = [];
  const params: Array<number | string> = [];
  if (filter.nodeId !== undefined) {
    clauses.push("(from_id = ? OR to_id = ?)");
    params.push(filter.nodeId, filter.nodeId);
  }
  if (filter.relation) {
    clauses.push("relation = ?");
    params.push(filter.relation);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  return (db.prepare(`SELECT * FROM career_edges ${where} ORDER BY id`).all(...params) as unknown as EdgeRow[])
    .map(toEdge)
    .filter((edge) => matchesTemporal(edge, filter));
}

/** Records one version of a skill on its timeline (e.g. Java 1.2 then Java 21). Dates given replace stored ones; null keeps them. */
export function upsertSkillVersion(
  input: { skillId: number; version: string; start?: string | null; end?: string | null; note?: string | null },
  opts: WriteOpts = {},
): CareerSkillVersion {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const version = input.version.trim();
  if (!version) throw new Error("A skill version needs a version");
  return withTransaction(db, () => {
    const skill = db.prepare("SELECT kind FROM career_nodes WHERE id = ?").get(input.skillId) as { kind: string } | undefined;
    if (skill?.kind !== "skill") throw new Error(`No skill node with id ${input.skillId}`);
    const row = db
      .prepare(
        `INSERT INTO career_skill_versions (skill_id, version, start, end, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(skill_id, version) DO UPDATE SET
           start = COALESCE(excluded.start, career_skill_versions.start),
           end = COALESCE(excluded.end, career_skill_versions.end),
           note = COALESCE(excluded.note, career_skill_versions.note),
           updated_at = excluded.updated_at
         RETURNING *`,
      )
      .get(input.skillId, version, input.start ?? null, input.end ?? null, input.note?.trim() || null, now, now) as VersionRow;
    return toVersion(row);
  });
}

export function listSkillVersions(skillId: number, opts: DbOption = {}): CareerSkillVersion[] {
  const rows = (open(opts).prepare("SELECT * FROM career_skill_versions WHERE skill_id = ?").all(skillId) as unknown as VersionRow[]).map(toVersion);
  // A timeline: dated versions by start, then undated ones, versions compared numerically ("8" before "17").
  return rows.sort(
    (a, b) =>
      (a.start === null ? 1 : 0) - (b.start === null ? 1 : 0) ||
      (a.start ?? "").localeCompare(b.start ?? "") ||
      a.version.localeCompare(b.version, undefined, { numeric: true }),
  );
}

export type EvidenceTarget = { nodeId: number } | { edgeId: number } | { versionId: number };
const targetKey = (target: EvidenceTarget) =>
  "nodeId" in target ? `node:${target.nodeId}` : "edgeId" in target ? `edge:${target.edgeId}` : `version:${target.versionId}`;

/**
 * Attaches evidence to a node, edge or skill version. The same source and
 * passage on the same target is stored once; storing it again with a stance
 * replaces the stance (the owner's latest reading of their own answer).
 */
export function addCareerEvidence(target: EvidenceTarget, input: EvidenceInput, opts: WriteOpts = {}): CareerEvidence {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const passage = input.passage.trim();
  if (!passage) throw new Error("Evidence needs a passage");
  const row = db
    .prepare(
      `INSERT INTO career_evidence (target, source_kind, source, passage, offset, document_hash, owner_confirmed, stance, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(target, source, passage) DO UPDATE SET
         owner_confirmed = MAX(career_evidence.owner_confirmed, excluded.owner_confirmed),
         stance = COALESCE(excluded.stance, career_evidence.stance)
       RETURNING *`,
    )
    .get(
      targetKey(target),
      input.sourceKind,
      input.source,
      passage,
      input.offset ?? null,
      input.documentHash ?? null,
      input.ownerConfirmed || input.sourceKind === "owner" ? 1 : 0,
      input.stance ?? null,
      now,
    ) as EvidenceRow;
  return toEvidence(row);
}

export function listCareerEvidence(target: EvidenceTarget, opts: DbOption = {}): CareerEvidence[] {
  return (open(opts).prepare("SELECT * FROM career_evidence WHERE target = ? ORDER BY id").all(targetKey(target)) as unknown as EvidenceRow[]).map(toEvidence);
}

/** Saves the owner's deep-dive answer for one facet of a node (or marks it skipped). Saving again replaces it. */
export function saveCareerFacet(
  input: { nodeId: number; facet: CareerFacet; status: "answered" | "skipped"; value?: string | null; source: string },
  opts: WriteOpts = {},
): CareerFacetValue {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  if (!db.prepare("SELECT 1 FROM career_nodes WHERE id = ?").get(input.nodeId)) throw new Error(`No career node with id ${input.nodeId}`);
  const value = input.status === "answered" ? input.value?.trim() || null : null;
  if (input.status === "answered" && !value) throw new Error("An answered facet needs a value");
  const row = db
    .prepare(
      `INSERT INTO career_facets (node_id, facet, status, value, source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(node_id, facet) DO UPDATE SET
         status = excluded.status, value = excluded.value, source = excluded.source, updated_at = excluded.updated_at
       RETURNING *`,
    )
    .get(input.nodeId, input.facet, input.status, value, input.source, now) as FacetRow;
  return toFacet(row);
}

export function listCareerFacets(nodeId: number, opts: DbOption = {}): CareerFacetValue[] {
  return (open(opts).prepare("SELECT * FROM career_facets WHERE node_id = ? ORDER BY facet").all(nodeId) as unknown as FacetRow[]).map(toFacet);
}

export interface CareerNodeDetail {
  node: CareerNode;
  /** Computed on read from the tier and the last practice (or end) date; see freshness.ts. */
  freshness: Freshness;
  evidence: CareerEvidence[];
  facets: CareerFacetValue[];
  versions: Array<CareerSkillVersion & { evidence: CareerEvidence[] }>;
  edges: Array<CareerEdge & { direction: "out" | "in"; other: Pick<CareerNode, "id" | "kind" | "name">; evidence: CareerEvidence[] }>;
}

/** One node with everything attached to it: evidence, facets, skill versions, and each edge with the node on its other end. */
export function getCareerNodeDetail(id: number, opts: DbOption & { now?: string } = {}): CareerNodeDetail | null {
  const node = getCareerNode(id, opts);
  if (!node) return null;
  const edges = listCareerEdges({ nodeId: id }, opts).flatMap((edge) => {
    const otherId = edge.fromId === id ? edge.toId : edge.fromId;
    const other = getCareerNode(otherId, opts);
    if (!other) return [];
    return [{
      ...edge,
      direction: edge.fromId === id ? ("out" as const) : ("in" as const),
      other: { id: other.id, kind: other.kind, name: other.name },
      evidence: listCareerEvidence({ edgeId: edge.id }, opts),
    }];
  });
  return {
    node,
    freshness: computeFreshness(node, opts.now ?? new Date()),
    evidence: listCareerEvidence({ nodeId: id }, opts),
    facets: listCareerFacets(id, opts),
    versions: node.kind === "skill"
      ? listSkillVersions(id, opts).map((version) => ({ ...version, evidence: listCareerEvidence({ versionId: version.id }, opts) }))
      : [],
    edges,
  };
}

/** Node counts by kind, edge counts by relation, and how many nodes carry owner-confirmed evidence. */
export function careerGraphStats(opts: DbOption = {}) {
  const db = open(opts);
  const nodes = Object.fromEntries(
    (db.prepare("SELECT kind, COUNT(*) AS n FROM career_nodes GROUP BY kind").all() as Array<{ kind: string; n: number }>).map((row) => [row.kind, row.n]),
  );
  const edges = Object.fromEntries(
    (db.prepare("SELECT relation, COUNT(*) AS n FROM career_edges GROUP BY relation").all() as Array<{ relation: string; n: number }>).map((row) => [row.relation, row.n]),
  );
  const { n: evidence } = db.prepare("SELECT COUNT(*) AS n FROM career_evidence").get() as { n: number };
  const { n: ownerConfirmedNodes } = db
    .prepare("SELECT COUNT(DISTINCT target) AS n FROM career_evidence WHERE owner_confirmed = 1 AND target LIKE 'node:%'")
    .get() as { n: number };
  return { nodes, edges, evidence, ownerConfirmedNodes };
}

/** Every evidence row, for search. */
export function listAllCareerEvidence(opts: DbOption = {}): CareerEvidence[] {
  return (open(opts).prepare("SELECT * FROM career_evidence ORDER BY id").all() as unknown as EvidenceRow[]).map(toEvidence);
}

/** Removes a node and, by cascade, its edges, versions and facets, plus evidence attached to them. */
export function removeCareerNode(id: number, opts: DbOption = {}): boolean {
  const db = open(opts);
  return withTransaction(db, () => {
    const edgeIds = (db.prepare("SELECT id FROM career_edges WHERE from_id = ? OR to_id = ?").all(id, id) as Array<{ id: number }>).map((row) => row.id);
    const versionIds = (db.prepare("SELECT id FROM career_skill_versions WHERE skill_id = ?").all(id) as Array<{ id: number }>).map((row) => row.id);
    const targets = [`node:${id}`, ...edgeIds.map((e) => `edge:${e}`), ...versionIds.map((v) => `version:${v}`)];
    for (const target of targets) db.prepare("DELETE FROM career_evidence WHERE target = ?").run(target);
    return db.prepare("DELETE FROM career_nodes WHERE id = ?").run(id).changes > 0;
  });
}

/** The edge `<fromId> <relation> <toId>`, if there is one. */
export function findCareerEdge(fromId: number, toId: number, relation: CareerEdgeRelation, opts: DbOption = {}): CareerEdge | null {
  const row = open(opts).prepare("SELECT * FROM career_edges WHERE from_id = ? AND to_id = ? AND relation = ?").get(fromId, toId, relation) as EdgeRow | undefined;
  return row ? toEdge(row) : null;
}

/** One version on a skill's timeline, if it is there. */
export function findSkillVersion(skillId: number, version: string, opts: DbOption = {}): CareerSkillVersion | null {
  const row = open(opts).prepare("SELECT * FROM career_skill_versions WHERE skill_id = ? AND version = ?").get(skillId, version.trim()) as VersionRow | undefined;
  return row ? toVersion(row) : null;
}

/** Removes one edge and the evidence attached to it. */
export function removeCareerEdge(id: number, opts: DbOption = {}): boolean {
  const db = open(opts);
  return withTransaction(db, () => {
    db.prepare("DELETE FROM career_evidence WHERE target = ?").run(`edge:${id}`);
    return db.prepare("DELETE FROM career_edges WHERE id = ?").run(id).changes > 0;
  });
}

/** Removes one skill version and the evidence attached to it. */
export function removeSkillVersion(id: number, opts: DbOption = {}): boolean {
  const db = open(opts);
  return withTransaction(db, () => {
    db.prepare("DELETE FROM career_evidence WHERE target = ?").run(`version:${id}`);
    return db.prepare("DELETE FROM career_skill_versions WHERE id = ?").run(id).changes > 0;
  });
}

/** Removes every evidence row from one source (e.g. one interview turn). Returns how many went. */
export function removeCareerEvidenceBySource(source: string, opts: DbOption = {}): number {
  return Number(open(opts).prepare("DELETE FROM career_evidence WHERE source = ?").run(source).changes);
}

/** Puts a facet back as it was: the given previous value, or no row at all when there was none. */
export function restoreCareerFacet(nodeId: number, facet: CareerFacet, previous: CareerFacetValue | null, opts: DbOption = {}): void {
  const db = open(opts);
  if (!previous) {
    db.prepare("DELETE FROM career_facets WHERE node_id = ? AND facet = ?").run(nodeId, facet);
    return;
  }
  db.prepare(
    `INSERT INTO career_facets (node_id, facet, status, value, source, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(node_id, facet) DO UPDATE SET status = excluded.status, value = excluded.value, source = excluded.source, updated_at = excluded.updated_at`,
  ).run(nodeId, facet, previous.status, previous.value, previous.source, previous.updatedAt);
}

/** Sets a node's summary outright, `null` included (upsertCareerNode never clears one). For putting back a summary a retracted owner turn replaced. */
export function setCareerNodeSummary(id: number, summary: string | null, opts: WriteOpts = {}): void {
  open(opts).prepare("UPDATE career_nodes SET summary = ?, updated_at = ? WHERE id = ?").run(summary?.trim() || null, opts.now ?? new Date().toISOString(), id);
}

/**
 * The owner confirmed what one source said (e.g. a staged interview
 * proposal): every evidence row from it becomes owner-confirmed and affirms
 * its target. Returns how many rows changed.
 */
export function confirmCareerEvidenceBySource(source: string, opts: DbOption = {}): number {
  return Number(open(opts).prepare("UPDATE career_evidence SET owner_confirmed = 1, stance = 'affirms' WHERE source = ?").run(source).changes);
}

/** Raises the given nodes and edges to `owner_confirmed` (the owner approved them); confirmation never goes down, so this only ever raises. */
export function confirmCareerRows(input: { nodeIds?: number[]; edgeIds?: number[] }, opts: WriteOpts = {}): void {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  withTransaction(db, () => {
    for (const id of new Set(input.nodeIds ?? [])) db.prepare("UPDATE career_nodes SET confirmation_state = 'owner_confirmed', updated_at = ? WHERE id = ?").run(now, id);
    for (const id of new Set(input.edgeIds ?? [])) db.prepare("UPDATE career_edges SET confirmation_state = 'owner_confirmed', updated_at = ? WHERE id = ?").run(now, id);
  });
}

/** One edge by id. */
export function getCareerEdge(id: number, opts: DbOption = {}): CareerEdge | null {
  const row = open(opts).prepare("SELECT * FROM career_edges WHERE id = ?").get(id) as EdgeRow | undefined;
  return row ? toEdge(row) : null;
}
