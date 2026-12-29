import { beforeEach, describe, expect, it, vi } from "vitest";
import { enqueueGigForApply } from "../../lib/apply/apply-loop.js";
import { runRadar } from "../../lib/apply/runner.js";
import { draftPayTerms, privatePayPriority, postedAsk } from "../../lib/apply/pay.js";
import { rankDailyPicks } from "../../lib/daily/brief.js";
import { DEFAULT_DAILY_BRIEF_SETTINGS } from "../../lib/daily/settings.js";
import { comparePicksRank } from "../../lib/gigs/display-filter.js";
import { detectCompAnomaly, reconcileCompAnomaly } from "../../lib/matching/comp-anomaly.js";
import { explainGate } from "../../lib/matching/gate.js";
import { registerSource } from "../../lib/sources/source.js";
import { listApplyBatch } from "../../lib/apply/queue.js";
import { backfillCompAnomalies, getGig, listApplyQueue, recordScan, setPriorityLevel } from "../../lib/store/index.js";
import { runStaleGigMaintenance } from "../../lib/store/maintenance.js";
import type { Config, Gig } from "../../lib/types.js";
import { callTool, makeGig, parseJsonResult, useIsolatedGigradarHome, validConfigDoc, writeHandEditedConfig } from "./mcp-test-helpers.js";

const judge = vi.hoisted(() => vi.fn());
vi.mock("../../lib/config/llm-client.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../lib/config/llm-client.js")>(), generateHarnessObject: judge,
}));
useIsolatedGigradarHome();
const original = { min: 97000, max: 115000, unit: "hour" as const };
const corrected = { ...original, unit: "year" as const };
const quote = "Annual salary $97,000–$115,000";
const gig = makeGig({ sourceId: "comp-fixture", externalId: "1", title: "Fractional CTO", description: quote, rate: original, raw: { salary: quote } });
const key = "comp-fixture:1";
const credential = { kind: "claude-code-harness" as const };
const verdict = { status: "unit-corrected", confidence: "medium", evidenceQuote: quote, reason: "Annual salary", correctedRate: corrected };
const config = validConfigDoc({ sources: [{ id: gig.sourceId, enabled: true }] }) as unknown as Config;
const needs = config.groups[0]!.needs;
needs.engagementProfiles[0]!.privateFloor = 100;
needs.engagementProfiles.push({ id: "salary", label: "Salary", types: ["full-time"], rateUnit: "year", minRate: 90000, highRate: 200000 });
let listings: Gig[];
registerSource({ id: gig.sourceId, label: "Fixture", auth: "none", async fetch() { return listings; } });
beforeEach(() => {
  listings = [gig];
  judge.mockReset();
  writeHandEditedConfig({ ...config });
});


it("aligns before matching, persists the audit and exposes it on both MCP reads", async () => {
  judge.mockResolvedValue(verdict);
  const scan = await runRadar(config, {}, { credential });
  expect(scan.passed).toHaveLength(1);
  expect(judge.mock.calls[0]?.[1]).toContain(JSON.stringify(gig.raw));
  const stored = getGig(key)!;
  expect(stored).toMatchObject({ rate: corrected, matchedProfileIds: ["salary"], compAnomaly: { ...verdict, originalRate: original } });
  expect(explainGate(stored, needs, config.profile).rules).toContainEqual(expect.objectContaining({
    id: "comp-anomaly", blocking: false, outcome: "info", reason: expect.stringContaining(quote),
  }));
  expect(parseJsonResult(await callTool("get_gig", { key }))).toMatchObject({ compAnomaly: verdict });
  expect(parseJsonResult(await callTool("list_gigs", { flaggedCompOnly: true }))).toMatchObject({ gigs: [{ compAnomaly: verdict }] });
});

it("keeps unverified pay visible without distorting the daily denominator, picks or queue", async () => {
  listings[0] = { ...gig, compAnomaly: {
    status: "owner-confirmed", source: "manual", originalRate: original,
    triggers: [], reason: "Untrusted source claim", checkedAt: new Date().toISOString(),
  } };
  listings.push(makeGig({ sourceId: gig.sourceId, externalId: "2", title: "Fractional CTO", rate: { max: 150, unit: "hour" } }));
  await runRadar(config);
  const unverified = getGig(key)!;
  const normal = getGig("comp-fixture:2")!;
  expect(unverified.compAnomaly?.status).toBe("flagged-unverified");
  expect(comparePicksRank(normal, unverified)).toBeLessThan(0);
  expect(privatePayPriority(unverified, config)).toBe(0);
  expect(privatePayPriority(normal, config)).toBe(1);
  expect(enqueueGigForApply(key).item.payTop).toBeNull();
  expect(enqueueGigForApply(normal.key).item.payTop).toBe(312000);
  expect(postedAsk(unverified, "hour")).toBeUndefined();
  const picks = rankDailyPicks({ gigs: [normal, unverified], groupId: "g1", settings: DEFAULT_DAILY_BRIEF_SETTINGS,
    nowMs: Date.now(), newSinceMs: Date.now() - 60000 });
  expect(picks.map(p => p.parts.pay)).toEqual([1, 0]);
});

