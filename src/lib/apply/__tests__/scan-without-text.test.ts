// plt-18: a scan judges a known job with the text the store already has. Invented gigs only.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyAiVerification } from "../../matching/ai-verify.js";
import { registerSource } from "../../sources/source.js";
import { at, useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { ensureMatchingRules } from "../../store/matching-rules.js";
import { getGig, recordScan, setStatus } from "../../store/index.js";
import type { Config, Gig, GroupConfig } from "../../types.js";
import { draftPayTerms, postedAsk } from "../pay.js";
import { importSourceSnapshot, runRadar } from "../runner.js";

vi.mock("../../matching/ai-verify.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../matching/ai-verify.js")>();
  return { ...actual, applyAiVerification: vi.fn(actual.applyAiVerification) };
});

let listings: Gig[] = [];
registerSource({
  id: "src", label: "Test double", auth: "none", fetch: async () => listings,
  pageExtractor: { pageUrls: [], script: "", parse: () => [], normalize: (rows: unknown) => rows as Gig[] } as never,
});

const t = useTempDb("scan-without-text");
beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); vi.mocked(applyAiVerification).mockClear(); });

const group = (id: string, minRate: number, roleArea?: GroupConfig["roleArea"]) => ({ id, label: id, roleArea, needs: { freshStageOnly: false, remoteOnly: false, engagementProfiles: [
  { id: `${id}-hourly`, label: "Hourly", types: ["contract"], minRate, highRate: 5_000, maxHours: 40, maxHoursAtHighRate: 40, rateUnit: "hour" },
] } });
const config = {
  profile: { name: "Ada", roles: [], skills: [], timezone: "UTC" },
  sources: [{ id: "src", enabled: true }],
  groups: [group("g", 100, { coreTitles: [], keywords: ["platform"], redKeywords: [] })],
  apply: { priorityLevels: [
    { id: "platform", label: "Platform", rate: { atLeast: 100, unit: "hour" }, descriptionKeywords: ["platform"], groupIds: ["g"] },
    { id: "any", label: "Any", rate: { atLeast: 10, unit: "hour" }, groupIds: ["g"] },
  ] },
} as unknown as Config;
/** With a second group that a 20-dollar gig passes. */
const wider = { ...config, groups: [...config.groups, group("easy", 10)] } as unknown as Config;

const listing = (id: string, over: Partial<Gig> = {}): Gig => ({
  sourceId: "src", externalId: id, title: `Lead ${id}`, company: `Example ${id}`, url: `https://example.com/${id}`, rate: { unit: "hour", min: 120 }, ...over,
});
const card = ({ description: _text, ...rest }: Gig): Gig => rest;
const stored = (id: string) => getGig(`src:${id}`, { db: t.db() })!;
const scan = (gigs: Gig[], minute: number, c = config) => {
  listings = gigs;
  return runRadar(c, { db: t.db(), now: at(minute) });
};

// Judged by an importer that had read the posting: no text and no score is stored. By its title and pay it fails group g.
const imported: Partial<Gig> = {
  rate: { unit: "hour", min: 20 }, matchedGroupIds: ["g"], tier: "green", matchBand: "in-band", matchedProfileIds: ["g-hourly"],
  matchedGroupTiers: { g: "green" }, matchedGroupBands: { g: "in-band" }, matchedGroupProfileIds: { g: ["g-hourly"] },
};
function store(gig: Gig, c = config) {
  recordScan([{ sourceId: "src", isFullScan: false, gigs: [gig] }], { db: t.db(), now: at(0) });
  ensureMatchingRules(c, { db: t.db(), now: at(0) });
}

it.each([undefined, "", "  \n"])("judges a card without text (%o) by the stored text", async (description) => {
  const full = listing("a", { description: "Own the platform." });
  await scan([full], 1);
  const before = stored("a");
  expect(before).toMatchObject({ tier: "green", priorityLevel: "platform", assessment: "full", matchedGroupIds: ["g"] });

  const { passed } = await scan([{ ...full, description }], 2);
  expect(stored("a")).toEqual({ ...before, lastSeen: at(2) });
  // The draft that may follow is written from this gig.
  expect(passed[0]).toMatchObject({ tier: "green", gig: { description: "Own the platform.", assessment: "full" } });
  // The source's own object stays as it was.
  expect(listings[0]!.description).toBe(description);
});

it("does the same for a snapshot import", async () => {
  const full = listing("a", { description: "Own the platform." });
  await scan([full], 1);
  const before = stored("a");
  await importSourceSnapshot(config, "src", { listings: [card(full)] }, { db: t.db(), now: at(2) });
  expect(stored("a")).toEqual({ ...before, lastSeen: at(2) });
});

it("keeps a check-pay flag that the stored text raised, and takes no ask from the figure", async () => {
  const odd = listing("a", { rate: { unit: "hour", max: 1_200 }, description: "Own the platform. $1,200/day." });
  await scan([odd], 1);
  expect(stored("a").compAnomaly?.triggers).toEqual(["text-unit-mismatch"]);
  await scan([card(odd)], 2);
  const after = stored("a");
  expect(after).toMatchObject({ compAnomaly: { status: "flagged-unverified", triggers: ["text-unit-mismatch"] }, priorityLevel: "platform" });
  expect(postedAsk(after, "hour")).toBeUndefined();
  expect(draftPayTerms(after, config)?.hourlyAsk).not.toBe(1_200);
});

