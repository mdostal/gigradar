// Experience Graph tables and their migrations (PANT-2011, v2 in PANT-2178).
//
// v2 widens the node kinds and edge relations and adds bi-temporal,
// mastery and confirmation columns to nodes and edges. SQLite cannot change
// a CHECK constraint in place, so a store from before v2 is rebuilt once:
// nodes, edges, skill versions and facets are copied into v2 tables with
// their ids, the old tables are dropped (children first, so no cascade
// deletes anything) and the new ones renamed. It all runs in one
// transaction, so a failure leaves the store as it was. Evidence rows have
// no foreign key and are not touched; their `node:<id>` / `edge:<id>`
// targets stay valid because ids are kept.
import type { DatabaseSync } from "node:sqlite";

import { inTransaction } from "./storage.js";

export const CAREER_NODE_KINDS = [
  "project",
  "employer",
  "role",
  "client",
  "skill",
  "domain",
  "deployment",
  "outcome",
  // v2 (PANT-2178): learning and early-career history, and concepts that are not a tool.
  "education",
  "coursework",
  "concept",
  "methodology",
  "certification",
  "milestone",
] as const;
export type CareerNodeKind = (typeof CAREER_NODE_KINDS)[number];

/**
 * Edge types. Direction reads as a sentence: `<from> <relation> <to>`.
 * - role_at: role -> employer
 * - client_of: client -> employer (the employer served the client)
 * - part_of: project -> employer | client | project; coursework -> education
 * - uses_skill: project | role | employer | deployment -> skill
 * - in_domain: project | employer | client | role -> domain
 * - deployed_as: project -> deployment
 * - achieved: project | role -> outcome
 * - cross_knowledge: any node -> domain (or skill): transferable experience; needs a rationale
 * - related_to: anything else the owner wants linked
 * - prerequisite_of: skill | concept | coursework | certification -> what it is a prerequisite of
 * - transfers_to: skill | concept | methodology -> skill | concept | methodology | domain: a
 *   transferable crossover; needs a rationale, and may name the ESCO / O*NET bridge in `bridgeRef`
 * - practiced_in: skill | concept | methodology -> project | role | employer | client | deployment
 * - learned_in: skill | concept | methodology | certification -> education | coursework | project | role
 * - evidenced_by: any node -> outcome | deployment | milestone | certification | project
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
  "prerequisite_of",
  "transfers_to",
  "practiced_in",
  "learned_in",
  "evidenced_by",
] as const;
export type CareerEdgeRelation = (typeof CAREER_EDGE_RELATIONS)[number];

/** Relations that say experience transfers; each needs the owner's rationale. */
export const RATIONALE_RELATIONS: readonly CareerEdgeRelation[] = ["cross_knowledge", "transfers_to"];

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

/**
 * How well the owner knows a skill, concept or methodology: `exposure`
 * (seen it, coursework), `working` (used it with help), `proficient` (ships
 * with it alone), `architect` (designs with it, teaches it), or `rusty`
 * (once known, not practiced lately). Unset means unknown, never "none".
 */
export const FLUENCY_TIERS = ["exposure", "working", "proficient", "architect", "rusty"] as const;
export type FluencyTier = (typeof FLUENCY_TIERS)[number];

/** How far a node or edge is confirmed, lowest first. A write never lowers it. */
export const CONFIRMATION_STATES = ["inferred", "proposed", "owner_confirmed"] as const;
export type ConfirmationState = (typeof CONFIRMATION_STATES)[number];

const list = (values: readonly string[]) => values.map((value) => `'${value}'`).join(",");

// Bi-temporal columns, shared by nodes and edges. Valid time (`valid_from`,
// `valid_to`) is when the fact was true in the owner's life; transaction
// time (`recorded_at`, `invalidated_at`) is when the graph learned it and
// when it stopped believing it. A superseded row is invalidated, never
// deleted, and the row replacing it names it in `supersedes_id`.
const temporalColumns = (table: string) => `
     valid_from     TEXT,
     valid_to       TEXT,
     recorded_at    TEXT,
     invalidated_at TEXT,
     supersedes_id  INTEGER REFERENCES ${table}(id) ON DELETE SET NULL,
     evidence_refs  TEXT NOT NULL DEFAULT '[]',  -- JSON array of external references (document hash, URL, ticket...)
     confidence     REAL CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
     confirmation_state TEXT NOT NULL DEFAULT 'inferred' CHECK (confirmation_state IN (${list(CONFIRMATION_STATES)})),`;

