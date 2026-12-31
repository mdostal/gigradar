// so-25: GigRadar's half of the switch. Sosia is a stub answer or a stand-in
// command; never a real twin. Every name below is invented.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDailyEpisodeIntake } from "../../../scheduler/episodes.js";
import { addCareerEvidence, linkCareerNodes, supersedeCareerNode, upsertCareerNode } from "../../store/career-graph.js";
import { recordCorpusSources } from "../../store/corpus-sources.js";
import { getEvaluation } from "../../store/interview-evaluations.js";
import { openIsolatedDb } from "../../store/db.js";
import { upsertEpisode } from "../../store/episodes.js";
import { SosiaUnavailableError } from "../compare.js";
import {
  applySosiaSwitch,
  checkSosiaSwitch,
  emptyCareerTables,
  readOnlyRefusal,
  readSosiaSwitch,
  SOSIA_OWNED_TABLES,
  sosiaOwnsCareerRecords,
  sosiaFactsClient,
  sosiaRequirements,
  type SosiaBears,
  type SosiaFactsClient,
} from "../switch.js";

const SINCE = "2026-03-02T10:00:00.000Z";
const own = { mode: "own" as const, switchedAt: SINCE, wayBackUntil: "2026-03-16T10:00:00.000Z" };
const mirror = { mode: "mirror" as const, switchedAt: null, wayBackUntil: null };
const config = { enabled: true, command: ["sosia-stand-in"] };
const usage = () => Promise.reject(new SosiaUnavailableError("the command exited with code 2", 2));
const fakeSosia = (script: string) => [process.execPath, "-e", script, "--"];

let db: DatabaseSync;
beforeEach(() => {
  db = openIsolatedDb();
});
afterEach(() => db.close());

