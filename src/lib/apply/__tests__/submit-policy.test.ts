// The owner's submit policy (Config.submitPolicy): every mode from "manual"
// to "auto" is a setting, resolved per gig, and evaluateAutoFire() is the
// one place that decides. Real temp SQLite db, same setup as autofire.test.ts.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

import { closeDb, getDb } from "../../store/db.js";
import { getDraft, listAutoFireDecisions, saveDraft, setDraftStatus } from "../../store/drafts.js";
import { getGig, recordScan } from "../../store/gigs.js";
import { recordApplication } from "../../store/applications.js";
import { getApplicationSnapshot } from "../../store/application-snapshot.js";
import { saveResume } from "../../documents/resume-store.js";
import { registerSubmitAdapter } from "../../submit/adapter.js";
import type { Config, DraftContent, Gig, SubmitPolicyConfig } from "../../types.js";
import { evaluateAutoFire } from "../autofire.js";
import { DEFAULT_SUBMIT_DAILY_CAP, passesAutoFit, rawDefaultSubmitMode, resolveSubmitDailyCap, resolveSubmitMode, submitPolicySummary } from "../submit-policy.js";
import { attemptSubmit } from "../submit-runner.js";

const SOURCE = "policy-test-source";
const NO_ADAPTER_SOURCE = "policy-test-no-adapter";
const submit = vi.fn(async () => ({ ok: true as const, confirmation: "application #42 received" }));
// No resume is stored in these tests, so the review screen shows none.
registerSubmitAdapter({ id: SOURCE, prepare: async () => ({ readResumeFileName: async () => null, submit }) });

const GOOD: DraftContent = { coverText: "Dear hiring team, I'm excited to apply for this fractional CTO role given my background.", answers: {} };
const NOW = "2026-01-02T00:00:00.000Z";

let tmpDir: string;
let db: DatabaseSync;
// Every gig a test has seeded, per source. Each seed re-records the whole
// list: a scan that returns a source's results without an earlier gig would
// flag that gig as delisted (recordScan()'s unavailableSince), which is not
// what these tests are about.
let seeded: Record<string, Gig[]>;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-submit-policy-test-"));
  vi.stubEnv("GIGRADAR_DB_PATH", path.join(tmpDir, "gigs.db"));
  vi.stubEnv("XDG_DATA_HOME", tmpDir);
  db = getDb();
  seeded = {};
  submit.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function seed(externalId: string, gig: Partial<Gig> = {}, sourceId = SOURCE): string {
  const full: Gig = { sourceId, externalId, title: `Gig ${externalId}`, url: `https://example.test/${externalId}`, tier: "green", matchBand: "in-band", ...gig };
  seeded[sourceId] = [...(seeded[sourceId] ?? []), full];
  recordScan([{ sourceId, gigs: seeded[sourceId] }], { db, now: "2026-01-01T00:00:00.000Z" });
  const key = `${sourceId}:${externalId}`;
  saveDraft(key, GOOD, { db, now: "2026-01-01T00:00:00.000Z" });
  return key;
}

function cfg(submitPolicy?: SubmitPolicyConfig, extra: Partial<Config> = {}): Config {
  // The research gate (PANT-2754) has its own tests: off here.
  return { submitPolicy, researchGate: { applicationsMode: "off" }, ...extra } as Config;
}

describe("rawDefaultSubmitMode / submitPolicySummary (PANT-5048)", () => {
  it("a new install with no config yet shows manual", () => {
    expect(rawDefaultSubmitMode({})).toBe("manual");
    expect(submitPolicySummary({})).toEqual({ mode: "manual", dailyCap: DEFAULT_SUBMIT_DAILY_CAP });
  });

  it("an existing config without submitPolicy shows graduated, the mode the engine uses for it", () => {
    const raw = { profile: { name: "Ada" }, sources: [] };
    expect(rawDefaultSubmitMode(raw)).toBe("graduated");
    expect(submitPolicySummary(raw).mode).toBe(resolveSubmitMode({ sourceId: "a" } as Gig, {}).mode);
  });

  it("a configured default wins either way", () => {
    expect(rawDefaultSubmitMode({ submitPolicy: { default: "auto" } })).toBe("auto");
    expect(rawDefaultSubmitMode({ profile: {}, submitPolicy: { default: "on-approval" } })).toBe("on-approval");
  });
});