const nodesTable = (name: string) => `CREATE TABLE IF NOT EXISTS ${name} (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     kind        TEXT NOT NULL CHECK (kind IN (${list(CAREER_NODE_KINDS)})),
     key         TEXT NOT NULL,              -- careerNodeKey(kind, name)
     name        TEXT NOT NULL,
     summary     TEXT,
     attributes  TEXT NOT NULL DEFAULT '{}', -- JSON: start, end, url, provider, metric, ...${temporalColumns(name)}
     fluency_tier      TEXT CHECK (fluency_tier IS NULL OR fluency_tier IN (${list(FLUENCY_TIERS)})),
     last_practiced_at TEXT,
     created_at  TEXT NOT NULL,
     updated_at  TEXT NOT NULL,
     UNIQUE (kind, key)
   )`;

const edgesTable = (name: string, nodes: string) => `CREATE TABLE IF NOT EXISTS ${name} (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     from_id     INTEGER NOT NULL REFERENCES ${nodes}(id) ON DELETE CASCADE,
     to_id       INTEGER NOT NULL REFERENCES ${nodes}(id) ON DELETE CASCADE,
     relation    TEXT NOT NULL CHECK (relation IN (${list(CAREER_EDGE_RELATIONS)})),
     rationale   TEXT,                       -- required for cross_knowledge and transfers_to: why the experience transfers
     bridge_ref  TEXT,                       -- transfers_to: the ESCO / O*NET concept that bridges the two, when known${temporalColumns(name)}
     created_at  TEXT NOT NULL,
     updated_at  TEXT NOT NULL,
     UNIQUE (from_id, to_id, relation),
     CHECK (relation NOT IN (${list(RATIONALE_RELATIONS)}) OR (rationale IS NOT NULL AND length(trim(rationale)) > 0)),
     CHECK (from_id <> to_id)
   )`;

const versionsTable = (name: string, nodes: string) => `CREATE TABLE IF NOT EXISTS ${name} (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     skill_id    INTEGER NOT NULL REFERENCES ${nodes}(id) ON DELETE CASCADE,
     version     TEXT NOT NULL,
     start       TEXT,
     end         TEXT,
     note        TEXT,
     created_at  TEXT NOT NULL,
     updated_at  TEXT NOT NULL,
     UNIQUE (skill_id, version)
   )`;

const facetsTable = (name: string, nodes: string) => `CREATE TABLE IF NOT EXISTS ${name} (
     node_id     INTEGER NOT NULL REFERENCES ${nodes}(id) ON DELETE CASCADE,
     facet       TEXT NOT NULL CHECK (facet IN (${list(CAREER_FACETS)})),
     status      TEXT NOT NULL CHECK (status IN ('answered','skipped')),
     value       TEXT,
     source      TEXT NOT NULL,
     updated_at  TEXT NOT NULL,
     PRIMARY KEY (node_id, facet)
   )`;

export const CAREER_GRAPH_SCHEMA_STATEMENTS: readonly string[] = [
  nodesTable("career_nodes"),
  edgesTable("career_edges", "career_nodes"),
  versionsTable("career_skill_versions", "career_nodes"),
  // target is 'node:<id>', 'edge:<id>' or 'version:<id>', so one evidence row is unique per target, source and passage.
  `CREATE TABLE IF NOT EXISTS career_evidence (
     id             INTEGER PRIMARY KEY AUTOINCREMENT,
     target         TEXT NOT NULL,
     source_kind    TEXT NOT NULL CHECK (source_kind IN (${list(CAREER_EVIDENCE_KINDS)})),
     source         TEXT NOT NULL,
     passage        TEXT NOT NULL,
     offset         INTEGER,
     document_hash  TEXT,
     owner_confirmed INTEGER NOT NULL DEFAULT 0,
     created_at     TEXT NOT NULL,
     UNIQUE (target, source, passage)
   )`,
  facetsTable("career_facets", "career_nodes"),
];