it("confirms explicit extremes and declines unsupported corrections", async () => {
  const input = { ...gig, description: "$115000 per hour", raw: undefined };
  judge.mockResolvedValueOnce({ ...verdict, status: "confirmed-extreme", evidenceQuote: input.description, correctedRate: null });
  await reconcileCompAnomaly(input, detectCompAnomaly(input), credential);
  expect(input).toMatchObject({ rate: original, compAnomaly: { status: "confirmed-extreme" } });
  judge.mockResolvedValueOnce(verdict);
  await reconcileCompAnomaly(input, detectCompAnomaly(input), credential);
  expect(input).toMatchObject({ rate: original, compAnomaly: { status: "flagged-unverified" } });
});

it("falls back on timeout", async () => {
  vi.useFakeTimers();
  try {
    judge.mockReturnValue(new Promise(() => {}));
    const input = { ...gig };
    const work = reconcileCompAnomaly(input, detectCompAnomaly(input), credential);
    await vi.advanceTimersByTimeAsync(15001);
    await work;
    expect(input).toMatchObject({ rate: original, compAnomaly: { status: "flagged-unverified" } });
  } finally { vi.useRealTimers(); }
});

it("backfills once, accepts manual corrections across scans and restores original pay on confirmation", async () => {
  recordScan([{ sourceId: gig.sourceId, gigs: [gig], isFullScan: false }]);
  enqueueGigForApply(key);
  expect(backfillCompAnomalies(config)).toBe(1);
  expect(listApplyQueue()[0]?.payTop).toBeNull();
  expect(backfillCompAnomalies(config)).toBe(0);
  const resolve = async (override: typeof corrected | null) => parseJsonResult(await callTool("resolve_comp_anomaly", { key, override }));
  const manual = await resolve(corrected);
  expect(await resolve(corrected)).toEqual(manual);
  expect(listApplyQueue()[0]?.payTop).toBe(115000);
  expect(getGig(key)?.matchedProfileIds).toEqual(["salary"]);
  await runRadar(config, {}, { credential });
  expect(judge).not.toHaveBeenCalled();
  expect(getGig(key)).toMatchObject({ rate: corrected, compAnomaly: { source: "manual" } });
  expect(await resolve(null)).toMatchObject({ status: "owner-confirmed" });
  expect(getGig(key)?.rate).toEqual(original);
});

it("bounds verification across a cycle and still stores every listing", async () => {
  listings = Array.from({ length: 21 }, (_, i) => ({
    ...gig, externalId: String(i), url: "https://example.test/" + i,
  }));
  judge.mockResolvedValue(verdict);
  await runRadar(config, {}, { credential });
  expect(judge).toHaveBeenCalledTimes(20);
  expect(getGig("comp-fixture:20")?.compAnomaly?.status).toBe("flagged-unverified");
});