describe("resolveSubmitMode", () => {
  const gig = { sourceId: "a", externalId: "1", title: "t", url: "u", tier: "yellow", matchedGroupTiers: { g1: "green", g2: "yellow" } } as Gig;

  it("no policy means graduated (the autoFire rules decide, as before)", () => {
    expect(resolveSubmitMode(gig, {})).toEqual({ mode: "graduated", from: "unset" });
  });

  it("uses the policy default when no override matches", () => {
    expect(resolveSubmitMode(gig, { submitPolicy: { default: "auto", overrides: [{ sourceId: "b", mode: "manual" }] } }).mode).toBe("auto");
  });

  it("the first matching override wins; sourceId, tier and groupId must all match", () => {
    const policy: SubmitPolicyConfig = {
      default: "manual",
      overrides: [
        { sourceId: "a", groupId: "g2", tier: "green", mode: "graduated" },
        { sourceId: "a", groupId: "g1", tier: "green", mode: "auto" },
        { sourceId: "a", mode: "on-approval" },
      ],
    };
    expect(resolveSubmitMode(gig, { submitPolicy: policy }).mode).toBe("auto");
    expect(resolveSubmitMode({ ...gig, matchedGroupTiers: { g2: "yellow" } }, { submitPolicy: policy }).mode).toBe("on-approval");
    expect(resolveSubmitMode({ ...gig, sourceId: "c" }, { submitPolicy: policy }).mode).toBe("manual");
  });
});

describe("passesAutoFit", () => {
  // Yellow and out of band for group A, green and in band for group B.
  const gig = {
    sourceId: "a", externalId: "1", title: "t", url: "u", tier: "green",
    matchedGroupTiers: { A: "yellow", B: "green" },
    matchedGroupBands: { A: "below-band", B: "in-band" },
  } as unknown as Gig;

  it("an auto override scoped to one group does not fire on the gig's fit in another group", () => {
    const policy: SubmitPolicyConfig = { default: "manual", overrides: [{ groupId: "A", mode: "auto" }] };
    const resolved = resolveSubmitMode(gig, { submitPolicy: policy });
    expect(resolved.mode).toBe("auto");
    expect(passesAutoFit(gig, policy, resolved.override)).toBe(false);
    const forB: SubmitPolicyConfig = { default: "manual", overrides: [{ groupId: "B", mode: "auto" }] };
    expect(passesAutoFit(gig, forB, resolveSubmitMode(gig, { submitPolicy: forB }).override)).toBe(true);
  });

  it("with no override scope (default auto), any one group's fit counts", () => {
    expect(passesAutoFit(gig, { default: "auto" })).toBe(true);
  });
});