/** Created after the tables (and after a v1 store is rebuilt), so they never point at a column a v1 table lacks. */
export const CAREER_GRAPH_INDEX_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_career_evidence_target ON career_evidence(target)`,
  `CREATE INDEX IF NOT EXISTS idx_career_edges_to ON career_edges(to_id, relation)`,
  `CREATE INDEX IF NOT EXISTS idx_career_nodes_supersedes ON career_nodes(supersedes_id) WHERE supersedes_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_career_edges_supersedes ON career_edges(supersedes_id) WHERE supersedes_id IS NOT NULL`,
];

const columnsOf = (db: DatabaseSync, table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name);
const tableSql = (db: DatabaseSync, table: string) =>
  (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string } | undefined)?.sql ?? "";

/** True when the store holds v1 career tables (narrower CHECKs, no bi-temporal or mastery columns). */
export function needsExperienceGraphV2(db: DatabaseSync): boolean {
  const nodeSql = tableSql(db, "career_nodes");
  const edgeSql = tableSql(db, "career_edges");
  if (!nodeSql || !edgeSql) return false;
  return (
    !CAREER_NODE_KINDS.every((kind) => nodeSql.includes(`'${kind}'`)) ||
    !CAREER_EDGE_RELATIONS.every((relation) => edgeSql.includes(`'${relation}'`)) ||
    !columnsOf(db, "career_nodes").includes("confirmation_state") ||
    !columnsOf(db, "career_edges").includes("bridge_ref")
  );
}

// A v1 `start` / `end` attribute that reads as a date becomes the valid time.
const datedAttribute = (field: "start" | "end") =>
  `CASE WHEN json_valid(attributes) AND json_type(attributes, '$.${field}') = 'text'
             AND json_extract(attributes, '$.${field}') GLOB '[0-9][0-9][0-9][0-9]*'
        THEN json_extract(attributes, '$.${field}') END`;
const confirmedBy = (prefix: "node" | "edge", alias: string) =>
  `CASE WHEN EXISTS (SELECT 1 FROM career_evidence e WHERE e.target = '${prefix}:' || ${alias}.id AND e.owner_confirmed = 1)
        THEN 'owner_confirmed' ELSE 'inferred' END`;

/**
 * Rebuilds v1 career tables as v2, keeping every row and id. Existing rows
 * get `recorded_at` from `created_at`, a valid time from a dated
 * `start`/`end` attribute, and `owner_confirmed` when they carry
 * owner-confirmed evidence (`inferred` otherwise). Runs inside the caller's
 * transaction. The old tables' extra v2 columns (a partial earlier run)
 * are not read, so the copy works from any v1 shape.
 */
function rebuildAsV2(db: DatabaseSync): void {
  const versionColumns = "id, skill_id, version, start, end, note, created_at, updated_at";
  const facetColumns = "node_id, facet, status, value, source, updated_at";
  db.exec(nodesTable("career_nodes_v2"));
  db.exec(edgesTable("career_edges_v2", "career_nodes_v2"));
  db.exec(versionsTable("career_skill_versions_v2", "career_nodes_v2"));
  db.exec(facetsTable("career_facets_v2", "career_nodes_v2"));
  db.exec(`INSERT INTO career_nodes_v2 (id, kind, key, name, summary, attributes, created_at, updated_at, recorded_at, valid_from, valid_to, confirmation_state)
           SELECT n.id, n.kind, n.key, n.name, n.summary, n.attributes, n.created_at, n.updated_at, n.created_at,
                  ${datedAttribute("start")}, ${datedAttribute("end")}, ${confirmedBy("node", "n")}
           FROM career_nodes n`);
  db.exec(`INSERT INTO career_edges_v2 (id, from_id, to_id, relation, rationale, created_at, updated_at, recorded_at, confirmation_state)
           SELECT g.id, g.from_id, g.to_id, g.relation, g.rationale, g.created_at, g.updated_at, g.created_at, ${confirmedBy("edge", "g")}
           FROM career_edges g`);
  db.exec(`INSERT INTO career_skill_versions_v2 (${versionColumns}) SELECT ${versionColumns} FROM career_skill_versions`);
  db.exec(`INSERT INTO career_facets_v2 (${facetColumns}) SELECT ${facetColumns} FROM career_facets`);
  // Children first: by the time career_nodes goes, nothing references it, so no cascade fires.
  for (const table of ["career_facets", "career_skill_versions", "career_edges", "career_nodes"]) db.exec(`DROP TABLE ${table}`);
  // Renaming the parent also rewrites the children's foreign keys to the new name.
  for (const table of ["career_nodes", "career_edges", "career_skill_versions", "career_facets"]) db.exec(`ALTER TABLE ${table}_v2 RENAME TO ${table}`);
}

const ready = new WeakSet<DatabaseSync>();

/** Creates the career graph tables on this connection, or migrates v1 tables to v2. Idempotent, additive, keeps every row. */
export function ensureCareerGraphSchema(db: DatabaseSync): void {
  if (ready.has(db)) return;
  inTransaction(db, () => {
    for (const statement of CAREER_GRAPH_SCHEMA_STATEMENTS) db.prepare(statement).run();
    if (needsExperienceGraphV2(db)) rebuildAsV2(db);
    // PANT-2012: added after the table shipped, so an existing store gets it here.
    if (!columnsOf(db, "career_evidence").includes("stance")) {
      db.exec("ALTER TABLE career_evidence ADD COLUMN stance TEXT CHECK (stance IS NULL OR stance IN ('affirms','denies','transferable','unclear'))");
    }
    for (const statement of CAREER_GRAPH_INDEX_STATEMENTS) db.prepare(statement).run();
  });
  ready.add(db);
}