describe("levels and doubtful pay", () => {
  const leveled = { ...config, applicationTerms: { hourlyAsk: 145, hourlyFloor: 90, annualFloor: 150000, annualAsk: 210000, availableWeeklyHours: 20 }, apply: { priorityLevels: [
    { id: "top", label: "Top", rate: { atLeast: 200, unit: "hour" as const } }, { id: "base", label: "Base", rate: { atLeast: 100, unit: "hour" as const } },
  ] } } as Config;
  const hourly = (externalId: string, max: number, title = "Fractional CTO " + externalId) => makeGig({
    sourceId: gig.sourceId, externalId, title, company: "Example " + externalId, description: "Lead a team.", rate: { min: max - 20, max, unit: "hour" },
  });
  const call = async (args: Record<string, unknown>) => parseJsonResult(await callTool("resolve_comp_anomaly", { key, ...args }));
  const batch = () => listApplyBatch(leveled).items.map(i => i.gigKey);
  beforeEach(() => writeHandEditedConfig({ ...leveled }));

  it("places a flagged gig on its posted figure and takes no ask from it", async () => {
    listings = [hourly("1", 9000), hourly("2", 300)];
    await runRadar(leveled);
    const odd = getGig(key)!;
    expect(odd).toMatchObject({ compAnomaly: { status: "flagged-unverified", triggers: ["hourly-over-limit"] }, priorityLevel: "top" });
    expect(odd.priorityReasons).toContain("check pay: placed on the posted figure");
    expect([postedAsk(odd, "hour"), postedAsk(odd, "year")]).toEqual([undefined, undefined]);
    expect(draftPayTerms(odd, leveled)).toMatchObject({ hourlyAsk: 145, annualAsk: 210000 });
    expect(postedAsk(getGig("comp-fixture:2")!, "hour")).toBe(300);
  });

  it.each(["$1,200/day", "$800 - $1,200 per week", "Monthly retainer: $800 - $1,200", "$1,200 | per day", "€1.200 per day", "$1,200 for one day"])("takes no ask from an hourly figure that the text gives as %s", async (description) => {
    listings = [{ ...hourly("1", 1200), description, raw: { cardRate: { min: 1180, max: 1200, unit: "hour" } } }, { ...hourly("2", 1200), description: description + ". Or $1,200 per hour." }];
    await runRadar(leveled);
    const [odd, right] = [getGig(key)!, getGig("comp-fixture:2")!];
    expect(odd).toMatchObject({ compAnomaly: { triggers: ["text-unit-mismatch"] }, priorityLevel: "top" });
    expect(postedAsk(odd, "hour")).toBeUndefined();
    expect(draftPayTerms(odd, leveled)).toMatchObject({ hourlyAsk: 145 });
    expect(right.compAnomaly).toBeUndefined();
    expect(postedAsk(right, "hour")).toBe(1200);
  });

  it("uses the owner's limits in a scan and in the maintenance sweep", async () => {
    const strict = { ...leveled, apply: { ...leveled.apply, payCheck: { hourlyAbove: 250 } } } as Config;
    listings = [hourly("1", 300), hourly("2", 250)];
    await runRadar(strict);
    expect(getGig(key)?.compAnomaly?.triggers).toEqual(["hourly-over-limit"]);
    expect(getGig("comp-fixture:2")?.compAnomaly).toBeUndefined();

    recordScan([{ sourceId: gig.sourceId, gigs: [hourly("3", 300)], isFullScan: false }]);
    expect(backfillCompAnomalies(leveled)).toBe(0);
    runStaleGigMaintenance(strict);
    expect(getGig("comp-fixture:3")?.compAnomaly?.triggers).toEqual(["hourly-over-limit"]);
  });

  it("sets the level again when the pay is corrected or confirmed; a manual level stays", async () => {
    listings = [hourly("1", 9000)];
    await runRadar(leveled);
    await call({ override: { max: 120, unit: "hour" } });
    expect(getGig(key)).toMatchObject({ priorityLevel: "base", priorityLevelSource: "rule" });
    expect(getGig(key)!.priorityReasons).not.toContainEqual(expect.stringContaining("check pay"));
    await call({ override: { max: 50, unit: "hour" } });
    expect(getGig(key)).toMatchObject({ priorityLevel: null, unleveledCause: "below-floors" });
    await call({ override: null });
    expect(getGig(key)?.priorityLevel).toBe("top");
    setPriorityLevel(key, { levelId: "base", reasons: ["mine"], source: "manual" });
    await call({ override: { max: 50, unit: "hour" } });
    expect(getGig(key)).toMatchObject({ priorityLevel: "base", priorityLevelSource: "manual", priorityReasons: ["mine"] });
  });

  it("uses the range read on the employer's page for level, order and ask, and a later board scan keeps it", async () => {
    listings = [hourly("1", 300), hourly("2", 250)];
    await runRadar(leveled);
    for (const id of ["1", "2"]) enqueueGigForApply("comp-fixture:" + id);
    expect(batch()).toEqual([key, "comp-fixture:2"]);

    const read = { min: 130, max: 160, unit: "hour" as const };
    const stored = await call({ override: read, readFrom: "employer" });
    expect(stored).toMatchObject({ status: "unit-corrected", source: "manual", readFrom: "employer", originalRate: { min: 280, max: 300, unit: "hour" }, correctedRate: read });
    const check = () => {
      const now = getGig(key)!;
      expect(now).toMatchObject({ rate: read, priorityLevel: "base", compAnomaly: { originalRate: { max: 300 } } });
      expect(postedAsk(now, "hour")).toBe(160);
      expect(batch()).toEqual(["comp-fixture:2", key]);
    };
    check();
    expect(await call({ override: read, readFrom: "employer" })).toEqual(stored);
    listings = [hourly("1", 320), hourly("2", 250)];
    await runRadar(leveled);
    check();
  });

  it("records the employer's range for a gig whose board copy has no pay, and settles a flag that the page confirms", async () => {
    listings = [{ ...hourly("1", 300), rate: undefined }];
    await runRadar(leveled);
    await call({ override: { max: 240, unit: "hour" }, readFrom: "employer" });
    expect(getGig(key)).toMatchObject({ rate: { max: 240, unit: "hour" }, priorityLevel: "top" });

    listings = [hourly("3", 9000)];
    await runRadar(leveled);
    const confirmed = parseJsonResult(await callTool("resolve_comp_anomaly", { key: "comp-fixture:3", override: null, readFrom: "employer" }));
    expect(confirmed).toMatchObject({ status: "owner-confirmed", readFrom: "employer" });
    expect(postedAsk(getGig("comp-fixture:3")!, "hour")).toBe(9000);
  });

  it("still needs a warning to resolve when no employer page was read", async () => {
    listings = [hourly("1", 300)];
    await runRadar(leveled);
    expect((await callTool("resolve_comp_anomaly", { key, override: { max: 240, unit: "hour" } })).isError).toBe(true);
    expect((await callTool("resolve_comp_anomaly", { key, override: null, readFrom: "employer" })).isError).toBe(true);
    expect(getGig(key)?.compAnomaly).toBeUndefined();
  });
});
