// so-25: GigRadar's half of the switch. Sosia is a stub answer or a stand-in
// command; never a real twin. Every name below is invented.
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDailyEpisodeIntake } from "../../../scheduler/episodes.js";
import { upsertCareerNode } from "../../store/career-graph.js";
import { openIsolatedDb } from "../../store/db.js";
import { upsertEpisode } from "../../store/episodes.js";
import { SosiaUnavailableError } from "../compare.js";
import {
  applySosiaSwitch,
  checkSosiaSwitch,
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

  it("guards all eleven tables, the episode store's writers included", () => {
    applySosiaSwitch(own, { db });
    for (const table of SOSIA_OWNED_TABLES) {
      // The refusal comes before any check of the row itself.
      expect(() => db.prepare(`INSERT INTO ${table} DEFAULT VALUES`).run(), table).toThrow(`refused this insert on ${table}`);
    }
    expect(() => upsertEpisode({ source: "circleback", externalId: "m1", occurredAt: SINCE, title: "Intro", body: "Hello" }, { db })).toThrow(
      "refused this insert on episodes",
    );
  });

  it("names a refusal as CareerTablesReadOnlyError, and nothing else", () => {
    applySosiaSwitch(own, { db });
    let caught: unknown;
    try {
      db.prepare("INSERT INTO career_edges DEFAULT VALUES").run();
    } catch (error) {
      caught = error;
    }
    expect(readOnlyRefusal(caught)).toMatchObject({ name: "CareerTablesReadOnlyError", table: "career_edges", operation: "insert", since: SINCE });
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

  it("skips the day with a note while the tables are read-only", async () => {
    let runs = 0;
    const runFn = async () => { runs++; return {}; };
    const skipped = `Sosia owns the career records since ${SINCE}; GigRadar's episode tables are read-only, so recordings are taken in Sosia`;
    expect(await runDailyEpisodeIntake({ config: intakeConfig, timezone: "UTC", db, runFn, now: "2026-03-03T08:00:00Z", askSosia: async () => own })).toEqual({
      day: "2026-03-03", circleback: { skipped }, git: { skipped },
    });
    expect(runs).toBe(0);
    expect(await runDailyEpisodeIntake({ config: intakeConfig, timezone: "UTC", db, runFn, now: "2026-03-04T08:00:00Z", askSosia: async () => mirror })).toMatchObject({ day: "2026-03-04" });
    expect(runs).toBe(1);
  });

  it("keeps skipping after a switch it saw, with the setting off", async () => {
    applySosiaSwitch(own, { db });
    let runs = 0;
    const result = await runDailyEpisodeIntake({ config: { ...intakeConfig, sosia: undefined }, timezone: "UTC", db, runFn: async () => { runs++; return {}; }, now: "2026-03-03T08:00:00Z" });
    expect(result?.git).toEqual({ skipped: expect.stringContaining("read-only") });
    expect(runs).toBe(0);
  });
});
