// The v2 migration (PANT-2178) on a store created by the v1 career graph:
// every row and id survives, the new columns are backfilled, the new kinds
// and relations are accepted, and running it again changes nothing. Uses
// its own in-memory database and no host, so it also shows the module runs
// on an injected connection alone. Invented data throughout.
import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { describe, expect, it } from "vitest";

import {
  ensureCareerGraphSchema,
  getCareerNodeDetail,
  linkCareerNodes,
  listCareerEdges,
  listCareerEvidence,
  listCareerFacets,
  listCareerNodes,
  listSkillVersions,
  needsExperienceGraphV2,
  removeCareerNode,
  upsertCareerNode,
} from "../index.js";

// The DDL the v1 career graph shipped (src/lib/store/career-graph.ts before PANT-2178), verbatim.
const V1_SCHEMA = [
  `CREATE TABLE career_nodes (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     kind        TEXT NOT NULL CHECK (kind IN ('project','employer','role','client','skill','domain','deployment','outcome')),
     key         TEXT NOT NULL,
     name        TEXT NOT NULL,
     summary     TEXT,
     attributes  TEXT NOT NULL DEFAULT '{}',
     created_at  TEXT NOT NULL,
     updated_at  TEXT NOT NULL,
     UNIQUE (kind, key)
   )`,
  `CREATE TABLE career_edges (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     from_id     INTEGER NOT NULL REFERENCES career_nodes(id) ON DELETE CASCADE,
     to_id       INTEGER NOT NULL REFERENCES career_nodes(id) ON DELETE CASCADE,
     relation    TEXT NOT NULL CHECK (relation IN ('role_at','client_of','part_of','uses_skill','in_domain','deployed_as','achieved','cross_knowledge','related_to')),
     rationale   TEXT,
     created_at  TEXT NOT NULL,
     updated_at  TEXT NOT NULL,
     UNIQUE (from_id, to_id, relation),
     CHECK (relation <> 'cross_knowledge' OR (rationale IS NOT NULL AND length(trim(rationale)) > 0)),
     CHECK (from_id <> to_id)
   )`,
  `CREATE INDEX idx_career_edges_to ON career_edges(to_id, relation)`,
  `CREATE TABLE career_skill_versions (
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
  `CREATE TABLE career_evidence (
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
  `CREATE INDEX idx_career_evidence_target ON career_evidence(target)`,
  `CREATE TABLE career_facets (
     node_id     INTEGER NOT NULL REFERENCES career_nodes(id) ON DELETE CASCADE,
     facet       TEXT NOT NULL CHECK (facet IN ('summary','architecture','stack','scale','decisions','outcomes','links','role','dates','domain')),
     status      TEXT NOT NULL CHECK (status IN ('answered','skipped')),
     value       TEXT,
     source      TEXT NOT NULL,
     updated_at  TEXT NOT NULL,
     PRIMARY KEY (node_id, facet)
   )`,
];

// Loaded at run time like src/lib/store/db.ts does: vite cannot bundle a static node:sqlite import.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
type DatabaseSync = DatabaseSyncType;

const T0 = "2026-01-05T10:00:00.000Z";

/** A v1 store with ids that are not 1..n (a deleted row), evidence on a node and an edge, a version and a facet. */
function v1Store(withStance: boolean): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const statement of V1_SCHEMA) db.exec(statement);
  if (withStance) db.exec("ALTER TABLE career_evidence ADD COLUMN stance TEXT CHECK (stance IS NULL OR stance IN ('affirms','denies','transferable','unclear'))");
  const node = db.prepare("INSERT INTO career_nodes (id, kind, key, name, summary, attributes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  node.run(3, "employer", "harbor freight systems", "Harbor Freight Systems", "Logistics software", JSON.stringify({ start: "2018-03", end: "2021" }), T0, T0);
  node.run(5, "project", "route planner", "Route Planner", null, JSON.stringify({ start: "sometime in 2019" }), T0, T0);
  node.run(9, "skill", "kafka", "Kafka", null, "{}", T0, T0);
  node.run(11, "domain", "logistics", "Logistics", null, "not json", T0, T0);
  const edge = db.prepare("INSERT INTO career_edges (id, from_id, to_id, relation, rationale, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
  edge.run(4, 5, 3, "part_of", null, T0, T0);
  edge.run(7, 5, 9, "uses_skill", null, T0, T0);
  edge.run(8, 5, 11, "cross_knowledge", "Routing freight is scheduling under constraints", T0, T0);
  db.prepare("INSERT INTO career_skill_versions (id, skill_id, version, start, end, note, created_at, updated_at) VALUES (2, 9, '2.8', '2019', '2021', NULL, ?, ?)").run(T0, T0);
  db.prepare("INSERT INTO career_facets (node_id, facet, status, value, source, updated_at) VALUES (5, 'scale', 'answered', '40k routes a day', 'deep dive', ?)").run(T0);
  const evidence = db.prepare("INSERT INTO career_evidence (target, source_kind, source, passage, owner_confirmed, created_at) VALUES (?, ?, ?, ?, ?, ?)");
  evidence.run("node:5", "owner", "owner via MCP", "I built the route planner", 1, T0);
  evidence.run("node:9", "document", "resume.pdf", "Kafka streams", 0, T0);
  evidence.run("edge:7", "document", "resume.pdf", "Kafka for route events", 0, T0);
  evidence.run("version:2", "document", "resume.pdf", "Kafka 2.8", 0, T0);
  return db;
}

const count = (db: DatabaseSync, table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe.each([true, false])("v1 to v2 migration (stance column already there: %s)", (withStance) => {
  it("keeps every row and id, backfills the new columns, and is idempotent", () => {
    const db = v1Store(withStance);
    expect(needsExperienceGraphV2(db)).toBe(true);
    const before = Object.fromEntries(["career_nodes", "career_edges", "career_skill_versions", "career_evidence", "career_facets"].map((t) => [t, count(db, t)]));

    ensureCareerGraphSchema(db);

    expect(needsExperienceGraphV2(db)).toBe(false);
    for (const [table, n] of Object.entries(before)) expect(count(db, table)).toBe(n);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });

    const nodes = listCareerNodes({}, { db });
    expect(nodes.map((node) => node.id).sort((a, b) => a - b)).toEqual([3, 5, 9, 11]);
    const employer = nodes.find((node) => node.id === 3)!;
    expect(employer).toMatchObject({
      name: "Harbor Freight Systems",
      attributes: { start: "2018-03", end: "2021" },
      validFrom: "2018-03",
      validTo: "2021",
      recordedAt: T0,
      invalidatedAt: null,
      supersedesId: null,
      evidenceRefs: [],
      confidence: null,
      confirmationState: "inferred",
      fluencyTier: null,
      lastPracticedAt: null,
      createdAt: T0,
      updatedAt: T0,
    });
    // An undated start stays unknown rather than becoming a wrong date; unreadable attributes do not break the copy.
    expect(nodes.find((node) => node.id === 5)).toMatchObject({ validFrom: null, confirmationState: "owner_confirmed" });
    expect(nodes.find((node) => node.id === 11)).toMatchObject({ validFrom: null, attributes: {} });

    expect(listCareerEdges({}, { db }).map(({ id, fromId, toId, relation, rationale, recordedAt }) => ({ id, fromId, toId, relation, rationale, recordedAt }))).toEqual([
      { id: 4, fromId: 5, toId: 3, relation: "part_of", rationale: null, recordedAt: T0 },
      { id: 7, fromId: 5, toId: 9, relation: "uses_skill", rationale: null, recordedAt: T0 },
      { id: 8, fromId: 5, toId: 11, relation: "cross_knowledge", rationale: "Routing freight is scheduling under constraints", recordedAt: T0 },
    ]);
    expect(listCareerEvidence({ edgeId: 7 }, { db }).map((item) => item.passage)).toEqual(["Kafka for route events"]);
    expect(listCareerEvidence({ versionId: 2 }, { db }).map((item) => item.passage)).toEqual(["Kafka 2.8"]);
    expect(listSkillVersions(9, { db }).map((version) => version.version)).toEqual(["2.8"]);
    expect(listCareerFacets(5, { db }).map((facet) => facet.value)).toEqual(["40k routes a day"]);
    expect(getCareerNodeDetail(5, { db })!.edges).toHaveLength(3);

    // The new kinds and relations are accepted after the migration.
    const course = upsertCareerNode({ kind: "coursework", name: "Operations Research 101" }, { db });
    const concept = upsertCareerNode({ kind: "concept", name: "Constraint scheduling" }, { db });
    for (const kind of ["education", "methodology", "certification", "milestone"] as const) upsertCareerNode({ kind, name: `A ${kind}` }, { db });
    linkCareerNodes({ fromId: concept.id, toId: course.id, relation: "learned_in" }, { db });
    linkCareerNodes({ fromId: concept.id, toId: 11, relation: "transfers_to", rationale: "Freight routing is constraint scheduling", bridgeRef: "esco:skill/example" }, { db });
    expect(() => linkCareerNodes({ fromId: concept.id, toId: 9, relation: "transfers_to" }, { db })).toThrow(/needs a rationale/);
    // And the foreign keys still point at the renamed tables: removing a node cascades.
    removeCareerNode(9, { db });
    expect(listSkillVersions(9, { db })).toEqual([]);
    expect(listCareerEdges({ nodeId: 9 }, { db })).toEqual([]);

    // Running it again on a fresh connection to the same tables changes nothing.
    const snapshot = db.prepare("SELECT * FROM career_nodes ORDER BY id").all();
    const schema = db.prepare("SELECT name, sql FROM sqlite_master WHERE name LIKE 'career_%' ORDER BY name").all();
    expect(needsExperienceGraphV2(db)).toBe(false);
    ensureCareerGraphSchema(db);
    expect(db.prepare("SELECT * FROM career_nodes ORDER BY id").all()).toEqual(snapshot);
    expect(db.prepare("SELECT name, sql FROM sqlite_master WHERE name LIKE 'career_%' ORDER BY name").all()).toEqual(schema);
  });
});

it("creates the v2 tables directly on an empty database", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  ensureCareerGraphSchema(db);
  expect(needsExperienceGraphV2(db)).toBe(false);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%_v2'").all()).toEqual([]);
  expect(upsertCareerNode({ kind: "milestone", name: "First production deploy" }, { db }).confirmationState).toBe("inferred");
});
