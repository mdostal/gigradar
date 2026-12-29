// Missing information on the submit decision (#657): no tier, no fit score,
// no draft and unknown pay are not blocking reasons of their own. Each has an
// owner setting (submitPolicy.missingInfo), block or allow, and a decision
// allowed with something missing says so in autofire_decisions. Invented
// fixtures on a real temp SQLite db, same setup as submit-policy.test.ts.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

import { closeDb, getDb } from "../../store/db.js";
import { listAutoFireDecisions, saveDraft } from "../../store/drafts.js";
import { getGig, recordScan } from "../../store/gigs.js";
import { registerSubmitAdapter } from "../../submit/adapter.js";
import type { Config, DraftContent, Gig, SubmitPolicyConfig } from "../../types.js";
import { DEFAULT_MISSING_INFO, evaluateAutoFire } from "../autofire.js";

const SOURCE = "missing-info-source";
const submit = vi.fn(async () => ({ ok: true as const, confirmation: "received" }));
registerSubmitAdapter({ id: SOURCE, prepare: async () => ({ readResumeFileName: async () => null, submit }) });

const GOOD: DraftContent = { coverText: "Dear hiring team, I'm excited to apply for this fractional CTO role given my background.", answers: {} };
const NOW = "2026-01-02T00:00:00.000Z";
const RATE = { min: 150, max: 200, unit: "hour" as const };

let tmpDir: string;
let db: DatabaseSync;
let seeded: Gig[];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-missing-info-test-"));
  vi.stubEnv("GIGRADAR_DB_PATH", path.join(tmpDir, "gigs.db"));
  vi.stubEnv("XDG_DATA_HOME", tmpDir);
  db = getDb();
  seeded = [];
});

