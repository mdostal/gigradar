// check_submit with missing information (#657): the answer names blocking
// reasons apart from what the gig lacks, takes posting details the agent has
// read, saves them on the gig and judges it again. Unknown pay is its own
// marker, and list_gigs can list those jobs as "find the pay". Invented data.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

import { saveConfig } from "../../lib/config/save.js";
import { getGig, listAutoFireDecisions, recordScan, saveDraft } from "../../lib/store/index.js";
import type { Gig, MissingInfo, SubmitRefusal } from "../../lib/types.js";
import { callTool, makeGig, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const SOURCE = "mcp-missing-info";
const COMPANY = "Example Robotics";
const COVER = "Dear hiring team, I'm excited to apply for this fractional CTO role given my background.";

interface Verdict {
  allowed: boolean;
  refusals: SubmitRefusal[];
  blocking: SubmitRefusal[];
  missingInfo: MissingInfo[];
  reasons: string[];
  payUnknown?: true;
  fractionalPitch?: true;
  postingSaved?: boolean;
  key: string | null;
}

let seeded: Gig[] = [];
beforeEach(() => {
  seeded = [];
});

/** A green gig with no posted pay unless `gig` gives a rate. */
function seed(externalId: string, config: Record<string, unknown>, gig: Partial<Gig> = {}): string {
  saveConfig(validConfigDoc({ sources: [{ id: SOURCE, enabled: true }], applyProfile: { email: "a@example.com" }, ...config }));
  seeded = [...seeded, { ...makeGig({ sourceId: SOURCE, externalId, title: "Fractional CTO", company: COMPANY }), tier: "green", matchBand: "in-band", ...gig }];
  recordScan([{ sourceId: SOURCE, gigs: seeded }]);
  return `${SOURCE}:${externalId}`;
}

const check = async (args: Record<string, unknown>) => parseJsonResult(await callTool("check_submit", args)) as Verdict;
const kinds = (v: Verdict) => v.missingInfo.map((m) => `${m.kind}:${m.setting}`);
const PAY_BLOCKED = { submitPolicy: { default: "auto", missingInfo: { pay: "block" } } };

async function recordSent(key: string): Promise<void> {
  parseJsonResult(await callTool("record_application", { gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null }));
}

describe("missing information alone", () => {
  it("unknown pay is allowed by default: the gig is marked, nothing blocks, and the decision log says so", async () => {
    const key = seed("alone-1", { submitPolicy: { default: "auto" } });
    const verdict = await check({ key });
    expect(verdict).toMatchObject({ allowed: true, blocking: [], payUnknown: true });
    expect(kinds(verdict)).toContain("pay:allow");
    const note = "allowed with missing information: pay unknown, the listing posts no figure (submitPolicy.missingInfo.pay = allow)";
    expect(verdict.reasons).toContain(note);
    expect(listAutoFireDecisions(key)[0]!.reasons).toContain(note);
  });

  it("unknown pay the owner blocks is missing information, not a blocking reason", async () => {
    const key = seed("alone-2", PAY_BLOCKED);
    const verdict = await check({ key });
    expect(verdict.allowed).toBe(false);
    expect(verdict.blocking).toEqual([]);
    expect(verdict.refusals).toEqual([expect.objectContaining({ rule: "missing-info", configKey: "submitPolicy.missingInfo.pay", missing: "pay" })]);
    expect(kinds(verdict)).toContain("pay:block");
  });

  it("no fit score blocked by the owner", async () => {
    const key = seed("alone-3", { submitPolicy: { default: "auto", missingInfo: { fitScore: "block" } } }, { rate: { min: 150, unit: "hour" } });
    const verdict = await check({ key });
    expect(verdict).toMatchObject({ allowed: false, blocking: [] });
    expect(verdict.refusals).toEqual([expect.objectContaining({ missing: "fitScore" })]);
  });

  it("no draft on the draft route: blocked by default, allowed for the agent when the owner says so", async () => {
    const key = seed("alone-4", { submitPolicy: { default: "auto" } }, { rate: { min: 150, unit: "hour" }, matchScore: 80 });
    const blocked = await check({ key, route: "draft" });
    expect(blocked).toMatchObject({ allowed: false, blocking: [] });
    expect(blocked.refusals).toEqual([expect.objectContaining({ rule: "draft", configKey: "submitPolicy.missingInfo.draft", missing: "draft" })]);

    seed("alone-4b", { submitPolicy: { default: "auto", missingInfo: { draft: "allow" } } });
    const allowed = await check({ key, route: "draft" });
    expect(allowed).toMatchObject({ allowed: true, blocking: [] });
    expect(kinds(allowed)).toEqual(["draft:allow"]);
  });
});

describe("missing information together with a blocking reason", () => {
  it("kill switch", async () => {
    const key = seed("with-kill", { ...PAY_BLOCKED, autoFire: { killSwitch: true, rules: [] } });
    const verdict = await check({ key });
    expect(verdict.blocking).toEqual([expect.objectContaining({ rule: "kill-switch" })]);
    expect(kinds(verdict)).toContain("pay:block");
  });

  it("daily cap", async () => {
    const config = { submitPolicy: { default: "auto", dailyCap: 1, missingInfo: { pay: "block" } } };
    const first = seed("with-cap-a", config, { company: "Another Co" });
    const second = seed("with-cap-b", config);
    await recordSent(first);
    const verdict = await check({ key: second });
    expect(verdict.blocking).toEqual([expect.objectContaining({ rule: "daily-cap", configKey: "submitPolicy.dailyCap" })]);
    expect(verdict.refusals).toContainEqual(expect.objectContaining({ missing: "pay" }));
    expect(kinds(verdict)).toContain("pay:block");
  });

  it("employer cap", async () => {
    const config = { ...PAY_BLOCKED, apply: { companyCaps: { [COMPANY]: { maxApplications: 1, windowDays: 30 } } } };
    const first = seed("with-employer-a", config, { title: "Fractional VP Engineering" });
    const second = seed("with-employer-b", config);
    await recordSent(first);
    const verdict = await check({ key: second });
    expect(verdict.blocking).toContainEqual(expect.objectContaining({ rule: "employer-cap", configKey: "apply.companyCaps" }));
    expect(kinds(verdict)).toContain("pay:block");
  });

  it("already applied", async () => {
    const key = seed("with-applied", PAY_BLOCKED);
    await recordSent(key);
    const verdict = await check({ key });
    expect(verdict.allowed).toBe(false);
    expect(verdict.blocking).toContainEqual(expect.objectContaining({ rule: "already-applied" }));
    expect(kinds(verdict)).toContain("pay:block");
  });

  it("rejected draft", async () => {
    const key = seed("with-rejected", PAY_BLOCKED);
    saveDraft(key, { coverText: COVER, answers: {} });
    parseJsonResult(await callTool("set_draft_status", { key, status: "rejected" }));
    const verdict = await check({ key, route: "draft" });
    expect(verdict.blocking).toEqual([expect.objectContaining({ rule: "draft", reason: expect.stringContaining("rejected") })]);
    expect(verdict.refusals).toContainEqual(expect.objectContaining({ missing: "pay" }));
  });

  it("graduated with no tier: no setting can allow it, so it is blocking (#749)", async () => {
    const key = seed("with-graduated", { submitPolicy: { default: "graduated", missingInfo: { tier: "allow" } } }, { tier: undefined, matchScore: 80 });
    const verdict = await check({ key });
    expect(verdict.allowed).toBe(false);
    expect(verdict.blocking).toContainEqual(expect.objectContaining({ rule: "fit-tier", configKey: null, missing: "tier" }));
  });

  it("manual mode blocks, and judges no fit, so nothing is reported missing", async () => {
    const key = seed("with-manual", { submitPolicy: { default: "manual", missingInfo: { pay: "block" } } });
    const verdict = await check({ key });
    expect(verdict.blocking).toEqual([expect.objectContaining({ rule: "mode" })]);
    expect(verdict.missingInfo).toEqual([]);
    expect(verdict.payUnknown).toBe(true);
  });
});

describe("posting details the agent has read", () => {
  it("saves the pay on the stored gig, judges it again, and the unknown-pay marker clears", async () => {
    const key = seed("posting-1", PAY_BLOCKED);
    expect((await check({ key })).payUnknown).toBe(true);
    const verdict = await check({ key, posting: { pay: { min: 180, max: 220, unit: "hour" }, description: "Lead a small platform team two days a week." } });
    expect(verdict.postingSaved).toBe(true);
    expect(verdict.payUnknown).toBeUndefined();
    expect(verdict.refusals).not.toContainEqual(expect.objectContaining({ missing: "pay" }));
    // Judged again on the full posting: the gate's own tier and fit score replace the seeded ones.
    expect(getGig(key)).toMatchObject({
      rate: { min: 180, max: 220, unit: "hour" }, description: "Lead a small platform team two days a week.", assessment: "full",
      tier: "yellow", matchBand: "in-band", matchScore: expect.any(Number),
    });
    // The same details again change nothing.
    expect((await check({ key, posting: { pay: { min: 180, max: 220, unit: "hour" } } })).postingSaved).toBe(false);
  });

  it("never lifts a possible-scam hold: the stored text stays, whatever the agent read", async () => {
    const auto = { submitPolicy: { default: "auto" } };
    const description = "No experience needed. Send your bank details and pay a deposit before you start.";
    const key = seed("posting-held", { ...auto, scamScreen: { sensitive: 5, parkAt: 5 } }, { description });
    const held = { allowed: false, refusals: [expect.objectContaining({ rule: "scam-alert", reason: expect.stringContaining("possible scam") })] };
    expect(await check({ key })).toMatchObject(held);
    const clean = { pay: { min: 180, max: 220, unit: "hour" }, description: "Lead a small platform team two days a week." };
    expect(await check({ key, posting: clean })).toMatchObject({ ...held, postingSaved: false });
    expect(await check({ key })).toMatchObject(held);
    expect(getGig(key)?.description).toBe(description);
  });

  it("holds a gig when the text the agent read looks like a scam, and a later clean text does not lift that", async () => {
    const key = seed("posting-turns", { submitPolicy: { default: "auto" }, scamScreen: { sensitive: 5, parkAt: 5 } });
    const bad = { description: "Send your bank details and pay a deposit before you start." };
    for (const posting of [bad, { description: "Lead a small platform team two days a week." }]) {
      expect((await check({ key, posting })).refusals).toContainEqual(expect.objectContaining({ rule: "scam-alert" }));
    }
  });

  it("a held job still saves engagement type and location, never its text or pay (#749)", async () => {
    const description = "No experience needed. Send your bank details and pay a deposit before you start.";
    const key = seed("posting-held-where", { submitPolicy: { default: "auto" }, scamScreen: { sensitive: 5, parkAt: 5 } }, { description });
    const posting = { pay: { min: 180, max: 220, unit: "hour" }, description: "Lead a small platform team.", engagementType: "contract", location: "Remote, US" };
    expect(await check({ key, posting })).toMatchObject({ allowed: false, postingSaved: true });
    expect(getGig(key)).toMatchObject({ description, employmentType: "contract", location: "Remote, US" });
    expect(getGig(key)?.rate).toBeUndefined();
  });

  it("a job that is not stored, held only for missing details, stays held whatever text and pay the agent gives (#749)", async () => {
    // "Head of" with no pay and no scope (vague executive, 2) and no company presence (1) reach parkAt 3.
    saveConfig(validConfigDoc({ submitPolicy: { default: "auto" }, applyProfile: { email: "a@example.com" }, scamScreen: { parkAt: 3 } }));
    const job = { url: "https://jobs.example.test/southwind/head-of-data", title: "Head of Data", company: "Southwind Labs" };
    const scam = expect.objectContaining({ rule: "scam-alert" });
    expect((await check(job)).refusals).toContainEqual(scam);
    const clean = { pay: { min: 180, max: 220, unit: "hour" }, description: "Lead a team of four; reports to the CEO." };
    expect((await check({ ...job, posting: clean })).refusals).toContainEqual(scam);
  });

  it("pay the agent gives goes through the pay check (#749)", async () => {
    const key = seed("posting-doubtful", { submitPolicy: { default: "auto" } });
    await check({ key, posting: { pay: { min: 5_000, max: 6_000, unit: "hour" } } });
    expect(getGig(key)?.compAnomaly).toMatchObject({ source: expect.not.stringMatching(/^manual$/) });
  });

  it("refuses a minimum above the maximum (#749)", async () => {
    const key = seed("posting-minmax", PAY_BLOCKED);
    expect((await callTool("check_submit", { key, posting: { pay: { min: 220, max: 180, unit: "hour" } } })).isError).toBe(true);
    expect(getGig(key)?.rate).toBeUndefined();
  });

  it("rejects a pay with no figure", async () => {
    const key = seed("posting-2", PAY_BLOCKED);
    const result = await callTool("check_submit", { key, posting: { pay: { unit: "hour" } } });
    expect(result.isError).toBe(true);
  });
});

describe("fractional pitch candidates", () => {
  it("flags a full-time role with unknown pay, and only flags it", async () => {
    const key = seed("pitch-1", { submitPolicy: { default: "auto" } }, { employmentType: "full-time" });
    expect(await check({ key })).toMatchObject({ payUnknown: true, fractionalPitch: true });
    const known = seed("pitch-2", { submitPolicy: { default: "auto" } }, { employmentType: "full-time", rate: { min: 200000, unit: "year" } });
    const verdict = await check({ key: known });
    expect(verdict.payUnknown).toBeUndefined();
    expect(verdict.fractionalPitch).toBeUndefined();
  });
});

describe("list_gigs: find the pay", () => {
  it("lists unknown-pay gigs, and the full-time ones as fractional pitch candidates", async () => {
    seed("find-1", {});
    seed("find-2", {}, { rate: { min: 150, unit: "hour" } });
    seed("find-3", {}, { employmentType: "full-time" });
    const all = parseJsonResult(await callTool("list_gigs", {})) as { gigs: { key: string; payUnknown?: true; fractionalPitch?: true }[] };
    expect(Object.fromEntries(all.gigs.map((g) => [g.key.split(":")[1], [g.payUnknown ?? false, g.fractionalPitch ?? false]]))).toEqual({
      "find-1": [true, false], "find-2": [false, false], "find-3": [true, true],
    });
    const unknown = parseJsonResult(await callTool("list_gigs", { pay: "unknown" })) as { gigs: { key: string }[] };
    expect(unknown.gigs.map((g) => g.key).sort()).toEqual([`${SOURCE}:find-1`, `${SOURCE}:find-3`]);
    const pitch = parseJsonResult(await callTool("list_gigs", { pay: "fractional-pitch" })) as { gigs: { key: string }[] };
    expect(pitch.gigs.map((g) => g.key)).toEqual([`${SOURCE}:find-3`]);
  });
});
