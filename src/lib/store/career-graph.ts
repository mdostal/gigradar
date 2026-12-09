// Career Knowledge Graph store (PANT-2011): one queryable graph of the
// owner's career. Projects, employers, roles, clients, skills (with a
// version timeline), domains, deployments and outcomes are nodes; how they
// relate is typed edges, including `cross_knowledge` edges that say which
// experience transfers to which domain and why. Every node, edge and skill
// version can carry evidence: the document, repo, site or owner answer it
// came from, with the exact passage.
//
// This module owns its tables and creates them on first use
// (ensureCareerGraphSchema()), like people.ts, so it depends on no other
// table. It is the only place that writes raw SQL against them; ingestion,
// the deep-dive interview and search live in src/lib/career-graph/.
//
// The graph records only what is known. There is no "does not have" row:
// a fact nobody stated is absent from the graph, and readers must treat
// absence as unknown, never as a negative (see assessKnowledge() in
// src/lib/career-graph/query.ts).
//
// Everything here is the owner's personal data. It lives only in the
// owner's database.
import type { DatabaseSync } from "node:sqlite";

import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";
import { foldText, keyTokens } from "./text-key.js";

export const CAREER_NODE_KINDS = [
  "project",
  "employer",
  "role",
  "client",
  "skill",
  "domain",
  "deployment",
  "outcome",
] as const;
export type CareerNodeKind = (typeof CAREER_NODE_KINDS)[number];

/**
 * Edge types. Direction reads as a sentence: `<from> <relation> <to>`.
 * - role_at: role -> employer
 * - client_of: client -> employer (the employer served the client)
 * - part_of: project -> employer | client | project
 * - uses_skill: project | role | employer | deployment -> skill
 * - in_domain: project | employer | client | role -> domain
 * - deployed_as: project -> deployment
 * - achieved: project | role -> outcome
 * - cross_knowledge: any node -> domain (or skill): transferable experience; needs a rationale
 * - related_to: anything else the owner wants linked
 */
export const CAREER_EDGE_RELATIONS = [
  "role_at",
  "client_of",
  "part_of",
  "uses_skill",
  "in_domain",
  "deployed_as",
  "achieved",
  "cross_knowledge",
  "related_to",
] as const;
export type CareerEdgeRelation = (typeof CAREER_EDGE_RELATIONS)[number];

/** Where a piece of evidence came from. `owner` is a statement the owner made (deep dive, MCP); `answer` is an applicant_answers row. */
export const CAREER_EVIDENCE_KINDS = ["document", "linkedin", "site", "repo", "answer", "owner"] as const;
export type CareerEvidenceKind = (typeof CAREER_EVIDENCE_KINDS)[number];

/**
 * What an owner's answer says about the node it names (PANT-2012). Only
 * evidence with no stance (a source's own passage) or `affirms` backs the
 * node as direct experience. `denies` (the owner said no), `transferable`
 * (the owner framed related work) and `unclear` keep the answer on the node
 * for the record without turning it into a claim of direct experience.
 */
export const CAREER_EVIDENCE_STANCES = ["affirms", "denies", "transferable", "unclear"] as const;
export type CareerEvidenceStance = (typeof CAREER_EVIDENCE_STANCES)[number];

/** True when this evidence backs its node as direct experience. */
export function backsDirectly(evidence: Pick<CareerEvidence, "stance">): boolean {
  return evidence.stance === null || evidence.stance === "affirms";
}

/** What the deep dive asks about. A facet holds the owner's answer, or `skipped` when the owner said it does not apply. */
export const CAREER_FACETS = [
  "summary",
  "architecture",
  "stack",
  "scale",
  "decisions",
  "outcomes",
  "links",
  "role",
  "dates",
  "domain",
] as const;
export type CareerFacet = (typeof CAREER_FACETS)[number];

