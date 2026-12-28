// ensureMatchingRules(): stored gigs are judged again once per rules version. Invented gigs only.
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { listIssues } from "../../notify/issues.js";
import type { Config, Gig } from "../../types.js";
import { getGig, recordScan, setPriorityLevel, setStatus } from "../gigs.js";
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
  expect(gig("a").priorityReasons).toContain("type inferred from pay unit");
  // An inferred type is never stored as a stated one.
  expect(gig("a").employmentType).toBeUndefined();
  expect(gig("b")).toMatchObject({ priorityLevel: "part", matchedProfileIds: ["g-part"] });
  expect(gig("low")).toMatchObject({ priorityLevel: null, matchedGroupIds: [] });
  // Only the match and the level are worked out again.
  expect(gig("a").matchedRankBuckets).toEqual({ g: { bucket: "Picked", source: "ai", confirmed: false } });
  expect(lastMatchingRulesRun({ db: t.db() })).toEqual({
    version: MATCHING_RULES_VERSION, ranAt: at(1), before: { [NO_LEVEL]: 3 }, after: { contract: 1, part: 1, [NO_LEVEL]: 1 }, keptManual: 0,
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
  expect(log.mock.calls).toEqual([[expect.stringMatching(/matching rules .* read 1 open gig\(s\).* in \d+ ms/)]]);
  expect(log.mock.calls.join()).not.toContain("120");
});