const nodes = () => (db.prepare("SELECT name FROM career_nodes ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);

describe("the career tables while Sosia owns them", () => {
  it("refuses every insert, update and delete, naming the table, the write and since when", () => {
    upsertCareerNode({ kind: "skill", name: "Kiln Firing" }, { db });
    applySosiaSwitch(own, { db });
    expect(() => upsertCareerNode({ kind: "skill", name: "Welding" }, { db })).toThrow(
      `GigRadar refused this insert on career_nodes: Sosia owns the career records since ${SINCE}, so they are read-only here. Say it in Sosia instead.`,
    );
    expect(() => db.prepare("UPDATE career_nodes SET name = 'Glazing'").run()).toThrow("refused this update on career_nodes");
    expect(() => db.prepare("DELETE FROM career_nodes").run()).toThrow("refused this delete on career_nodes");
    expect(nodes()).toEqual(["Kiln Firing"]);
  });

  it("guards exactly the nine career tables and keeps intake writable", () => {
    applySosiaSwitch(own, { db });
    expect(SOSIA_OWNED_TABLES).toEqual([
      "career_nodes", "career_edges", "career_skill_versions", "career_evidence", "career_facets",
      "consolidation_proposals", "interview_sessions", "interview_turns", "interview_proposals",
    ]);
    for (const table of SOSIA_OWNED_TABLES) {
      // The refusal comes before any check of the row itself.
      expect(() => db.prepare(`INSERT INTO ${table} DEFAULT VALUES`).run(), table).toThrow(`refused this insert on ${table}`);
    }
    expect(() => upsertEpisode({ source: "circleback", externalId: "m1", occurredAt: SINCE, title: "Intro", body: "Hello" }, { db })).not.toThrow();
    expect(() => recordCorpusSources([{ source: "new-notes.md", kind: "document", status: "cached" }], { db })).not.toThrow();
    expect(() => db.exec("UPDATE episodes SET title = 'Updated'; UPDATE corpus_sources SET status = 'ingested'" )).not.toThrow();
    expect(() => db.exec("DELETE FROM episodes; DELETE FROM corpus_sources")).not.toThrow();
  });

  it.each([SINCE, null])("names a refusal with switchedAt %s as CareerTablesReadOnlyError, and nothing else", (switchedAt) => {
    applySosiaSwitch({ ...own, switchedAt }, { db });
    let caught: unknown;
    try {
      db.prepare("INSERT INTO career_edges DEFAULT VALUES").run();
    } catch (error) {
      caught = error;
    }
    expect(readOnlyRefusal(caught)).toMatchObject({ name: "CareerTablesReadOnlyError", table: "career_edges", operation: "insert", since: switchedAt ?? "the switch" });
    expect(readOnlyRefusal(new Error("no such table: gigs"))).toBeNull();
    expect(readOnlyRefusal("text")).toBeNull();
  });

  it("takes writes again after the way back, with the tables exactly as at the switch", () => {
    upsertCareerNode({ kind: "skill", name: "Kiln Firing" }, { db });
    applySosiaSwitch(own, { db });
    expect(sosiaOwnsCareerRecords({ db })).toMatchObject(own);
    applySosiaSwitch(mirror, { db });
    expect(sosiaOwnsCareerRecords({ db })).toBeNull();
    expect(nodes()).toEqual(["Kiln Firing"]);
    upsertCareerNode({ kind: "skill", name: "Welding" }, { db });
    expect(nodes()).toEqual(["Kiln Firing", "Welding"]);
    expect(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'sosia_owns_%'").get()).toEqual({ n: 0 });
  });
});

describe("checkSosiaSwitch", () => {
  it("records what Sosia says, and the tables follow", async () => {
    const now = new Date("2026-03-03T00:00:00.000Z");
    expect(await checkSosiaSwitch(config, { db, now, ask: async () => own })).toEqual({ asked: true, state: { ...own, checkedAt: now.toISOString() } });
    expect(() => upsertCareerNode({ kind: "skill", name: "Welding" }, { db })).toThrow("refused");
    expect((await checkSosiaSwitch(config, { db, ask: async () => mirror })).state?.mode).toBe("mirror");
    expect(() => upsertCareerNode({ kind: "skill", name: "Welding" }, { db })).not.toThrow();
  });

  it("reads a Sosia without a switch command (exit 2) as never switched", async () => {
    expect(await checkSosiaSwitch(config, { db, ask: usage })).toMatchObject({ asked: true, state: { mode: "mirror" } });
  });

  it("keeps own when Sosia cannot be asked, or answers with its usage, and never assumes mirror", async () => {
    await checkSosiaSwitch(config, { db, ask: async () => own });
    expect(await checkSosiaSwitch(config, { db, ask: usage })).toMatchObject({ asked: false, state: own, reason: "the command exited with code 2" });
    expect(await checkSosiaSwitch(config, { db, ask: () => Promise.reject(new SosiaUnavailableError("timed out after 5000 ms")) })).toMatchObject({ asked: false, state: own });
    expect(await checkSosiaSwitch(config, { db, ask: async () => ({ mode: "maybe" }) })).toMatchObject({ asked: false, state: own, reason: "it returned an answer GigRadar could not read" });
    expect(readSosiaSwitch({ db })?.mode).toBe("own");
    expect(() => upsertCareerNode({ kind: "skill", name: "Welding" }, { db })).toThrow("refused");
  });

  it("leaves nothing recorded when Sosia was never reachable", async () => {
    expect(await checkSosiaSwitch(config, { db, ask: () => Promise.reject(new SosiaUnavailableError("the configured command was not found")) })).toEqual({
      asked: false, state: null, reason: "the configured command was not found",
    });
    expect(readSosiaSwitch({ db })).toBeNull();
  });

  it("refuses a date that is not one rather than writing it into a trigger", async () => {
    const odd = { ...own, switchedAt: "'); DROP TABLE gigs; --" };
    expect(await checkSosiaSwitch(config, { db, ask: async () => odd })).toMatchObject({ asked: false, state: null });
  });

  it("asks `<command> switch state` through the configured command", async () => {
    const script = "process.argv.slice(1).join(' ') === 'switch state' ? console.log(JSON.stringify({ mode: 'own', switchedAt: '2026-03-02T10:00:00.000Z', wayBackUntil: null, wayBack: true })) : process.exit(2)";
    expect(await checkSosiaSwitch({ enabled: true, command: fakeSosia(script) }, { db })).toMatchObject({ asked: true, state: { mode: "own", switchedAt: SINCE } });
    expect(await checkSosiaSwitch({ enabled: true, command: fakeSosia("process.exit(2)") }, { db })).toMatchObject({ asked: false, state: { mode: "own" } });
  });
});

describe("after the way back (PANT-4258)", () => {
  const BEFORE = new Date("2026-03-10T00:00:00.000Z");
  const AFTER = new Date("2026-03-16T10:00:00.000Z");
  const count = (table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  const triggers = () => (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'sosia_owns_%'").get() as { n: number }).n;

  function records() {
    const node = upsertCareerNode({ kind: "skill", name: "Kiln Firing" }, { db });
    addCareerEvidence({ nodeId: node.id }, { sourceKind: "document", source: "notes.md", passage: "Fired the kilns at the pottery." }, { db });
    upsertEpisode({ source: "circleback", externalId: "m1", occurredAt: SINCE, title: "Intro", body: "Hello" }, { db });
    recordCorpusSources([{ source: "notes.md", kind: "document", status: "ingested" }], { db });
  }

  it("empties nothing before the way back ends, or when Sosia cannot be asked, or when the end is unknown", async () => {
    records();
    await checkSosiaSwitch(config, { db, now: BEFORE, ask: async () => own });
    expect(emptyCareerTables({ db, now: BEFORE })).toBeNull();
    // The last answer stands when Sosia cannot be asked, but an end GigRadar could not confirm is not taken as reached.
    expect(await checkSosiaSwitch(config, { db, now: AFTER, ask: usage })).toMatchObject({ asked: false });
    await checkSosiaSwitch(config, { db, now: AFTER, ask: async () => ({ ...own, wayBackUntil: null }) });
    expect(readSosiaSwitch({ db })?.emptiedAt).toBeUndefined();
    expect([count("career_nodes"), count("career_evidence"), count("episodes")]).toEqual([1, 1, 1]);
  });

  it.each(["nodes", "edges"])("empties superseded career %s and restores all guards", (kind) => {
    records();
    const old = upsertCareerNode({ kind: "role", name: "Staff Potter" }, { db });
    const { node } = supersedeCareerNode(old.id, { kind: "role", name: "Principal Potter" }, { db });
    if (kind === "edges") {
      const first = linkCareerNodes({ fromId: old.id, toId: node.id, relation: "related_to" }, { db });
      const second = linkCareerNodes({ fromId: node.id, toId: old.id, relation: "related_to" }, { db });
      db.prepare("UPDATE career_edges SET supersedes_id = ? WHERE id = ?").run(first.id, second.id);
    }
    applySosiaSwitch(own, { db });
    expect(emptyCareerTables({ db, now: AFTER })).toEqual({ emptiedAt: AFTER.toISOString(), keptEpisodes: 1 });
    for (const table of SOSIA_OWNED_TABLES) expect(count(table)).toBe(0);
    expect([count("episodes"), count("corpus_sources")]).toEqual([1, 1]);
    expect(triggers()).toBe(SOSIA_OWNED_TABLES.length * 3);
    for (const table of SOSIA_OWNED_TABLES) {
      for (const operation of ["update", "delete"]) {
        expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(`sosia_owns_${table}_${operation}`))
          .toMatchObject({ sql: expect.stringContaining(`refused this ${operation} on ${table}`) });
      }
    }
  });

  it("empties every table Sosia owns once the way back is over, and keeps the tables and the triggers", async () => {
    records();
    await checkSosiaSwitch(config, { db, now: BEFORE, ask: async () => own });
    const check = await checkSosiaSwitch(config, { db, now: AFTER, ask: async () => own });
    expect(check).toMatchObject({ asked: true, state: { mode: "own", emptiedAt: AFTER.toISOString() }, emptied: { emptiedAt: AFTER.toISOString(), keptEpisodes: 1 } });
    for (const table of SOSIA_OWNED_TABLES) expect(count(table), table).toBe(0);
    expect([count("episodes"), count("corpus_sources")]).toEqual([1, 1]);
    expect(() => upsertEpisode({ source: "circleback", externalId: "after", occurredAt: SINCE, title: "Later", body: "Still collecting" }, { db })).not.toThrow();
    expect(() => recordCorpusSources([{ source: "after.md", kind: "document", status: "cached" }], { db })).not.toThrow();
    expect(triggers()).toBe(SOSIA_OWNED_TABLES.length * 3);
    expect(() => upsertCareerNode({ kind: "skill", name: "Welding" }, { db })).toThrow("refused this insert on career_nodes");
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'sosia_owns_career_nodes_delete'").get()).toMatchObject({ sql: expect.stringContaining("refused this delete on career_nodes") });
    // Once only: the next check finds nothing to do.
    expect(await checkSosiaSwitch(config, { db, now: new Date("2026-04-01T00:00:00.000Z"), ask: async () => own })).not.toHaveProperty("emptied");
    expect(readSosiaSwitch({ db })?.emptiedAt).toBe(AFTER.toISOString());
  });

  it("keeps an episode a GigRadar interview evaluation scores, so the evaluation is not deleted with it", async () => {
    records();
    upsertEpisode({ source: "circleback", externalId: "m2", occurredAt: SINCE, title: "Mock round", body: "Tell me about kilns." }, { db });
    getEvaluation(0, { db }); // makes the evaluation tables
    const episode = db.prepare("SELECT id, content_hash FROM episodes WHERE external_id = 'm2'").get() as { id: number; content_hash: string };
    db.exec("PRAGMA foreign_keys = OFF");
    db.prepare("INSERT INTO interview_rounds (gig_key, type, source, created_at, updated_at) VALUES ('board:x', 'technical', 'test', ?, ?)").run(SINCE, SINCE);
    db.exec("PRAGMA foreign_keys = ON");
    db.prepare("INSERT INTO interview_evaluations (episode_id, content_hash, round_id, overall_score) VALUES (?, ?, 1, 7)").run(episode.id, episode.content_hash);
    await checkSosiaSwitch(config, { db, now: BEFORE, ask: async () => own });
    expect((await checkSosiaSwitch(config, { db, now: AFTER, ask: async () => own })).asked && true).toBe(true);
    expect(readSosiaSwitch({ db })?.emptiedAt).toBe(AFTER.toISOString());
    expect(db.prepare("SELECT external_id FROM episodes ORDER BY external_id").all()).toEqual([{ external_id: "m1" }, { external_id: "m2" }]);
    expect(count("interview_evaluations")).toBe(1);
    expect(count("career_nodes")).toBe(0);
  });

  it("does not follow a mirror answer after the tables were emptied: the last answer stands", async () => {
    await checkSosiaSwitch(config, { db, now: AFTER, ask: async () => own });
    expect(await checkSosiaSwitch(config, { db, now: AFTER, ask: async () => mirror })).toMatchObject({
      asked: false,
      state: { mode: "own" },
      reason: `GigRadar emptied its career tables on ${AFTER.toISOString()}, after the way back ended, so it cannot take the career records back. They are in Sosia.`,
    });
    expect(await checkSosiaSwitch(config, { db, now: AFTER, ask: usage })).toMatchObject({ asked: false, state: { mode: "own" } });
    expect(() => applySosiaSwitch(mirror, { db })).toThrow("cannot take the career records back");
    expect(triggers()).toBe(SOSIA_OWNED_TABLES.length * 3);
  });

  it("adds emptied_at to a state table from before it", () => {
    db.exec("CREATE TABLE sosia_switch (id INTEGER PRIMARY KEY CHECK (id = 1), mode TEXT NOT NULL CHECK (mode IN ('mirror', 'own')), switched_at TEXT, way_back_until TEXT, checked_at TEXT NOT NULL) STRICT");
    db.prepare("INSERT INTO sosia_switch VALUES (1, 'own', ?, ?, ?)").run(SINCE, own.wayBackUntil, SINCE);
    expect(readSosiaSwitch({ db })).toEqual({ ...own, checkedAt: SINCE });
    expect(emptyCareerTables({ db, now: AFTER })).toMatchObject({ emptiedAt: AFTER.toISOString() });
  });
});

describe("sosiaRequirements", () => {
  const client = (
    named: Awaited<ReturnType<SosiaFactsClient["named"]>>,
    proven: Record<string, "proven" | "unknown"> = {},
    transfers: Record<string, SosiaBears["transfers"]> = {},
  ) => {
    const asked: string[] = [];
    return {
      asked,
      named: async (text: string) => { asked.push(`named:${text.length}`); return named; },
      prove: async (skill: string) => { asked.push(skill); return { skill, answer: proven[skill] ?? "unknown", link: "sosia:fact/40" } as const; },
      bears: async (name: string): Promise<SosiaBears> => {
        asked.push(`bears:${name}`);
        const found = transfers[name] ?? [];
        return { answer: found.length ? "transfers" : "unknown", transfers: found };
      },
    };
  };

  it("makes proven direct with the evidence that counts, and anything else unknown, never no", async () => {
    const sosia = client([
      { skill: "Welding", answer: "denied by the owner", link: "sosia:fact/2" },
      { skill: "Kiln Firing", answer: "proven", link: "sosia:fact/1", confirmed: false, evidence: [
        { link: "sosia:evidence/1", says: "Ran the kilns.", stance: "affirms", counts: true, setAside: false },
        { link: "sosia:evidence/2", says: "Kept out.", stance: null, counts: false, setAside: false },
      ] },
      { skill: "Glazing", answer: "proven", link: "not-a-fact" },
    ]);
    expect(await sosiaRequirements(["Studio Lead", "Kiln firing, glazing, welding"], sosia)).toEqual([
      { requirement: "Kiln Firing", status: "direct", crossKnowledge: [], direct: [{ nodeId: 1, kind: "skill", name: "Kiln Firing", evidence: [{ source: "sosia:evidence/1", passage: "Ran the kilns.", ownerConfirmed: false }] }] },
      { requirement: "Glazing", status: "unknown", direct: [], crossKnowledge: [] },
      { requirement: "Welding", status: "unknown", direct: [], crossKnowledge: [] },
    ]);
  });

  it("proves each domain the listing points to that Sosia did not already name", async () => {
    const sosia = client([], { Healthcare: "proven" });
    const requirements = await sosiaRequirements(["Clinic tools", "Software for clinical patient records"], sosia);
    expect(sosia.asked).toContain("Healthcare");
    expect(requirements.find((r) => r.requirement === "Healthcare")).toMatchObject({ status: "direct", direct: [{ nodeId: 40 }] });
  });

  it("asks nothing about an empty listing, and cuts a long one", async () => {
    const sosia = client([]);
    expect(await sosiaRequirements(["", " "], sosia)).toEqual([]);
    await sosiaRequirements(["x".repeat(50_000)], sosia);
    expect(sosia.asked).toEqual(["named:20000"]);
  });

  it("throws when Sosia does not answer, so the draft stops", async () => {
    await expect(sosiaRequirements(["Kiln firing"], { named: usage, prove: usage, bears: usage })).rejects.toBeInstanceOf(SosiaUnavailableError);
  });

  it("gives what transfers to a requirement Sosia does not prove as cross-knowledge, never direct (PANT-4259)", async () => {
    const welding = { from: "Brazing", fromKind: "skill", to: "Welding", edge: 12, rationale: "Same torch work on joints", confirmed: true };
    const sosia = client(
      [
        { skill: "Kiln Firing", answer: "proven", link: "sosia:fact/1", confirmed: true, evidence: [{ link: "sosia:evidence/1", says: "Ran the kilns.", stance: "affirms", counts: true }] },
        { skill: "Welding", answer: "not proven yet", link: "sosia:fact/2" },
      ],
      {},
      { "Kiln Firing": [{ ...welding, to: "Kiln Firing" }], Welding: [welding] },
    );
    expect(await sosiaRequirements(["Studio Lead", "Kiln firing, welding, glazing"], sosia)).toEqual([
      expect.objectContaining({ requirement: "Kiln Firing", status: "direct", crossKnowledge: [] }),
      { requirement: "Welding", status: "cross_knowledge", direct: [], crossKnowledge: [{ edgeId: 12, from: "Brazing", fromKind: "skill", to: "Welding", rationale: "Same torch work on joints", ownerConfirmed: true }] },
    ]);
    // Only what Sosia did not prove is asked again.
    expect(sosia.asked).toEqual(["named:41", "bears:Welding"]);
  });

  it("asks bears about a domain the listing points to", async () => {
    const sosia = client([], {}, { Healthcare: [{ from: "Lab software", fromKind: "project", to: "Healthcare", edge: 3, rationale: "Patient sample records", confirmed: false }] });
    const requirements = await sosiaRequirements(["Clinic tools", "Software for clinical patient records"], sosia);
    expect(requirements.find((r) => r.requirement === "Healthcare")).toMatchObject({ status: "cross_knowledge", crossKnowledge: [{ edgeId: 3, from: "Lab software", ownerConfirmed: false }] });
  });

  it("drafts without cross-knowledge from a Sosia that has no bears yet, and stops when bears fails otherwise", async () => {
    const older = { ...client([{ skill: "Welding", answer: "not proven yet", link: "sosia:fact/2" }]), bears: usage };
    expect(await sosiaRequirements(["Welding"], older)).toEqual([{ requirement: "Welding", status: "unknown", direct: [], crossKnowledge: [] }]);
    const broken = { ...older, bears: () => Promise.reject(new SosiaUnavailableError("it returned an answer GigRadar could not read")) };
    await expect(sosiaRequirements(["Welding"], broken)).rejects.toBeInstanceOf(SosiaUnavailableError);
  });

  it("reads `sosia bears` through the command, and nothing it does not know", async () => {
    const answer = { skill: "Welding", answer: "transfers", held: 0, transfers: [{ from: "Brazing", fromKind: "skill", link: "sosia:fact/9", fromAnswer: "proven", to: "Welding", edge: 12, relation: "transfers_to", rationale: "Torch work", confirmed: true }] };
    const script = `process.argv[1] === 'bears' && process.argv[2] === '--' ? console.log(JSON.stringify(${JSON.stringify(answer)})) : process.exit(2)`;
    expect(await sosiaFactsClient({ enabled: true, command: fakeSosia(script) }).bears("Welding")).toEqual({ answer: "transfers", transfers: [{ from: "Brazing", fromKind: "skill", to: "Welding", edge: 12, rationale: "Torch work", confirmed: true }] });
    const odd = "console.log(JSON.stringify({ answer: 'no', transfers: [] }))";
    await expect(sosiaFactsClient({ enabled: true, command: fakeSosia(odd) }).bears("Welding")).rejects.toBeInstanceOf(SosiaUnavailableError);
  });
});

describe("the daily recording intake", () => {
  const intakeConfig = {
    profile: { name: "Avery Owner" } as never,
    episodes: { git: { repos: [{ path: "/work/robot-arm" }], authors: ["avery@example.test"] } },
    sosia: config,
  };

  it("retries intake the same day after a switch cleanup failure", async () => {
    upsertCareerNode({ kind: "role", name: "Studio Potter" }, { db });
    applySosiaSwitch(own, { db });
    db.exec("CREATE TRIGGER fail_cleanup BEFORE DELETE ON career_nodes BEGIN SELECT RAISE(ABORT, 'cleanup failed'); END");
    let runs = 0;
    const runFn: typeof import("../../episodes/intake.js").runEpisodeIntake = async (_config, opts) => {
      expect(opts?.skipConsolidation).toBe(true);
      runs++;
      return {};
    };
    const options = { config: intakeConfig, timezone: "UTC", db, runFn, now: "2026-03-17T08:00:00Z", askSosia: async () => own };
    await expect(runDailyEpisodeIntake(options)).rejects.toThrow("cleanup failed");
    expect(runs).toBe(0);
    expect(readSosiaSwitch({ db })?.emptiedAt).toBeUndefined();
    expect(() => db.exec("UPDATE career_nodes SET name = 'Changed'")).toThrow("refused this update");
    db.exec("DROP TRIGGER fail_cleanup");
    expect(await runDailyEpisodeIntake(options)).toEqual({ day: "2026-03-17" });
    expect(runs).toBe(1);
    expect(await runDailyEpisodeIntake(options)).toBeUndefined();
  });

  it("collects daily without consolidation while own, and resumes consolidation in mirror", async () => {
    const skips: Array<boolean | undefined> = [];
    const runFn: typeof import("../../episodes/intake.js").runEpisodeIntake = async (_config, opts) => {
      skips.push(opts?.skipConsolidation);
      upsertEpisode({ source: "circleback", externalId: String(skips.length), occurredAt: SINCE, title: "Intro", body: "Hello" }, { db });
      return {};
    };
    const options = { config: intakeConfig, timezone: "UTC", db, runFn, now: "2026-03-03T08:00:00Z", askSosia: async () => own };
    expect(await runDailyEpisodeIntake(options)).toEqual({ day: "2026-03-03" });
    expect(await runDailyEpisodeIntake(options)).toBeUndefined();
    await runDailyEpisodeIntake({ ...options, now: "2026-03-04T08:00:00Z", askSosia: usage });
    await runDailyEpisodeIntake({ ...options, config: { ...intakeConfig, sosia: undefined }, now: "2026-03-05T08:00:00Z" });
    await runDailyEpisodeIntake({ ...options, now: "2026-03-06T08:00:00Z", askSosia: async () => mirror });
    expect(skips).toEqual([true, true, true, false]);
    expect(db.prepare("SELECT count(*) AS n FROM episodes").get()).toEqual({ n: 4 });
  });

  it("asks Sosia once a day, however often the scheduler comes by", async () => {
    let asks = 0;
    const askSosia = async () => {
      asks += 1;
      return mirror;
    };
    const options = { config: intakeConfig, timezone: "UTC", db, runFn: async () => ({}), askSosia };
    for (const time of ["08:00", "08:05", "08:10"]) await runDailyEpisodeIntake({ ...options, now: `2026-03-03T${time}:00Z` });
    expect(asks).toBe(1);
    expect(readSosiaSwitch({ db })?.checkedAt).toBe("2026-03-03T08:00:00.000Z");
    await runDailyEpisodeIntake({ ...options, now: "2026-03-04T08:00:00Z" });
    expect(asks).toBe(2);
  });
});

it("removes legacy intake triggers at startup without asking Sosia or weakening career guards", () => {
  const dir = mkdtempSync(join(tmpdir(), "gigradar-legacy-switch-"));
  let legacy: DatabaseSync | undefined;
  try {
    const file = join(dir, "invented.db");
    legacy = openIsolatedDb(file);
    applySosiaSwitch(own, { db: legacy });
    for (const table of ["episodes", "corpus_sources"]) {
      for (const operation of ["insert", "update", "delete"]) {
        legacy.exec(`CREATE TRIGGER sosia_owns_${table}_${operation} BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT, 'old rule'); END`);
      }
    }
    legacy.close();
    legacy = undefined;
    for (let reopen = 0; reopen < 2; reopen++) {
      legacy = openIsolatedDb(file);
      expect(legacy.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'sosia_owns_%'").get()).toEqual({ n: 27 });
      upsertEpisode({ source: "circleback", externalId: "m1", occurredAt: SINCE, title: "Intro", body: "Hello" }, { db: legacy });
      recordCorpusSources([{ source: "notes.md", kind: "document", status: "cached" }], { db: legacy });
      expect(readSosiaSwitch({ db: legacy })).toMatchObject(own);
      expect(() => upsertCareerNode({ kind: "skill", name: "Welding" }, { db: legacy })).toThrow("refused this insert on career_nodes");
      legacy.close();
      legacy = undefined;
    }
  } finally {
    legacy?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
