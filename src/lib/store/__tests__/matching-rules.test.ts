// ensureMatchingRules(): stored gigs are judged again once per rules version. Invented gigs only.
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { listIssues } from "../../notify/issues.js";
import { getLevelReadiness } from "../../status/level-readiness.js";
import type { CompAnomaly, Config, Gig, Rate } from "../../types.js";
import { rescoreAndPruneApplyQueue } from "../../apply/pacing.js";
import { enqueueApplication, listApplyQueue } from "../apply-queue.js";
import { getGig, recordScan, setCompAnomaly, setPriorityLevel, setStatus } from "../gigs.js";
import { ensureMatchingRules, lastMatchingRulesRun, MATCHING_RULES_VERSION, NO_LEVEL } from "../matching-rules.js";
import { at, useTempDb } from "./apply-store-helpers.js";

const t = useTempDb("matching-rules");
let log: MockInstance<typeof console.error>;
beforeEach(() => { log = vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

const config = {
  profile: { name: "Ada", roles: [], skills: [], timezone: "UTC" },
  sources: [{ id: "src", enabled: true, groupIds: ["g"] }],
  groups: ["g", "other"].map((id) => ({ id, label: id, needs: { freshStageOnly: false, remoteOnly: false, engagementProfiles: [
    { id: `${id}-part`, label: "Part", types: ["fractional"], minRate: 80_000, highRate: 300_000, rateUnit: "year" },
    { id: `${id}-hourly`, label: "Hourly", types: ["contract"], minRate: 100, highRate: 200, maxHours: 20, maxHoursAtHighRate: 40, rateUnit: "hour" },
  ] } })),
  apply: { priorityLevels: [
    { id: "contract", label: "Contract", rate: { atLeast: 100, unit: "hour" }, engagement: { types: ["contract"], unknownType: "exclude" }, groupIds: ["g"] },
    { id: "part", label: "Part", rate: { atLeast: 80_000, unit: "year" }, engagement: { types: ["fractional"], unknownType: "exclude" }, groupIds: ["g"] },
  ] },
} as unknown as Config;

function addGig(id: string, gig: Partial<Gig> = {}) {
  recordScan([{ sourceId: "src", isFullScan: false, gigs: [{
    sourceId: "src", externalId: id, title: `Lead ${id}`, company: `Example ${id}`, url: `https://example.com/${id}`,
    rate: { unit: "hour", min: 120 }, matchedGroupIds: [], matchedRankBuckets: { g: { bucket: "Picked", source: "ai", confirmed: false } }, ...gig,
  }] }], { db: t.db(), now: at(0) });
  setPriorityLevel(`src:${id}`, { levelId: null, reasons: [], source: "rule", cause: "not-comparable" }, { db: t.db() });
}
const gig = (id: string) => getGig(`src:${id}`, { db: t.db() })!;
const run = (minute = 1, c = config) => ensureMatchingRules(c, { db: t.db(), now: at(minute) });
const rows = () => t.db().prepare("SELECT * FROM matching_rules_runs").all();
const allGigs = () => t.db().prepare("SELECT * FROM gigs ORDER BY key").all();

it("matches groups and levels again once per version, and stores the counts", () => {
  addGig("a");
  addGig("b", { title: "Fractional Lead", rate: { unit: "year", min: 90_000 } });
  addGig("low", { rate: { unit: "hour", min: 20 } });

  expect(run()).toMatchObject({ version: MATCHING_RULES_VERSION, evaluated: 3, keptManual: 0, before: { [NO_LEVEL]: 3 }, after: { contract: 1, part: 1, [NO_LEVEL]: 1 } });
  expect(gig("a")).toMatchObject({ priorityLevel: "contract", priorityLevelSource: "rule", matchedGroupIds: ["g"], matchBand: "in-band" });
  expect(gig("a").priorityReasons).toContain("type inferred from pay unit: contract");
  // An inferred type is never stored as a stated one.
  expect(gig("a").employmentType).toBeUndefined();
  expect(gig("b")).toMatchObject({ priorityLevel: "part", matchedProfileIds: ["g-part"] });
  expect(gig("low")).toMatchObject({ priorityLevel: null, matchedGroupIds: [] });
  // Only the match and the level are worked out again.
  expect(gig("a").matchedRankBuckets).toEqual({ g: { bucket: "Picked", source: "ai", confirmed: false } });
  expect(lastMatchingRulesRun({ db: t.db() })).toEqual({
    version: MATCHING_RULES_VERSION, ranAt: at(1), before: { [NO_LEVEL]: 3 }, after: { contract: 1, part: 1, [NO_LEVEL]: 1 }, keptManual: 0, flagsCleared: 0, flagsRemaining: 0, matchesLost: 0, matchesKept: 0,
  });

  const after = [allGigs(), rows()];
  expect(run(2)).toBeNull();
  expect([allGigs(), rows()]).toEqual(after);
});

it("keeps manual levels, and leaves applied, archived and ignored gigs alone", () => {
  for (const id of ["manual", "none", "applied", "archived", "ignored", "open"]) addGig(id);
  setPriorityLevel("src:manual", { levelId: "part", reasons: ["mine"], source: "manual" }, { db: t.db() });
  setPriorityLevel("src:none", { levelId: null, reasons: [], source: "manual" }, { db: t.db() });
  for (const status of ["applied", "archived", "ignored"] as const) setStatus(`src:${status}`, status, { db: t.db() });
  const untouched = () => t.db().prepare("SELECT * FROM gigs WHERE key != 'src:open' ORDER BY key").all();
  const before = untouched();

  expect(run()).toMatchObject({ evaluated: 1, keptManual: 2, before: { part: 1, [NO_LEVEL]: 2 }, after: { contract: 1, part: 1, [NO_LEVEL]: 1 } });
  expect(untouched()).toEqual(before);
  expect(gig("open").priorityLevel).toBe("contract");
});

it("runs again when the stored version is older, and not when it is newer", () => {
  addGig("a");
  run();
  setPriorityLevel("src:a", { levelId: null, reasons: [], source: "rule" }, { db: t.db() });
  t.db().prepare("UPDATE matching_rules_runs SET version = ?").run(MATCHING_RULES_VERSION + 1);
  expect(run()).toBeNull();
  expect(gig("a").priorityLevel).toBeNull();
  t.db().prepare("UPDATE matching_rules_runs SET version = ?").run(MATCHING_RULES_VERSION - 1);
  expect(run()).toMatchObject({ evaluated: 1 });
  expect(rows()).toHaveLength(2);
});

it("does not place title-only imports", () => {
  addGig("a", { assessment: "title-only" });
  run();
  expect(gig("a")).toMatchObject({ priorityLevel: null, unleveledCause: "title-only" });
});

it("keeps a group that the AI check turned down out of the match", () => {
  addGig("a", { aiFlags: { g: { confirmed: false, reason: "no" } } });
  run();
  expect(gig("a").matchedGroupIds).toEqual([]);
});

it("changes nothing and raises one issue when it fails, then clears it when a later run works", () => {
  addGig("a");
  addGig("b");
  t.db().exec("CREATE TRIGGER broken BEFORE UPDATE ON gigs WHEN OLD.key = 'src:b' BEGIN SELECT RAISE(ABORT, 'private 123'); END");
  const before = allGigs();
  expect(run(1)).toBeNull();
  expect(run(2)).toBeNull();
  expect(allGigs()).toEqual(before);
  expect(rows()).toEqual([]);
  const open = () => listIssues({ open: true }, { db: t.db() });
  expect(open()).toHaveLength(1);
  expect(JSON.stringify([open(), log.mock.calls])).not.toContain("private");

  t.db().exec("DROP TRIGGER broken");
  expect(run(3)).toMatchObject({ evaluated: 2 });
  expect(open()).toEqual([]);
});

it("logs how long it took and how many gigs it read, and no pay figure", () => {
  addGig("a");
  run();
  expect(log.mock.calls).toEqual([[expect.stringMatching(/matching rules .* read 1 gig\(s\) with status new.* in \d+ ms/)]]);
  expect(log.mock.calls.join()).not.toContain("120");
});

it("counts only gigs whose listing is still up, as readiness does, but places the others too", () => {
  addGig("a");
  addGig("gone");
  t.db().prepare("UPDATE gigs SET unavailable_since = ? WHERE key = 'src:gone'").run(at(0));
  expect(run()).toMatchObject({ evaluated: 2, before: { [NO_LEVEL]: 1 }, after: { contract: 1 } });
  expect(gig("gone").priorityLevel).toBe("contract");
  const { counts } = getLevelReadiness(config, { db: t.db() });
  expect(counts.find((c) => c.levelId === "contract")?.openGigs).toBe(1);
});

/** Another program finishes the run at the moment this one asks for the write lock. */
function otherProgramRunsFirst(then: (sql: string) => void) {
  const db = t.db();
  const exec = db.exec.bind(db);
  vi.spyOn(db, "exec").mockImplementationOnce((sql) => {
    expect(sql).toBe("BEGIN IMMEDIATE");
    exec(`INSERT INTO matching_rules_runs (version, ran_at, before_json, after_json, kept_manual) VALUES (${MATCHING_RULES_VERSION}, '${at(0)}', '{}', '{}', 0)`);
    then(sql);
    exec(sql);
  });
}

it("does nothing when another program did the run while this one waited for the lock", () => {
  addGig("a");
  otherProgramRunsFirst(() => {});
  const prepare = vi.spyOn(t.db(), "prepare");
  expect(run()).toBeNull();
  // The version row's key would roll a second run back, so look at the work itself.
  expect(prepare.mock.calls.filter(([sql]) => /UPDATE gigs|INSERT INTO matching_rules_runs/.test(sql))).toEqual([]);
  expect(gig("a").priorityLevel).toBeNull();
  expect(rows()).toHaveLength(1);
  expect(listIssues({ open: true }, { db: t.db() })).toEqual([]);
});

it("raises no issue when the wait for the lock timed out but the run was done by another program", () => {
  addGig("a");
  otherProgramRunsFirst(() => { throw new Error("database is locked"); });
  expect(run()).toBeNull();
  expect(listIssues({ open: true }, { db: t.db() })).toEqual([]);
  expect(log).not.toHaveBeenCalled();
});

it("clears an open issue on a later check, also when another program did the run", () => {
  addGig("a");
  t.db().exec("CREATE TRIGGER broken BEFORE UPDATE ON gigs BEGIN SELECT RAISE(ABORT, 'broken'); END");
  run();
  expect(listIssues({ open: true }, { db: t.db() })).toHaveLength(1);
  t.db().prepare("INSERT INTO matching_rules_runs (version, ran_at, before_json, after_json, kept_manual) VALUES (?, ?, '{}', '{}', 0)").run(MATCHING_RULES_VERSION, at(1));
  expect(run(2)).toBeNull();
  expect(listIssues({ open: true }, { db: t.db() })).toEqual([]);
});

const flag = (originalRate: Rate, over: Partial<CompAnomaly> = {}): Partial<Gig> => ({ rate: originalRate, compAnomaly: {
  status: "flagged-unverified", triggers: ["text-unit-mismatch"], source: "heuristic", reason: "test", checkedAt: at(0), originalRate, ...over,
} });

it("clears a heuristic pay flag that no trigger supports any more, and stores how many were cleared and remain", () => {
  addGig("real", { ...flag({ unit: "hour", max: 1_400 }, { triggers: ["hourly-over-1000"] }), description: "Lead a team." });
  addGig("pinned", flag({ unit: "hour", max: 1_300 }));
  setPriorityLevel("src:pinned", { levelId: "part", reasons: ["mine"], source: "manual" }, { db: t.db() });
  addGig("typo", flag({ unit: "hour", max: 90_000 }));
  addGig("model", flag({ unit: "hour", max: 1_400 }, { source: "llm" }));
  addGig("owner", flag({ unit: "hour", max: 1_400 }, { source: "manual", status: "owner-confirmed" }));
  addGig("applied", flag({ unit: "hour", max: 1_400 }));
  setStatus("src:applied", "applied", { db: t.db() });
  enqueueApplication({ gigKey: "src:real", platform: "example", url: "https://example.com/real", role: "Lead", payTop: null }, { db: t.db(), now: at(0) });

  const byDay = { day: "$1,200/day", bar: "$1,200 | per day", vat: "$1,200 ex VAT per day", dot: "€1.200 per day", bare: "$1,200 day" };
  const raw = { cardRate: { min: 1_200, max: 1_200, unit: "hour" } };
  for (const [id, description] of Object.entries(byDay)) addGig(id, { ...flag({ unit: "hour", max: 1_200 }, { triggers: ["hourly-over-1000"] }), description, raw });
  expect(run()).toMatchObject({ flagsCleared: 2, flagsRemaining: 6 });
  for (const id of Object.keys(byDay)) expect(gig(id).compAnomaly, id).toBeDefined();
  expect(lastMatchingRulesRun({ db: t.db() })).toMatchObject({ flagsCleared: 2, flagsRemaining: 6 });
  expect(gig("real").compAnomaly).toBeUndefined();
  expect(gig("real")).toMatchObject({ rate: { unit: "hour", max: 1_400 }, priorityLevel: "contract", matchBand: "in-band" });
  expect(gig("real").priorityReasons).not.toContainEqual(expect.stringContaining("check pay"));
  expect(listApplyQueue({}, { db: t.db() })[0]?.payTop).toBe(1_400 * 2_080);
  expect(gig("pinned")).toMatchObject({ compAnomaly: undefined, priorityLevel: "part", priorityLevelSource: "manual", matchBand: "in-band" });
  expect(gig("typo")).toMatchObject({ compAnomaly: { status: "flagged-unverified" }, priorityLevel: "contract" });
  expect(gig("typo").priorityReasons).toContain("check pay: placed on the posted figure");
  for (const id of ["model", "owner", "applied"]) expect(gig(id).compAnomaly, id).toBeDefined();
});

it("judges stored flags by the owner's own limits", () => {
  addGig("a", flag({ unit: "hour", max: 1_400 }));
  expect(run(1, { ...config, apply: { ...config.apply, payCheck: { hourlyAbove: 1_000 } } })).toMatchObject({ flagsCleared: 0, flagsRemaining: 1 });
  expect(gig("a").compAnomaly).toBeDefined();
});

// Judged by an importer that had read the posting; the store holds no text and no score. By its title and pay it fails group g.
const imported: Partial<Gig> = {
  rate: { unit: "hour", min: 20 }, matchedGroupIds: ["g"], tier: "green", matchBand: "in-band", matchedProfileIds: ["g-hourly"],
  matchedGroupTiers: { g: "green" }, matchedGroupBands: { g: "in-band" }, matchedGroupProfileIds: { g: ["g-hourly"] },
};
const open = { ...config, sources: [{ id: "src", enabled: true, groupIds: ["g", "easy"] }], groups: [config.groups[0]!, {
  id: "easy", label: "Easy", needs: { freshStageOnly: false, remoteOnly: false, engagementProfiles: [
    { id: "easy-hourly", label: "Hourly", types: ["contract"], minRate: 10, highRate: 200, maxHours: 20, maxHoursAtHighRate: 40, rateUnit: "hour" }] },
}] } as unknown as Config;
const kept = { tier: "green", matchBand: "in-band", matchedProfileIds: ["g-hourly"], matchedGroupTiers: { g: "green" },
  matchedGroupBands: { g: "in-band" }, matchedGroupProfileIds: { g: ["g-hourly"] }, matchScore: undefined, matchedGroupScores: undefined };

it.each([undefined, "", "  "])("only adds to a gig without a description: %o", (description) => {
  addGig("a", { ...imported, description });
  expect(run(1, open)).toMatchObject({ matchesLost: 0, matchesKept: 1 });
  expect(gig("a")).toMatchObject({ ...kept, matchedGroupIds: ["g", "easy"],
    matchedGroupBands: { g: "in-band", easy: "in-band" }, matchedGroupProfileIds: { g: ["g-hourly"], easy: ["easy-hourly"] } });
  expect(gig("a").matchedGroupTiers).toMatchObject({ g: "green", easy: expect.any(String) });
  expect(lastMatchingRulesRun({ db: t.db() })).toMatchObject({ matchesLost: 0, matchesKept: 1 });
});

it("only adds on a pay correction too, and still sets the level by the new pay", () => {
  addGig("a", { ...imported, rate: { unit: "hour", min: 120 } });
  setCompAnomaly("src:a", { ...flag({ unit: "hour", min: 120 }).compAnomaly!, source: "manual", status: "unit-corrected", correctedRate: { unit: "hour", min: 20 } }, { db: t.db(), config });
  expect(gig("a")).toMatchObject({ ...kept, matchedGroupIds: ["g"], priorityLevel: null, unleveledCause: "below-floors" });
});

it("keeps a flat tier and band that no group entry repeats, when a new group brings its own", () => {
  addGig("a", { ...imported, matchedGroupTiers: undefined, matchedGroupBands: undefined, matchedGroupProfileIds: undefined });
  run(1, open);
  expect(gig("a")).toMatchObject({ ...kept, matchedGroupTiers: { g: "green" }, matchedGroupBands: { g: "in-band", easy: "in-band" },
    matchedGroupProfileIds: { g: ["g-hourly"], easy: ["easy-hourly"] } });
});

it("never lowers a tier for a group that newly matches", () => {
  addGig("a", { ...imported, rate: { unit: "hour", min: 120 }, matchedGroupIds: [] });
  run();
  expect(gig("a")).toMatchObject({ matchedGroupIds: ["g"], tier: "green", matchedGroupTiers: { g: "green" } });
});

it("keeps the level of a gig that has no text and no stored group list", () => {
  const unassessed = { rate: { unit: "hour", min: 150 }, weeklyHours: 45, matchedGroupIds: undefined, tier: "green" } as const;
  for (const id of ["a", "b"]) addGig(id, unassessed);
  setPriorityLevel("src:a", { levelId: "contract", reasons: [], source: "rule" }, { db: t.db() });
  enqueueApplication({ gigKey: "src:a", platform: "example", url: "https://example.com/a", role: "Lead" }, { db: t.db(), now: at(0) });
  expect(run()).toMatchObject({ matchesLost: 0, matchesKept: 0 });
  expect(gig("a")).toMatchObject({ matchedGroupIds: undefined, tier: "green", priorityLevel: "contract" });
  expect(rescoreAndPruneApplyQueue(config, { db: t.db(), now: at(2) }).evicted).toEqual([]);

  setCompAnomaly("src:b", { ...flag({ unit: "hour", min: 150 }).compAnomaly!, source: "manual", status: "owner-confirmed" }, { db: t.db(), config });
  expect(gig("b")).toMatchObject({ matchedGroupIds: undefined, priorityLevel: "contract" });
});

it("keeps a null group list, and the level tied to another group, when a group newly matches", () => {
  const c = structuredClone(open);
  c.apply!.priorityLevels = [{ ...config.apply!.priorityLevels![0]!, rate: { atLeast: 15, unit: "hour" } }];
  const unlisted = { ...imported, matchedGroupIds: undefined, matchedGroupTiers: undefined, matchedGroupBands: undefined, matchedGroupProfileIds: undefined };
  for (const id of ["a", "b"]) addGig(id, unlisted);
  setCompAnomaly("src:b", { ...flag({ unit: "hour", min: 20 }).compAnomaly!, source: "manual", status: "owner-confirmed" }, { db: t.db(), config: c });
  const check = (id: string) => expect(gig(id), id).toMatchObject({ ...kept, matchedGroupIds: undefined, priorityLevel: "contract",
    matchedGroupTiers: { g: "green", easy: expect.any(String) }, matchedGroupBands: { g: "in-band", easy: "in-band" },
    matchedGroupProfileIds: { g: ["g-hourly"], easy: ["easy-hourly"] } });
  check("b");
  expect(run(1, c)).toMatchObject({ matchesLost: 0, matchesKept: 0 });
  check("a");
  check("b");
});

it("does not replace what a gig with a null group list has stored for a group that matches", () => {
  addGig("a", { ...imported, rate: { unit: "hour", min: 120 }, matchedGroupIds: undefined, matchBand: "near-band", matchedProfileIds: ["mine"],
    matchedGroupBands: { g: "near-band" }, matchedGroupProfileIds: { g: ["mine"] } });
  run();
  expect(gig("a")).toMatchObject({ matchedGroupIds: undefined, tier: "green", matchBand: "near-band", matchedProfileIds: ["mine"], matchScore: undefined,
    matchedGroupTiers: { g: "green" }, matchedGroupBands: { g: "near-band" }, matchedGroupProfileIds: { g: ["mine"] } });
});

it.each([
  ["an empty map", {}],
  ["a map without the kept group", { gone: "yellow" }],
] as const)("does not let a new group hide the flat tier: %s", (_name, matchedGroupTiers) => {
  const c = structuredClone(open);
  c.groups[1]!.roleArea = { coreTitles: [], keywords: [], redKeywords: ["lead"] };
  addGig("a", { ...imported, rate: { unit: "hour", min: 20 }, matchedGroupTiers: { ...matchedGroupTiers }, matchedGroupBands: {}, matchedGroupProfileIds: {} });
  enqueueApplication({ gigKey: "src:a", platform: "example", url: "https://example.com/a", role: "Lead" }, { db: t.db(), now: at(0) });
  setPriorityLevel("src:a", { levelId: "contract", reasons: ["mine"], source: "manual" }, { db: t.db() });
  setCompAnomaly("src:a", { ...flag({ unit: "hour", min: 20 }).compAnomaly!, source: "manual", status: "owner-confirmed" }, { db: t.db(), config: c });
  expect(gig("a")).toMatchObject({ matchedGroupIds: ["g", "easy"], tier: "green", matchBand: "in-band" });
  expect(gig("a").matchedGroupTiers).toEqual({ g: "green", easy: "red" });
  expect(gig("a").matchedGroupBands).toEqual({ g: "in-band", easy: "in-band" });
  expect(gig("a").matchedGroupProfileIds).toEqual({ g: ["g-hourly"], easy: ["easy-hourly"] });
  expect(rescoreAndPruneApplyQueue(c, { db: t.db(), now: at(2) }).evicted).toEqual([]);
});

it("drops a group that is gone or no longer in scope from a gig without text", () => {
  const all = { matchedGroupIds: ["g", "other", "deleted"], matchedGroupTiers: { g: "green", other: "green", deleted: "green" } } as const;
  addGig("a", { ...imported, matchedGroupIds: [...all.matchedGroupIds], matchedGroupTiers: all.matchedGroupTiers,
    matchedGroupBands: { deleted: "in-band" }, matchedGroupProfileIds: undefined });
  expect(run()).toMatchObject({ matchesLost: 1, matchesKept: 1 });
  expect(gig("a")).toMatchObject({ matchedGroupIds: ["g"], tier: "green", matchedGroupTiers: { g: "green" }, matchedGroupBands: undefined });
});

it("takes the match from a gig whose text no longer matches, or that the AI check turned down, and counts it", () => {
  addGig("text", { ...imported, description: "Lead a team." });
  addGig("ai", { ...imported, aiFlags: { g: { confirmed: false, reason: "no" } } });
  expect(run()).toMatchObject({ matchesLost: 2, matchesKept: 0 });
  expect(gig("text")).toMatchObject({ matchedGroupIds: [], tier: "yellow", matchBand: "out-of-band" });
  expect(gig("ai")).toMatchObject({ matchedGroupIds: [], tier: "yellow" });
});

it("puts back a row that was evicted before its gig had a level", () => {
  for (const id of ["a", "low"]) {
    addGig(id, { rate: { unit: "hour", min: id === "a" ? 120 : 20 } });
    enqueueApplication({ gigKey: `src:${id}`, platform: "example", url: `https://example.com/${id}`, role: "Lead" }, { db: t.db(), now: at(0) });
  }
  t.db().prepare("UPDATE apply_queue SET state = 'parked', last_status = 'skipped', last_note = 'evicted before apply: gig rate is out-of-band'").run();
  expect(run()).toMatchObject({ revived: 1 });
  expect(listApplyQueue({ state: "queued" }, { db: t.db() }).map((item) => item.gigKey)).toEqual(["src:a"]);
});