export const CAREER_GRAPH_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS career_nodes (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     kind        TEXT NOT NULL CHECK (kind IN ('project','employer','role','client','skill','domain','deployment','outcome')),
     key         TEXT NOT NULL,              -- careerNodeKey(kind, name)
     name        TEXT NOT NULL,
     summary     TEXT,
     attributes  TEXT NOT NULL DEFAULT '{}', -- JSON: start, end, url, provider, metric, ...
     created_at  TEXT NOT NULL,
     updated_at  TEXT NOT NULL,
     UNIQUE (kind, key)
   )`,
  `CREATE TABLE IF NOT EXISTS career_edges (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     from_id     INTEGER NOT NULL REFERENCES career_nodes(id) ON DELETE CASCADE,
     to_id       INTEGER NOT NULL REFERENCES career_nodes(id) ON DELETE CASCADE,
     relation    TEXT NOT NULL CHECK (relation IN ('role_at','client_of','part_of','uses_skill','in_domain','deployed_as','achieved','cross_knowledge','related_to')),
     rationale   TEXT,                       -- required for cross_knowledge: why the experience transfers
     created_at  TEXT NOT NULL,
     updated_at  TEXT NOT NULL,
     UNIQUE (from_id, to_id, relation),
     CHECK (relation <> 'cross_knowledge' OR (rationale IS NOT NULL AND length(trim(rationale)) > 0)),
     CHECK (from_id <> to_id)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_career_edges_to ON career_edges(to_id, relation)`,
  `CREATE TABLE IF NOT EXISTS career_skill_versions (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     skill_id    INTEGER NOT NULL REFERENCES career_nodes(id) ON DELETE CASCADE,
     version     TEXT NOT NULL,
     start       TEXT,
     end         TEXT,
     note        TEXT,
     created_at  TEXT NOT NULL,
     updated_at  TEXT NOT NULL,
     UNIQUE (skill_id, version)
   )`,
  // target is 'node:<id>', 'edge:<id>' or 'version:<id>', so one evidence row is unique per target, source and passage.
  `CREATE TABLE IF NOT EXISTS career_evidence (
     id             INTEGER PRIMARY KEY AUTOINCREMENT,
     target         TEXT NOT NULL,
     source_kind    TEXT NOT NULL CHECK (source_kind IN ('document','linkedin','site','repo','answer','owner')),
     source         TEXT NOT NULL,
     passage        TEXT NOT NULL,
     offset         INTEGER,
     document_hash  TEXT,
     owner_confirmed INTEGER NOT NULL DEFAULT 0,
     created_at     TEXT NOT NULL,
     UNIQUE (target, source, passage)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_career_evidence_target ON career_evidence(target)`,
  `CREATE TABLE IF NOT EXISTS career_facets (
     node_id     INTEGER NOT NULL REFERENCES career_nodes(id) ON DELETE CASCADE,
     facet       TEXT NOT NULL CHECK (facet IN ('summary','architecture','stack','scale','decisions','outcomes','links','role','dates','domain')),
     status      TEXT NOT NULL CHECK (status IN ('answered','skipped')),
     value       TEXT,
     source      TEXT NOT NULL,
     updated_at  TEXT NOT NULL,
     PRIMARY KEY (node_id, facet)
   )`,
];

const ready = new WeakSet<DatabaseSync>();

/** Creates the career graph tables on this connection if they are not there yet. Idempotent. */
export function ensureCareerGraphSchema(db: DatabaseSync): void {
  if (ready.has(db)) return;
  withTransaction(db, () => {
    for (const statement of CAREER_GRAPH_SCHEMA_STATEMENTS) db.prepare(statement).run();
  });
  // PANT-2012: added after the table shipped, so an existing store gets it here.
  const columns = db.prepare("PRAGMA table_info(career_evidence)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "stance")) {
    db.exec("ALTER TABLE career_evidence ADD COLUMN stance TEXT CHECK (stance IS NULL OR stance IN ('affirms','denies','transferable','unclear'))");
  }
  ready.add(db);
}

function open(opts: DbOption): DatabaseSync {
  const db = opts.db ?? getDb();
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

export interface CareerNode {
  id: number;
  kind: CareerNodeKind;
  key: string;
  name: string;
  summary: string | null;
  attributes: CareerAttributes;
  createdAt: string;
  updatedAt: string;
}

export interface CareerEdge {
  id: number;
  fromId: number;
  toId: number;
  relation: CareerEdgeRelation;
  rationale: string | null;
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

type NodeRow = { id: number; kind: CareerNodeKind; key: string; name: string; summary: string | null; attributes: string; created_at: string; updated_at: string };
type EdgeRow = { id: number; from_id: number; to_id: number; relation: CareerEdgeRelation; rationale: string | null; created_at: string; updated_at: string };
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

const toNode = (row: NodeRow): CareerNode => ({
  id: row.id,
  kind: row.kind,
  key: row.key,
  name: row.name,
  summary: row.summary,
  attributes: parseAttributes(row.attributes),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});
const toEdge = (row: EdgeRow): CareerEdge => ({
  id: row.id,
  fromId: row.from_id,
  toId: row.to_id,
  relation: row.relation,
  rationale: row.rationale,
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

/**
 * Adds a node, or finds the one with the same kind and key. Attributes are
 * merged: a key given here replaces the stored value, a key not given is
 * kept, and a `null` value is ignored (a missing fact never erases a known
 * one). A summary given replaces the stored one.
 */
export function upsertCareerNode(
  input: { kind: CareerNodeKind; name: string; summary?: string | null; attributes?: CareerAttributes },
  opts: WriteOpts = {},
): CareerNode {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const name = input.name.trim();
  if (!name) throw new Error("A career node needs a name");
  const key = careerNodeKey(input.kind, name);
  return withTransaction(db, () => {
    const existing = db.prepare("SELECT * FROM career_nodes WHERE kind = ? AND key = ?").get(input.kind, key) as NodeRow | undefined;
    const given = Object.fromEntries(Object.entries(input.attributes ?? {}).filter(([, value]) => value !== null && value !== undefined));
    if (!existing) {
      const row = db
        .prepare(
          `INSERT INTO career_nodes (kind, key, name, summary, attributes, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        )
        .get(input.kind, key, name, input.summary?.trim() || null, JSON.stringify(given), now, now) as NodeRow;
      return toNode(row);
    }
    const attributes = { ...parseAttributes(existing.attributes), ...given };
    const summary = input.summary?.trim() || existing.summary;
    const row = db
      .prepare("UPDATE career_nodes SET summary = ?, attributes = ?, updated_at = ? WHERE id = ? RETURNING *")
      .get(summary, JSON.stringify(attributes), now, existing.id) as NodeRow;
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

export function listCareerNodes(filter: { kind?: CareerNodeKind } = {}, opts: DbOption = {}): CareerNode[] {
  const db = open(opts);
  const rows = (filter.kind
    ? db.prepare("SELECT * FROM career_nodes WHERE kind = ? ORDER BY name COLLATE NOCASE").all(filter.kind)
    : db.prepare("SELECT * FROM career_nodes ORDER BY kind, name COLLATE NOCASE").all()) as unknown as NodeRow[];
  return rows.map(toNode);
}

/** Adds an edge, or updates the rationale of the existing one. A cross_knowledge edge needs a rationale. */
export function linkCareerNodes(
  input: { fromId: number; toId: number; relation: CareerEdgeRelation; rationale?: string | null },
  opts: WriteOpts = {},
): CareerEdge {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const rationale = input.rationale?.trim() || null;
  if (input.relation === "cross_knowledge" && !rationale) {
    throw new Error("A cross_knowledge edge needs a rationale: why this experience transfers");
  }
  if (input.fromId === input.toId) throw new Error("A career edge cannot link a node to itself");
  return withTransaction(db, () => {
    for (const id of [input.fromId, input.toId]) {
      if (!db.prepare("SELECT 1 FROM career_nodes WHERE id = ?").get(id)) throw new Error(`No career node with id ${id}`);
    }
    const row = db
      .prepare(
        `INSERT INTO career_edges (from_id, to_id, relation, rationale, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(from_id, to_id, relation) DO UPDATE SET
           rationale = COALESCE(excluded.rationale, career_edges.rationale),
           updated_at = excluded.updated_at
         RETURNING *`,
      )
      .get(input.fromId, input.toId, input.relation, rationale, now, now) as EdgeRow;
    return toEdge(row);
  });
}

export function listCareerEdges(filter: { nodeId?: number; relation?: CareerEdgeRelation } = {}, opts: DbOption = {}): CareerEdge[] {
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
  return (db.prepare(`SELECT * FROM career_edges ${where} ORDER BY id`).all(...params) as unknown as EdgeRow[]).map(toEdge);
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
  evidence: CareerEvidence[];
  facets: CareerFacetValue[];
  versions: Array<CareerSkillVersion & { evidence: CareerEvidence[] }>;
  edges: Array<CareerEdge & { direction: "out" | "in"; other: Pick<CareerNode, "id" | "kind" | "name">; evidence: CareerEvidence[] }>;
}

/** One node with everything attached to it: evidence, facets, skill versions, and each edge with the node on its other end. */
export function getCareerNodeDetail(id: number, opts: DbOption = {}): CareerNodeDetail | null {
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
