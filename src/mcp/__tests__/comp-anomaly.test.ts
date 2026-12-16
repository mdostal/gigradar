import { beforeEach, expect, it, vi } from "vitest";
import { enqueueGigForApply } from "../../lib/apply/apply-loop.js";
import { runRadar } from "../../lib/apply/runner.js";
import { privatePayPriority, postedAsk } from "../../lib/apply/pay.js";
import { rankDailyPicks } from "../../lib/daily/brief.js";
import { DEFAULT_DAILY_BRIEF_SETTINGS } from "../../lib/daily/settings.js";
import { comparePicksRank } from "../../lib/gigs/display-filter.js";
import { detectCompAnomaly, reconcileCompAnomaly } from "../../lib/matching/comp-anomaly.js";
import { explainGate } from "../../lib/matching/gate.js";
import { registerSource } from "../../lib/sources/source.js";
import { backfillCompAnomalies, getGig, listApplyQueue, recordScan } from "../../lib/store/index.js";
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

it("detects threshold boundaries and mismatches in raw text", () => {
  expect(detectCompAnomaly(gig)).toEqual(["hourly-over-1000", "text-unit-mismatch"]);
  expect(detectCompAnomaly({ ...gig, description: "", rate: { max: 1000, unit: "hour" } })).toEqual(["text-unit-mismatch"]);
  expect(detectCompAnomaly({ ...gig, rate: { min: 19999, unit: "year" } })).toEqual(["annual-under-20000"]);
  for (const max of [499, 50001]) expect(detectCompAnomaly({ ...gig, rate: { max, unit: "month" } })).toContain("monthly-out-of-range");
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