afterEach(() => {
  vi.unstubAllEnvs();
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** A gig with everything known (green, scored, a posted rate, a draft) unless the test leaves something out. */
function seed(externalId: string, gig: Partial<Gig> = {}, { draft = true } = {}): string {
  const full: Gig = {
    sourceId: SOURCE, externalId, title: `Role ${externalId}`, url: `https://example.test/${externalId}`,
    tier: "green", matchBand: "in-band", matchScore: 80, rate: RATE, ...gig,
  };
  seeded = [...seeded, full];
  recordScan([{ sourceId: SOURCE, gigs: seeded }], { db, now: "2026-01-01T00:00:00.000Z" });
  const key = `${SOURCE}:${externalId}`;
  if (draft) saveDraft(key, GOOD, { db, now: "2026-01-01T00:00:00.000Z" });
  return key;
}

function cfg(submitPolicy: SubmitPolicyConfig): Config {
  return { submitPolicy, researchGate: { applicationsMode: "off" } } as Config;
}

const auto = (missingInfo?: SubmitPolicyConfig["missingInfo"]) => cfg({ default: "auto", ...(missingInfo && { missingInfo }) });

describe("the defaults keep today's behavior", () => {
  it("are tier block, fit score allow, draft block, pay allow", () => {
    expect(DEFAULT_MISSING_INFO).toEqual({ tier: "block", fitScore: "allow", draft: "block", pay: "allow" });
  });

  it("a fully known gig passes with nothing missing and no notes", () => {
    const key = seed("known");
    const d = evaluateAutoFire(key, auto(), { db, now: NOW });
    expect(d.fired).toBe(true);
    expect(d.missingInfo).toEqual([]);
    expect(d.reasons.join(" ")).not.toContain("missing information");
  });
});

describe("unknown pay alone", () => {
  it("is allowed by default, and the decision says so in autofire_decisions", () => {
    const key = seed("pay-1", { rate: undefined });
    const d = evaluateAutoFire(key, auto(), { db, now: NOW });
    expect(d.fired).toBe(true);
    expect(d.missingInfo).toEqual([{ kind: "pay", setting: "allow", configKey: "submitPolicy.missingInfo.pay", reason: expect.stringContaining("pay unknown") }]);
    const note = "allowed with missing information: pay unknown, the listing posts no figure (submitPolicy.missingInfo.pay = allow)";
    expect(d.reasons).toContain(note);
    expect(listAutoFireDecisions(key, { db })[0]!.reasons).toContain(note);
  });

  it("is refused when the owner blocks it, as missing information rather than a fit failure", () => {
    const key = seed("pay-2", { rate: undefined });
    const d = evaluateAutoFire(key, auto({ pay: "block" }), { db, now: NOW });
    expect(d.fired).toBe(false);
    expect(d.refusals).toEqual([{ rule: "missing-info", configKey: "submitPolicy.missingInfo.pay", reason: expect.stringContaining("pay unknown"), missing: "pay" }]);
  });

  it("a rate unit with no figure still counts as unknown pay", () => {
    const key = seed("pay-3", { rate: { unit: "year" } });
    expect(evaluateAutoFire(key, auto({ pay: "block" }), { db, now: NOW }).refusals).toEqual([expect.objectContaining({ missing: "pay" })]);
  });
});

describe("no fit score alone", () => {
  it("is allowed by default with a note", () => {
    const key = seed("score-1", { matchScore: undefined });
    const d = evaluateAutoFire(key, auto(), { db, now: NOW });
    expect(d.fired).toBe(true);
    expect(d.reasons).toContain("allowed with missing information: no fit score (submitPolicy.missingInfo.fitScore = allow)");
  });

  it("is refused when the owner blocks it", () => {
    const key = seed("score-2", { matchScore: undefined });
    expect(evaluateAutoFire(key, auto({ fitScore: "block" }), { db, now: NOW }).refusals)
      .toEqual([{ rule: "missing-info", configKey: "submitPolicy.missingInfo.fitScore", reason: "missing information: no fit score", missing: "fitScore" }]);
  });
});

describe("no tier alone", () => {
  it("auto refuses it by default and names the owner's setting", () => {
    const key = seed("tier-1", { tier: undefined });
    expect(evaluateAutoFire(key, auto(), { db, now: NOW }).refusals)
      .toEqual([{ rule: "fit-tier", configKey: "submitPolicy.missingInfo.tier", reason: "missing information: no tier", missing: "tier" }]);
  });

  it("auto allows it with a note when the owner says so", () => {
    const key = seed("tier-2", { tier: undefined });
    const d = evaluateAutoFire(key, auto({ tier: "allow" }), { db, now: NOW });
    expect(d.fired).toBe(true);
    expect(d.reasons).toContain("allowed with missing information: no tier (submitPolicy.missingInfo.tier = allow)");
  });

  it("an allowed missing tier still honours requireInBand for a known out-of-band rate", () => {
    const key = seed("tier-3", { tier: undefined, matchBand: "out-of-band" });
    expect(evaluateAutoFire(key, cfg({ default: "auto", requireInBand: true, missingInfo: { tier: "allow" } }), { db, now: NOW }).refusals)
      .toEqual([expect.objectContaining({ rule: "fit-band", configKey: "submitPolicy.requireInBand" })]);
  });

  it("graduated always needs a tier: its rule is picked by tier, so no setting changes that", () => {
    const key = seed("tier-4", { tier: undefined });
    const d = evaluateAutoFire(key, cfg({ default: "graduated", missingInfo: { tier: "allow" } }), { db, now: NOW });
    expect(d.refusals).toEqual([expect.objectContaining({ rule: "fit-tier", configKey: null, missing: "tier" })]);
  });
});

describe("no draft alone", () => {
  it("blocks by default and names the owner's setting for an agent", () => {
    const key = seed("draft-1", {}, { draft: false });
    expect(evaluateAutoFire(key, auto(), { db, now: NOW, channel: "agent" }).refusals)
      .toEqual([{ rule: "draft", configKey: "submitPolicy.missingInfo.draft", reason: "no draft exists for this gig", missing: "draft" }]);
  });

  it("can be allowed for channel agent, with a note", () => {
    const key = seed("draft-2", {}, { draft: false });
    const d = evaluateAutoFire(key, auto({ draft: "allow" }), { db, now: NOW, channel: "agent" });
    expect(d.fired).toBe(true);
    expect(d.reasons).toContain("allowed with missing information: no draft exists for this gig (submitPolicy.missingInfo.draft = allow)");
  });

  it("still blocks for the adapter channel whatever the setting: the adapter has nothing to send", () => {
    const key = seed("draft-3", {}, { draft: false });
    const d = evaluateAutoFire(key, auto({ draft: "allow" }), { db, now: NOW, channel: "adapter" });
    expect(d.fired).toBe(false);
    expect(d.refusals).toEqual([{ rule: "draft", configKey: null, reason: "no draft exists for this gig", missing: "draft" }]);
  });

  it("still blocks under on-approval, which needs the owner's approved draft", () => {
    const key = seed("draft-4", {}, { draft: false });
    const d = evaluateAutoFire(key, cfg({ default: "on-approval", missingInfo: { draft: "allow" } }), { db, now: NOW, channel: "agent" });
    expect(d.refusals).toEqual([expect.objectContaining({ rule: "draft", configKey: null })]);
  });
});

describe("several kinds at once", () => {
  it("allowed kinds are all noted; a blocked kind refuses alongside them", () => {
    const key = seed("all-1", { rate: undefined, matchScore: undefined }, { draft: false });
    const d = evaluateAutoFire(key, auto({ draft: "allow", fitScore: "block" }), { db, now: NOW, channel: "agent" });
    expect(d.fired).toBe(false);
    expect(d.missingInfo!.map((m) => [m.kind, m.setting])).toEqual([["fitScore", "block"], ["pay", "allow"], ["draft", "allow"]]);
    expect(d.refusals).toEqual([expect.objectContaining({ rule: "missing-info", missing: "fitScore" })]);
  });

  it("a blocking reason that stops first leaves the missing kinds unjudged", () => {
    const key = seed("all-2", { rate: undefined });
    const d = evaluateAutoFire(key, { ...auto({ pay: "block" }), autoFire: { killSwitch: true, rules: [] } } as Config, { db, now: NOW });
    expect(d.refusals).toEqual([{ rule: "kill-switch", configKey: "autoFire.killSwitch", reason: "kill switch enabled" }]);
  });
});

describe("a job is scored before it is judged (#749)", () => {
  function scored(floor?: number): Config {
    return {
      ...auto({ tier: "allow" }),
      profile: { roles: [], skills: [] },
      sources: [{ id: SOURCE, enabled: true }],
      groups: [{
        id: "main", label: "Main", roleArea: { coreTitles: [], keywords: [], redKeywords: ["Sales"] },
        needs: {
          freshStageOnly: false, remoteOnly: false,
          engagementProfiles: [{
            id: "hourly", label: "Hourly", types: ["contract", "fractional"], rateUnit: "hour",
            minRate: 100, highRate: 250, maxHours: 40, maxHoursAtHighRate: 20, ...(floor !== undefined && { privateFloor: floor }),
          }],
        },
      }],
    } as unknown as Config;
  }

  it("with tier allow, a never-scored job whose title has a red keyword is scored red and refused", () => {
    const key = seed("score-first-red", { title: "Sales Director", tier: undefined, matchScore: undefined, matchBand: undefined });
    const d = evaluateAutoFire(key, scored(), { db, now: NOW });
    expect(d.fired).toBe(false);
    expect(d.refusals).toContainEqual(expect.objectContaining({ rule: "fit-tier" }));
    expect(getGig(key, { db })?.tier).toBe("red");
  });

  it("a posted pay under every private floor is refused, whatever the tier", () => {
    const key = seed("under-floor", { rate: { min: 60, max: 80, unit: "hour" } });
    const d = evaluateAutoFire(key, scored(120), { db, now: NOW });
    expect(d.fired).toBe(false);
    expect(d.refusals).toContainEqual({ rule: "pay-floor", configKey: "groups[].needs.engagementProfiles[].privateFloor", reason: "posted pay is below your configured pay floor" });
  });
});