describe("evaluateAutoFire under each submit mode", () => {
  it("manual: never fires, and says why", () => {
    const key = seed("m1");
    setDraftStatus(key, "approved", { db });
    const d = evaluateAutoFire(key, cfg({ default: "manual" }), { db, now: NOW });
    expect(d.fired).toBe(false);
    expect(d.mode).toBe("manual");
    expect(d.reasons[0]).toContain('"manual"');
  });

  it("auto: fires a never-approved draft with no rule and no approval history", () => {
    const key = seed("a1");
    const d = evaluateAutoFire(key, cfg({ default: "auto" }), { db, now: NOW });
    expect(d).toMatchObject({ fired: true, mode: "auto" });
    expect(d.reasons[0]).toBe("all checks passed (submit policy: auto)");
    expect(listAutoFireDecisions(key, { db })).toHaveLength(1);
  });

  describe("check pay", () => {
    const NOTE = "pay unknown: the posted figure needs a check";
    const levels = { apply: { priorityLevels: [{ id: "top", label: "Top", rate: { atLeast: 200, unit: "hour" as const } }] }, sources: [], groups: [] };
    const eligibleLevels = { auto: ["top"], graduated: ["top"] };
    const odd: Partial<Gig> = {
      tier: "yellow", matchBand: "out-of-band", rate: { unit: "hour", max: 9_000 },
      compAnomaly: { status: "flagged-unverified", originalRate: { unit: "hour", max: 9_000 }, triggers: ["hourly-over-limit"], source: "heuristic", reason: "test", checkedAt: NOW },
    };

    it("auto: sends a gig of an eligible level, refuses nothing for its pay, and says the pay is unknown", () => {
      const key = seed("odd", odd);
      const d = evaluateAutoFire(key, cfg({ default: "auto", eligibleLevels }, levels), { db, now: NOW });
      expect(d).toMatchObject({ fired: true, refusals: [] });
      expect(d.reasons).toContain(NOTE);
      expect(listAutoFireDecisions(key, { db })[0]?.reasons).toContain(NOTE);
      const known = seed("known", { ...odd, compAnomaly: undefined });
      expect(evaluateAutoFire(known, cfg({ default: "auto", eligibleLevels }, levels), { db, now: NOW }).reasons).not.toContain(NOTE);
    });

    it("passes in graduated and on-approval too, and says so in a dry run", () => {
      const key = seed("odd", odd);
      setDraftStatus(key, "approved", { db, now: NOW });
      const rules = [{ sourceId: SOURCE, tier: "yellow" as const, enabled: true, minApprovals: 1, dailyCap: 5 }];
      for (const [policy, extra] of [[{ default: "graduated", eligibleLevels }, { autoFire: { rules } }], [{ default: "on-approval" }, {}]] as [SubmitPolicyConfig, Partial<Config>][]) {
        const d = evaluateAutoFire(key, cfg(policy, { ...levels, ...extra }), { db, now: NOW });
        expect(d, policy.default).toMatchObject({ fired: true, refusals: [] });
        expect(d.reasons).toContain(NOTE);
      }
      const dry = evaluateAutoFire(key, cfg({ default: "auto", eligibleLevels, dryRun: true }, levels), { db, now: NOW });
      expect(dry.refusals?.map((r) => r.rule)).toEqual(["dry-run"]);
      expect(dry.reasons.slice(1)).toContain(NOTE);
      expect(listAutoFireDecisions(key, { db }).some((d) => !d.fired && d.reasons.includes(NOTE))).toBe(true);
    });

    it("does not list the pay among the reasons of a refusal", () => {
      const key = seed("odd", odd);
      const d = evaluateAutoFire(key, cfg({ default: "auto", eligibleLevels }, { ...levels, autoFire: { killSwitch: true, rules: [] } }), { db, now: NOW });
      expect(d.reasons).toEqual(["kill switch enabled"]);
    });
  });

  it("auto: green + in-band by default; autoTiers and requireInBand widen it", () => {
    const yellow = seed("a2", { tier: "yellow" });
    const outOfBand = seed("a3", { matchBand: "out-of-band" });
    expect(evaluateAutoFire(yellow, cfg({ default: "auto" }), { db, now: NOW }).fired).toBe(false);
    expect(evaluateAutoFire(outOfBand, cfg({ default: "auto" }), { db, now: NOW }).fired).toBe(false);
    expect(evaluateAutoFire(yellow, cfg({ default: "auto", autoTiers: ["green", "yellow"] }), { db, now: NOW }).fired).toBe(true);
    expect(evaluateAutoFire(outOfBand, cfg({ default: "auto", requireInBand: false }), { db, now: NOW }).fired).toBe(true);
  });

  it("on-approval: waits for the approval, then fires whatever the tier", () => {
    const key = seed("o1", { tier: "yellow", matchBand: "out-of-band" });
    const before = evaluateAutoFire(key, cfg({ default: "on-approval" }), { db, now: NOW });
    expect(before.fired).toBe(false);
    expect(before.reasons[0]).toContain("not yet approved");
    setDraftStatus(key, "approved", { db });
    expect(evaluateAutoFire(key, cfg({ default: "on-approval" }), { db, now: NOW }).fired).toBe(true);
  });

  it("an override puts one source on auto while the default stays manual", () => {
    const key = seed("v1");
    const policy: SubmitPolicyConfig = { default: "manual", overrides: [{ sourceId: SOURCE, mode: "auto" }] };
    expect(evaluateAutoFire(key, cfg(policy), { db, now: NOW }).fired).toBe(true);
  });

  it("the kill switch stops every mode", () => {
    const key = seed("k1");
    const d = evaluateAutoFire(key, cfg({ default: "auto" }, { autoFire: { killSwitch: true, rules: [] } }), { db, now: NOW });
    expect(d).toMatchObject({ fired: false, reasons: ["kill switch enabled"] });
  });

  it("dryRun: passes every check, records it, fires nothing and doesn't use up the cap", () => {
    const key = seed("d1");
    const policy: SubmitPolicyConfig = { default: "auto", dryRun: true, dailyCap: 1 };
    const d = evaluateAutoFire(key, cfg(policy), { db, now: NOW });
    expect(d).toMatchObject({ fired: false, dryRun: true });
    expect(d.refusals).toEqual([{ rule: "dry-run", configKey: "submitPolicy.dryRun",
      reason: "dry run: this would have been sent under auto. Nothing was sent. Turn off submitPolicy.dryRun to send." }]);
    expect(d.reasons[0]).toContain("dry run");
    expect(evaluateAutoFire(key, cfg({ default: "auto", dailyCap: 1 }), { db, now: NOW }).fired).toBe(true);
  });

  it("dailyCap limits auto and on-approval by the applications recorded in the last 24h", () => {
    const first = seed("c1");
    const second = seed("c2");
    const policy: SubmitPolicyConfig = { default: "auto", dailyCap: 1 };
    expect(evaluateAutoFire(first, cfg(policy), { db, now: NOW }).fired).toBe(true);
    recordApplication({ gigKey: first, channel: "adapter:test", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: NOW }, { db });
    const capped = evaluateAutoFire(second, cfg(policy), { db, now: NOW });
    expect(capped.fired).toBe(false);
    expect(capped.reasons.join(" ")).toContain("daily cap reached (1 applications");
  });

  it("with no dailyCap set, auto and on-approval default to 3 a day (owner decision, PANT-1879)", () => {
    expect(DEFAULT_SUBMIT_DAILY_CAP).toBe(3);
    const keys = ["dc1", "dc2", "dc3"].map((id) => seed(id));
    for (const key of keys) {
      recordApplication({ gigKey: key, channel: "adapter:test", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: NOW }, { db });
    }
    const fourth = seed("dc4");
    const capped = evaluateAutoFire(fourth, cfg({ default: "auto" }), { db, now: NOW });
    expect(capped.fired).toBe(false);
    expect(capped.reasons.join(" ")).toContain("daily cap reached (3 applications");
    setDraftStatus(fourth, "approved", { db });
    expect(evaluateAutoFire(fourth, cfg({ default: "on-approval" }), { db, now: NOW }).reasons.join(" ")).toContain("daily cap reached (3 applications");
    expect(evaluateAutoFire(fourth, cfg({ default: "auto", dailyCap: 4 }), { db, now: NOW }).fired).toBe(true);
  });

  it("an override's own dailyCap wins over the policy's for the gigs it matches", () => {
    const first = seed("oc1");
    recordApplication({ gigKey: first, channel: "adapter:test", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: NOW }, { db });
    const second = seed("oc2");
    const policy: SubmitPolicyConfig = { default: "auto", dailyCap: 5, overrides: [{ sourceId: SOURCE, mode: "auto", dailyCap: 1 }] };
    const capped = evaluateAutoFire(second, cfg(policy), { db, now: NOW });
    expect(capped.reasons.join(" ")).toContain("daily cap reached (1 applications");
    expect(resolveSubmitDailyCap(policy, undefined)).toBe(5);
    expect(resolveSubmitDailyCap(policy, policy.overrides?.[0])).toBe(1);
    expect(resolveSubmitDailyCap(undefined)).toBe(3);
  });

  it("a tier-scoped auto override does not authorize its tier unless autoTiers has it too (owner decision, PANT-1879)", () => {
    const key = seed("ts1", { tier: "yellow", matchBand: "in-band" });
    const override = { tier: "yellow" as const, mode: "auto" as const };
    const notAllowed = evaluateAutoFire(key, cfg({ default: "manual", overrides: [override] }), { db, now: NOW });
    expect(notAllowed.fired).toBe(false);
    expect(notAllowed.reasons.join(" ")).toContain("auto fit check failed");
    expect(evaluateAutoFire(key, cfg({ default: "manual", autoTiers: ["green", "yellow"], overrides: [override] }), { db, now: NOW }).fired).toBe(true);
  });

  it("a rejected or already-submitted draft never fires", () => {
    const key = seed("r1");
    setDraftStatus(key, "rejected", { db });
    const d = evaluateAutoFire(key, cfg({ default: "auto" }), { db, now: NOW });
    expect(d.fired).toBe(false);
    expect(d.reasons).toContain('draft is "rejected"');

    const sent = seed("r2");
    setDraftStatus(sent, "submitted", { db });
    const again = evaluateAutoFire(sent, cfg({ default: "auto" }), { db, now: NOW });
    expect(again.fired).toBe(false);
    expect(again.reasons).toContain('draft is "submitted"');
  });

  it("needs a SubmitAdapter on the adapter channel; the agent channel only needs the policy's verdict", () => {
    const key = seed("n1", {}, NO_ADAPTER_SOURCE);
    const viaAdapter = evaluateAutoFire(key, cfg({ default: "auto" }), { db, now: NOW });
    expect(viaAdapter.reasons).toEqual([`no SubmitAdapter registered for source "${NO_ADAPTER_SOURCE}"`]);
    expect(evaluateAutoFire(key, cfg({ default: "auto" }), { db, now: NOW, channel: "agent" }).fired).toBe(true);
    expect(evaluateAutoFire(key, cfg({ default: "manual" }), { db, now: NOW, channel: "agent" }).fired).toBe(false);
  });
});