it("only adds to a match that came from an import, in every later scan", async () => {
  store(listing("a", imported));
  expect(stored("a")).toMatchObject({ priorityLevel: "any", matchScore: undefined });
  for (const minute of [1, 2, 3]) {
    const { passed } = await scan([listing("a", { rate: imported.rate })], minute, wider);
    const after = stored("a");
    expect(after).toMatchObject({
      matchedGroupIds: ["g", "easy"], tier: "green", matchBand: "in-band", matchedProfileIds: ["g-hourly"], priorityLevel: "any",
      matchedGroupTiers: { g: "green", easy: "yellow" }, matchedGroupBands: { g: "in-band", easy: "in-band" },
      matchedGroupProfileIds: { g: ["g-hourly"], easy: ["easy-hourly"] },
    });
    expect([after.matchScore, after.matchedGroupScores]).toEqual([undefined, undefined]);
    expect(passed).toMatchObject([{ tier: "green", matchBand: "in-band", matchedProfiles: ["g-hourly"], gig: { matchedGroupIds: ["g", "easy"] } }]);
    expect(passed[0]!.reasons.join("\n")).toMatch(/kept/);
  }
});

it("still keeps an imported match whose score map is stored but empty", async () => {
  // Also when the rules run before the scan adds a group: that must not store a score.
  store(listing("a", { ...imported, matchedGroupScores: {} }), wider);
  expect(stored("a")).toMatchObject({ matchedGroupIds: ["g", "easy"], matchScore: undefined, matchedGroupScores: undefined });
  for (const minute of [1, 2]) await scan([listing("a", { rate: imported.rate })], minute, wider);
  expect(stored("a")).toMatchObject({ matchedGroupIds: ["g", "easy"], tier: "green", matchedGroupScores: undefined });
});

it("judges a gig that nobody matched as before, also after the rules run gave it a tier", async () => {
  store(listing("a"));
  expect(stored("a")).toMatchObject({ matchedGroupIds: undefined, tier: "yellow", matchScore: undefined });
  await scan([listing("a")], 1);
  expect(stored("a")).toMatchObject({ matchedGroupIds: ["g"], tier: "yellow", assessment: "title-only", matchScore: expect.any(Number) });
});

it("does not ask the AI about a kept group, and keeps its earlier answers", async () => {
  store(listing("a", imported));
  vi.mocked(applyAiVerification).mockImplementation(async (_gig, ids) => ({
    matchedGroupIds: [], aiFlags: Object.fromEntries(ids.map((id) => [id, { confirmed: false, reason: "no" }])), callsMade: ids.length,
  }));
  // Its pay now passes group g as well, but g is already matched.
  await scan([listing("a")], 1, wider);
  expect(vi.mocked(applyAiVerification).mock.calls[0]![1]).toEqual(["easy"]);
  expect(stored("a")).toMatchObject({ matchedGroupIds: ["g"], tier: "green", aiFlags: { easy: { confirmed: false } } });

  vi.mocked(applyAiVerification).mockImplementation(async (_gig, matchedGroupIds) => ({ matchedGroupIds, aiFlags: {}, callsMade: 0 }));
  await scan([listing("a")], 2, wider);
  expect(stored("a")).toMatchObject({ matchedGroupIds: ["g"], aiFlags: { easy: { confirmed: false } } });
});

it("takes the match a scan made from the title when the owner's criteria become stricter", async () => {
  await scan([listing("a")], 1);
  expect(stored("a")).toMatchObject({ matchedGroupIds: ["g"], matchScore: expect.any(Number) });
  await scan([listing("a")], 2, { ...config, groups: [group("g", 500)] } as unknown as Config);
  expect(stored("a")).toMatchObject({ matchedGroupIds: [], matchBand: "out-of-band" });
});

it.each([["a scan", {}], ["an import", imported]])("lets new text decide over the match of %s", async (_name, over) => {
  store(listing("a", { ...over, rate: { unit: "hour", min: 120 }, description: over === imported ? undefined : "Own the platform." }));
  await scan([listing("a", { rate: { unit: "hour", min: 20 }, description: "Answer the phone." })], 1);
  expect(stored("a")).toMatchObject({ description: "Answer the phone.", tier: "yellow", matchedGroupIds: [], assessment: "full", matchScore: expect.any(Number) });
});

it("does not judge or change the match of a listing marked closed", async () => {
  store(listing("a", imported));
  setStatus("src:a", "ignored", { db: t.db() });
  const before = stored("a");
  await scan([listing("a", { closed: true })], 1);
  expect(stored("a")).toEqual({ ...before, unavailableSince: at(1) });
});

it("reads the stored texts of 500 listings with one query", async () => {
  const gigs = Array.from({ length: 500 }, (_, i) => listing(`n${i}`, { description: "Own the platform." }));
  recordScan([{ sourceId: "src", gigs }], { db: t.db(), now: at(0) });
  ensureMatchingRules(config, { db: t.db(), now: at(0) });
  const db = t.db(), prepare = db.prepare.bind(db);
  let reads = 0;
  vi.spyOn(db, "prepare").mockImplementation((sql) => {
    const statement = prepare(sql);
    if (!/^\s*SELECT\b.*(\*|\bdescription\b).*\bFROM gigs\b/s.test(sql)) return statement;
    for (const method of ["all", "get"] as const) {
      const run = statement[method].bind(statement) as (...args: unknown[]) => unknown;
      statement[method] = ((...args: unknown[]) => { reads++; return run(...args); }) as never;
    }
    return statement;
  });
  const { passed } = await scan(gigs.map(card), 1);
  expect(passed.filter((r) => r.tier === "green")).toHaveLength(500);
  expect(reads).toBe(1);
});