describe("attemptSubmit", () => {
  const APPLY_PROFILE = { email: "me@example.test" };

  it("auto: submits through the adapter and marks the draft submitted and the gig applied", async () => {
    const key = seed("s1");
    const outcome = await attemptSubmit(key, cfg({ default: "auto" }), APPLY_PROFILE);
    expect(outcome).toEqual({ status: "submitted", mode: "auto", confirmation: "application #42 received" });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(getDraft(key)?.status).toBe("submitted");
    expect(getGig(key)?.status).toBe("applied");
  });

  it("keeps a snapshot of the posting and the exact resume it sent (#689)", async () => {
    const file = saveResume(Buffer.from("%PDF invented"), "application/pdf", "resume-a");
    const resumes = [{ id: "resume-a", label: "A", path: file.path, uploadedAt: NOW }];
    let shown: string | null = null;
    registerSubmitAdapter({ id: "policy-test-snapshot", prepare: async (_gig, _draft, _profile, attachment) => {
      shown = attachment?.fileName ?? null;
      return { readResumeFileName: async () => shown, submit };
    } });
    const own = seed("snap", { description: "Invented posting.", rate: { max: 5, unit: "hour" } }, "policy-test-snapshot");
    saveDraft(own, { ...GOOD, resumeId: "resume-a" }, { db, now: NOW });

    expect((await attemptSubmit(own, cfg({ default: "auto" }), { ...APPLY_PROFILE, resumes })).status).toBe("submitted");
    expect(getApplicationSnapshot(own, { db })).toMatchObject({
      resume: { id: "resume-a", sha256: createHash("sha256").update("%PDF invented").digest("hex") },
      posting: { text: "Invented posting." }, postedRange: { max: 5, unit: "hour", state: "posted" }, ask: { state: "unknown" },
    });
  });

  it("takes the resume hash from the bytes it hands to the adapter, not from a second read (#689)", async () => {
    const file = saveResume(Buffer.from("%PDF invented, sent"), "application/pdf", "resume-a");
    const resumes = [{ id: "resume-a", label: "A", path: file.path, uploadedAt: NOW }];
    let uploaded: Buffer | undefined;
    registerSubmitAdapter({ id: "policy-test-one-read", prepare: async (_gig, _draft, _profile, attachment) => {
      uploaded = attachment?.data;
      return { readResumeFileName: async () => attachment?.fileName ?? null, submit };
    } });
    const own = seed("one-read", {}, "policy-test-one-read");
    saveDraft(own, { ...GOOD, resumeId: "resume-a" }, { db, now: NOW });
    // The stored file is replaced right after its first read.
    const read = fs.readFileSync;
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation(((target: fs.PathOrFileDescriptor, options?: never) => {
      const content = read(target, options);
      if (target === file.path) {
        spy.mockRestore();
        saveResume(Buffer.from("%PDF invented, newer"), "application/pdf", "resume-a");
      }
      return content;
    }) as typeof fs.readFileSync);

    expect((await attemptSubmit(own, cfg({ default: "auto" }), { ...APPLY_PROFILE, resumes })).status).toBe("submitted");
    expect(getApplicationSnapshot(own, { db })?.resume).toEqual({ id: "resume-a", sha256: createHash("sha256").update(uploaded!).digest("hex") });
  });

  it("manual: sends nothing and reports the reasons", async () => {
    const key = seed("s2");
    const outcome = await attemptSubmit(key, cfg({ default: "manual" }), APPLY_PROFILE);
    expect(outcome.status).toBe("not-submitted");
    expect(submit).not.toHaveBeenCalled();
    expect(getDraft(key)?.status).toBe("draft");
  });

  it("dry run: sends nothing", async () => {
    const key = seed("s3");
    const outcome = await attemptSubmit(key, cfg({ default: "auto", dryRun: true }), APPLY_PROFILE);
    expect(outcome).toMatchObject({ status: "not-submitted", dryRun: true });
    expect(submit).not.toHaveBeenCalled();
  });

  it("a failed submit puts the draft back to the status it had: 'draft' stays unapproved, 'approved' stays approved", async () => {
    submit.mockRejectedValueOnce(new Error("form changed")).mockRejectedValueOnce(new Error("form changed"));
    const unapproved = seed("f1");
    const approved = seed("f2");
    setDraftStatus(approved, "approved", { db });

    expect(await attemptSubmit(unapproved, cfg({ default: "auto" }), APPLY_PROFILE)).toMatchObject({ status: "failed", error: "form changed" });
    expect(getDraft(unapproved)).toMatchObject({ status: "draft", approvedAt: null });

    const approvedAt = getDraft(approved)?.approvedAt;
    expect((await attemptSubmit(approved, cfg({ default: "on-approval" }), APPLY_PROFILE)).status).toBe("failed");
    expect(getDraft(approved)).toMatchObject({ status: "approved", approvedAt });
  });

  it("one application per job: the same ATS job under another gig is not sent again, and the record keeps the ATS URL (#367)", async () => {
    const ats = "https://boards.greenhouse.io/northwind/jobs/4012345";
    const first = seed("ats1", { url: ats, title: "Staff Platform Engineer", company: "Northwind Robotics" });
    expect((await attemptSubmit(first, cfg({ default: "auto" }), APPLY_PROFILE)).status).toBe("submitted");
    expect(db.prepare("SELECT ats_url FROM applications WHERE gig_key = ?").get(first)).toEqual({ ats_url: ats });
    // The same job found again through a board out-link, as another gig.
    const again = seed("ats2", { url: `https://jobgether.com/offer/1/apply?redirect=${encodeURIComponent(ats)}`, title: "Platform Engineer IV", company: "NW Robotics" });
    const outcome = await attemptSubmit(again, cfg({ default: "auto" }), APPLY_PROFILE);
    expect(outcome).toMatchObject({ status: "not-submitted", dryRun: false });
    expect(outcome.status === "not-submitted" && outcome.reasons[0]).toMatch(/^already applied: Staff Platform Engineer at Northwind Robotics .*same job \(greenhouse:4012345\)/);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(getDraft(again)?.status).toBe("draft");
  });

  it("dailyCap: the second submit in 24h is held back and its draft is left as it was", async () => {
    const first = seed("cap1");
    const second = seed("cap2");
    const policy: SubmitPolicyConfig = { default: "auto", dailyCap: 1 };
    expect((await attemptSubmit(first, cfg(policy), APPLY_PROFILE)).status).toBe("submitted");
    expect((await attemptSubmit(second, cfg(policy), APPLY_PROFILE)).status).toBe("not-submitted");
    expect(submit).toHaveBeenCalledTimes(1);
    expect(getDraft(second)?.status).toBe("draft");
  });

  it("a draft can't be regenerated while its submission is in flight, so it is never sent twice", async () => {
    const key = seed("flight1");
    let regenerate: unknown;
    submit.mockImplementationOnce(async () => {
      try {
        saveDraft(key, GOOD);
      } catch (e) {
        regenerate = e;
      }
      return { ok: true as const, confirmation: "ok" };
    });
    expect((await attemptSubmit(key, cfg({ default: "auto" }), APPLY_PROFILE)).status).toBe("submitted");
    expect(String(regenerate)).toContain("has a submission in flight");
    expect((await attemptSubmit(key, cfg({ default: "auto" }), APPLY_PROFILE)).status).toBe("not-submitted");
    expect(submit).toHaveBeenCalledTimes(1);
  });
});
