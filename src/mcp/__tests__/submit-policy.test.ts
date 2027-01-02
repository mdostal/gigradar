// The submit policy over MCP: it is the owner's setting, so a thread can
// read it and set it to anything from "manual" to "auto", and the submit
// tools act under it. What stays fixed is the mechanism around it: every
// submission goes through evaluateAutoFire() (kill switch, caps, dry run,
// audit row), and with no policy saved nothing is sent.
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

import { listIssues } from "../../lib/notify/issues.js";
import { listConfirmedDraftAnswers } from "../../lib/content/answer-sources.js";
import { getConfigPath } from "../../lib/config/load.js";
import { readRawConfig, saveConfig } from "../../lib/config/save.js";
import { listStuckApplications } from "../../lib/apply/stuck.js";
import { startedWithoutOutcome, STARTED_WITHOUT_OUTCOME } from "../../lib/store/apply-started.js";
import { enqueueApplication, getDb, getDraft, getGig, listAutoFireDecisions, markApplyItemNeedsCheck, recordScan, saveDraft } from "../../lib/store/index.js";
import { registerSubmitAdapter } from "../../lib/submit/adapter.js";
import type { Gig } from "../../lib/types.js";
import { callTool, expectToolError, makeGig, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const SOURCE = "mcp-policy-source";
const BROWSER_SOURCE = "mcp-policy-no-adapter";
const submit = vi.fn(async () => ({ ok: true as const, confirmation: "received" }));
// No resume is stored in these tests, so the review screen shows none.
registerSubmitAdapter({ id: SOURCE, prepare: async () => ({ readResumeFileName: async () => null, submit }) });

const COVER = "Dear hiring team, I'm excited to apply for this fractional CTO role given my background.";

// Gigs seeded so far in the current test, per source; re-recorded together
// so an earlier one isn't flagged as delisted by the next scan.
let seeded: Record<string, Gig[]> = {};
beforeEach(() => {
  seeded = {};
});

function seed(externalId: string, sourceId = SOURCE, config: Record<string, unknown> = {}): string {
  saveConfig(validConfigDoc({ sources: [{ id: sourceId, enabled: true }], applyProfile: { email: "a@example.com" }, ...config }));
  seeded[sourceId] = [...(seeded[sourceId] ?? []), { ...makeGig({ sourceId, externalId, title: "Fractional CTO" }), tier: "green", matchBand: "in-band" }];
  recordScan([{ sourceId, gigs: seeded[sourceId] }]);
  const key = `${sourceId}:${externalId}`;
  saveDraft(key, { coverText: COVER, answers: {} });
  submit.mockClear();
  return key;
}

describe("get_submit_policy / set_submit_policy", () => {
  it("a new install's first save starts with sending off: manual, no rules (PANT-5048)", async () => {
    saveConfig(validConfigDoc());
    expect(parseJsonResult(await callTool("get_submit_policy"))).toEqual({
      policy: { default: "manual" },
      defaultMode: "manual",
      killSwitch: false,
      graduatedRules: [],
      sourcesWithSubmitAdapter: expect.arrayContaining([SOURCE]),
    });
  });

  it("an existing config saved before the policy existed still reports the graduated default", async () => {
    fs.mkdirSync(path.dirname(getConfigPath()), { recursive: true });
    fs.writeFileSync(getConfigPath(), JSON.stringify(validConfigDoc()));
    expect(parseJsonResult(await callTool("get_submit_policy"))).toEqual({
      policy: null,
      defaultMode: "graduated",
      killSwitch: false,
      graduatedRules: [],
      sourcesWithSubmitAdapter: expect.arrayContaining([SOURCE]),
    });
  });

  it("sets full auto as the default, with overrides, cap and dry run, and reads it back", async () => {
    saveConfig(validConfigDoc({ sources: [{ id: "linkedin", enabled: true }] }));
    const policy = { default: "auto", overrides: [{ sourceId: "linkedin", mode: "manual" }], dailyCap: 10, dryRun: true };
    const view = parseJsonResult(await callTool("set_submit_policy", { policy })) as { policy: unknown; defaultMode: string };
    expect(view.policy).toEqual(policy);
    expect(view.defaultMode).toBe("auto");
    expect(readRawConfig().submitPolicy).toEqual(policy);
  });

  it("edits the graduated rules and turns the kill switch on, recording agent provenance", async () => {
    saveConfig(validConfigDoc());
    const rules = [{ sourceId: "braintrust", tier: "green", enabled: true, minApprovals: 1, dailyCap: 9 }];
    await callTool("set_submit_policy", { graduatedRules: rules });
    parseJsonResult(await callTool("engage_kill_switch"));
    expect(readRawConfig().autoFire).toEqual({ killSwitch: true, killSwitchSetBy: "agent", killSwitchSetAt: expect.any(String), rules });
    parseJsonResult(await callTool("set_submit_policy", { graduatedRules: [] }));
    expect(readRawConfig().autoFire).toMatchObject({ killSwitch: true, killSwitchSetBy: "agent", rules: [] });
  });

  it("an agent can turn the kill switch on but never off (owner decision, PANT-1879)", async () => {
    saveConfig(validConfigDoc());
    parseJsonResult(await callTool("set_submit_policy", { killSwitch: true }));
    expect(readRawConfig().autoFire).toMatchObject({ killSwitch: true, killSwitchSetBy: "agent" });
    const refused = expectToolError(await callTool("set_submit_policy", { killSwitch: false }));
    expect(refused).toContain("only the owner");
    expect(readRawConfig().autoFire).toMatchObject({ killSwitch: true, killSwitchSetBy: "agent" });
    // Bundling the clear with another edit doesn't get it through either, and writes nothing.
    expectToolError(await callTool("set_submit_policy", { policy: { default: "manual" }, killSwitch: false }));
    expect(readRawConfig().submitPolicy).toEqual({ default: "manual" }); // unchanged since the first save
  });

  it("rejects selectors with no scope or unknown source and group IDs", async () => {
    saveConfig(validConfigDoc());
    for (const selector of [{}, { sourceId: "missing" }, { groupId: "missing" }]) {
      expectToolError(await callTool("set_submit_policy", {
        policy: { default: "manual", overrides: [{ ...selector, mode: "auto" }] },
      }));
      expect(readRawConfig().submitPolicy).toEqual({ default: "manual" }); // unchanged since the first save
    }
  });

  it("rejects an unknown mode and writes nothing", async () => {
    saveConfig(validConfigDoc());
    expectToolError(await callTool("set_submit_policy", { policy: { default: "yolo" } }));
    expect(readRawConfig().submitPolicy).toEqual({ default: "manual" }); // unchanged since the first save
  });
});

describe("submitting under the policy", () => {
  it("no policy saved: approving and recording never call a SubmitAdapter", async () => {
    const key = seed("1");
    parseJsonResult(await callTool("set_draft_status", { key, status: "approved" }));
    expect(getDraft(key)?.status).toBe("approved");
    expect(getGig(key)?.status).toBe("new");
    const result = parseJsonResult(await callTool("submit_application", { key })) as { outcome: { status: string } };
    expect(result.outcome.status).toBe("not-submitted");
    expect(submit).not.toHaveBeenCalled();
    parseJsonResult(await callTool("mark_draft_submitted", { key }));
    expect(getDraft(key)?.status).toBe("submitted");
    expect(submit).not.toHaveBeenCalled();
  });

  it("manual: submit_application sends nothing", async () => {
    const key = seed("2", SOURCE, { submitPolicy: { default: "manual" } });
    const result = parseJsonResult(await callTool("submit_application", { key })) as { outcome: { status: string; reasons: string[] } };
    expect(result.outcome.status).toBe("not-submitted");
    expect(submit).not.toHaveBeenCalled();
  });

  it("on-approval: approving the draft submits it", async () => {
    const key = seed("3", SOURCE, { submitPolicy: { default: "on-approval" } });
    const view = parseJsonResult(await callTool("set_draft_status", { key, status: "approved" })) as { status: string; submit: { status: string } };
    expect(view.submit).toMatchObject({ status: "submitted", confirmation: "received" });
    expect(view.status).toBe("submitted");
    expect(submit).toHaveBeenCalledTimes(1);
    expect(getGig(key)?.status).toBe("applied");
  });

  it("auto: submit_application sends a never-approved draft", async () => {
    const key = seed("4", SOURCE, { submitPolicy: { default: "auto" } });
    const result = parseJsonResult(await callTool("submit_application", { key })) as { outcome: { status: string }; draft: { status: string } };
    expect(result.outcome.status).toBe("submitted");
    expect(result.draft.status).toBe("submitted");
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("the kill switch and dry run both hold an auto submission back", async () => {
    const killed = seed("5", SOURCE, { submitPolicy: { default: "auto" }, autoFire: { killSwitch: true, rules: [] } });
    expect((parseJsonResult(await callTool("submit_application", { key: killed })) as { outcome: { reasons: string[] } }).outcome.reasons).toEqual(["kill switch enabled"]);
    // saveConfig() merges, so the kill switch from above has to be turned off explicitly, as the owner.
    const dry = seed("6", SOURCE, { submitPolicy: { default: "auto", dryRun: true }, autoFire: { killSwitch: false, killSwitchSetBy: "owner", killSwitchSetAt: "2026-12-08T00:00:00.000Z", rules: [] } });
    expect((parseJsonResult(await callTool("submit_application", { key: dry })) as { outcome: { dryRun: boolean } }).outcome.dryRun).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  });

  it("check_submit gives an agent the policy's verdict for a source with no adapter, and logs it", async () => {
    const key = seed("7", BROWSER_SOURCE, { submitPolicy: { default: "auto" } });
    expect(parseJsonResult(await callTool("check_submit", { key }))).toMatchObject({ allowed: true, mode: "auto", hasSubmitAdapter: false });
    expect(listAutoFireDecisions(key)).toMatchObject([{ fired: false, allowed: true }]);

    const manual = seed("8", BROWSER_SOURCE, { submitPolicy: { default: "manual" } });
    expect(parseJsonResult(await callTool("check_submit", { key: manual }))).toMatchObject({ allowed: false, mode: "manual" });
  });
});

describe("check_submit: policy and fit apart, and the saved dry run (#475)", () => {
  interface Verdict { allowed: boolean; dryRun: boolean; reasons: string[]; policy: { allowed: boolean; reasons: string[] }; fit: { allowed: boolean; reasons: string[] } }

  // A gig a browser agent found and has drafted nothing for.
  function seedUndrafted(externalId: string, config: Record<string, unknown>, tier: Gig["tier"] = "green"): string {
    saveConfig(validConfigDoc({ sources: [{ id: BROWSER_SOURCE, enabled: true }], applyProfile: { email: "a@example.com" }, ...config }));
    seeded[BROWSER_SOURCE] = [...(seeded[BROWSER_SOURCE] ?? []), { ...makeGig({ sourceId: BROWSER_SOURCE, externalId, title: "Fractional CTO" }), tier, matchBand: "in-band" }];
    recordScan([{ sourceId: BROWSER_SOURCE, gigs: seeded[BROWSER_SOURCE] }]);
    return `${BROWSER_SOURCE}:${externalId}`;
  }

  it("a gig with no draft passes the policy and fails only the fit on the draft route", async () => {
    const key = seedUndrafted("fit-1", { submitPolicy: { default: "auto" } });
    const check = parseJsonResult(await callTool("check_submit", { key, route: "draft" })) as Verdict;
    expect(check.allowed).toBe(false);
    expect(check.policy).toEqual({ allowed: true, reasons: [] });
    expect(check.fit).toMatchObject({ allowed: false, reasons: ["no draft exists for this gig"] });
  });

  it("graduated mode on a yellow gig fails the fit for its tier, and the policy for its missing rule", async () => {
    const key = seedUndrafted("fit-2", { submitPolicy: { default: "graduated" } }, "yellow");
    const check = parseJsonResult(await callTool("check_submit", { key, route: "draft" })) as Verdict;
    expect(check.policy).toEqual({ allowed: false, reasons: [`no auto-fire rule configured for (${BROWSER_SOURCE}, yellow)`] });
    expect(check.fit).toMatchObject({ allowed: false, reasons: ['tier check failed: tier is "yellow", not "green"', "no draft exists for this gig"] });
  });

  it("manual mode fails the policy whatever the fit", async () => {
    const key = seed("fit-3", BROWSER_SOURCE, { submitPolicy: { default: "manual" } });
    const check = parseJsonResult(await callTool("check_submit", { key })) as Verdict;
    expect(check).toMatchObject({ allowed: false, policy: { allowed: false }, fit: { allowed: true, reasons: [] } });
  });

  it("reports the saved dry run even when other checks fail, the same as get_submit_policy", async () => {
    const key = seedUndrafted("dry-1", { submitPolicy: { default: "auto", dryRun: true } });
    const policy = parseJsonResult(await callTool("get_submit_policy")) as { policy: { dryRun?: boolean } };
    expect(policy.policy.dryRun).toBe(true);
    for (let i = 0; i < 2; i++) {
      const check = parseJsonResult(await callTool("check_submit", { key, route: "draft" })) as Verdict;
      expect(check.dryRun).toBe(true);
      expect(check.allowed).toBe(false);
      expect(check.policy.reasons).toContain("dry run: the submit policy sends nothing");
    }
    // And on a URL gigradar has no gig for.
    expect(parseJsonResult(await callTool("check_submit", { url: "https://www.indeed.com/rc/clk?jk=dry475" }))).toMatchObject({ dryRun: true, allowed: false });
  });
});

describe("check_submit routes, priority levels and named refusals (#540)", () => {
  interface Refusal { rule: string; configKey: string | null; reason: string }
  interface Verdict { allowed: boolean; route: string; refusals: Refusal[]; reasons: string[] }
  const level = { id: "cto", label: "CTO", titleKeywords: ["fractional cto"], unbanded: "include" };

  function seedUndrafted(externalId: string, config: Record<string, unknown>, tier: Gig["tier"] = "green"): string {
    saveConfig(validConfigDoc({ sources: [{ id: BROWSER_SOURCE, enabled: true }], applyProfile: { email: "a@example.com" }, ...config }));
    seeded[BROWSER_SOURCE] = [...(seeded[BROWSER_SOURCE] ?? []), { ...makeGig({ sourceId: BROWSER_SOURCE, externalId, title: "Fractional CTO" }), tier, matchBand: "in-band" }];
    recordScan([{ sourceId: BROWSER_SOURCE, gigs: seeded[BROWSER_SOURCE] }]);
    return `${BROWSER_SOURCE}:${externalId}`;
  }
  const check = async (args: Record<string, unknown>) => parseJsonResult(await callTool("check_submit", args)) as Verdict;

  it("a browser check with no draft skips draft readiness, passes, and records its advisory verdict", async () => {
    const key = seedUndrafted("route-1", { submitPolicy: { default: "auto" } });
    const verdict = await check({ key });
    expect(verdict).toMatchObject({ allowed: true, route: "browser", refusals: [] });
    expect(verdict.reasons.join(" ")).not.toContain("draft");
    expect(listAutoFireDecisions(key)).toMatchObject([{ fired: false, allowed: true }]);
    // The same gig on the draft route is refused for its missing draft, which the owner may allow for an agent (#657).
    expect((await check({ key, route: "draft" })).refusals).toEqual([
      { rule: "draft", configKey: "submitPolicy.missingInfo.draft", reason: "no draft exists for this gig", missing: "draft" },
    ]);
    expect(listAutoFireDecisions(key)).toHaveLength(2);
  });

  it("on-approval refuses a browser apply with no approved draft and names the mode key", async () => {
    const key = seedUndrafted("route-2", { submitPolicy: { default: "on-approval" } });
    const verdict = await check({ key, route: "browser" });
    expect(verdict.allowed).toBe(false);
    expect(verdict.refusals).toEqual([expect.objectContaining({ rule: "approval", configKey: "submitPolicy.default" })]);
  });

  it("auto accepts a yellow gig placed in an eligible priority level, and refuses it when the level is not eligible", async () => {
    const eligible = seedUndrafted("level-1", {
      apply: { priorityLevels: [level] }, submitPolicy: { default: "auto", eligibleLevels: { auto: ["cto"] } },
    }, "yellow");
    expect(await check({ key: eligible })).toMatchObject({ allowed: true, refusals: [] });

    const other = { id: "other", label: "Other", titleKeywords: ["staff engineer"] };
    const ineligible = seedUndrafted("level-2", {
      apply: { priorityLevels: [level, other] }, submitPolicy: { default: "auto", eligibleLevels: { auto: ["other"] } },
    }, "yellow");
    const refused = await check({ key: ineligible });
    expect(refused.allowed).toBe(false);
    expect(refused.refusals).toEqual([expect.objectContaining({ rule: "fit-tier", configKey: "submitPolicy.eligibleLevels.auto" })]);
  });

  it("with no levels configured a yellow gig under auto is refused by the tier rule as before", async () => {
    const key = seedUndrafted("level-3", { submitPolicy: { default: "auto" } }, "yellow");
    const verdict = await check({ key });
    expect(verdict.allowed).toBe(false);
    expect(verdict.refusals).toEqual([expect.objectContaining({ rule: "fit-tier", configKey: "submitPolicy.autoTiers" })]);
  });

  it("the kill switch refuses a browser check and names autoFire.killSwitch", async () => {
    const key = seedUndrafted("kill-1", { submitPolicy: { default: "auto" }, autoFire: { killSwitch: true, rules: [] } });
    const verdict = await check({ key, route: "browser" });
    expect(verdict.allowed).toBe(false);
    expect(verdict.refusals).toEqual([{ rule: "kill-switch", configKey: "autoFire.killSwitch", reason: "kill switch enabled" }]);
    expect(listAutoFireDecisions(key)).toMatchObject([{ allowed: false, reasons: ["kill switch enabled"] }]);
  });

  it("the daily cap refuses a browser check and names submitPolicy.dailyCap", async () => {
    const config = { submitPolicy: { default: "auto", dailyCap: 1 } };
    const first = seedUndrafted("cap-a", config);
    const second = seedUndrafted("cap-b", config);
    saveDraft(first, { coverText: COVER, answers: {} });
    parseJsonResult(await callTool("mark_draft_submitted", { key: first }));
    const verdict = await check({ key: second, route: "browser" });
    expect(verdict.allowed).toBe(false);
    expect(verdict.refusals).toEqual([expect.objectContaining({ rule: "daily-cap", configKey: "submitPolicy.dailyCap" })]);
  });

  it("the dry run refuses a browser check that passes everything else and names submitPolicy.dryRun", async () => {
    const key = seedUndrafted("dry-b", { submitPolicy: { default: "auto", dryRun: true } });
    const verdict = await check({ key, route: "browser" });
    expect(verdict.allowed).toBe(false);
    expect(verdict.refusals).toEqual([expect.objectContaining({ rule: "dry-run", configKey: "submitPolicy.dryRun" })]);
    expect(verdict.reasons).toContain("dry run: this would have been sent under auto. Nothing was sent. Turn off submitPolicy.dryRun to send.");
  });

  describe("a gig started without an outcome", () => {
    const auto = { submitPolicy: { default: "auto" } };
    const paced = { ...auto, apply: { pacing: { dailyTarget: 5 } } };
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const report = async (gigKey: string, minutes: number, result: Record<string, unknown>) =>
      parseJsonResult(await callTool("report_browser_apply", { reportId: `r-${minutes}`, platform: "greenhouse", observedAt: ago(minutes), result: { gigKey, ...result } }));
    const refusal = { rule: "started-no-outcome", configKey: null, reason: STARTED_WITHOUT_OUTCOME };

    it("is refused until a run has looked for proof, and then goes on under the same limits", async () => {
      const key = seedUndrafted("left", paced);
      await report(key, 45, { status: "started" });
      for (const route of ["browser", "draft"]) expect(await check({ key, route })).toMatchObject({ allowed: false, refusals: [refusal] });

      const episode = { gigKey: key, episodeId: listStuckApplications(new Date(), {})[0]!.episodeStartedAt, holder: "thread-1" };
      parseJsonResult(await callTool("resume_stuck_application", episode));
      expect((await check({ key, route: "browser" })).allowed).toBe(false);
      parseJsonResult(await callTool("set_stuck_application_state", { ...episode, state: "owner-cleared", note: "Not on the site's applications page, no confirmation mail" }));
      expect((await check({ key, route: "browser" })).refusals).toEqual([expect.objectContaining({ rule: "parked", reason: "Reserve a slot before resuming" })]);
      expect(parseJsonResult(await callTool("reserve_apply_slots", { platform: "greenhouse", gigKeys: [key] }))).toMatchObject({ reserved: [{ gigKey: key }] });
      expect(await check({ key, route: "browser" })).toMatchObject({ allowed: true, refusals: [] });

      // That run dies as well: its lease and slot run out, and the question is open again.
      getDb().prepare("UPDATE stuck_work SET lease_until = ?").run(ago(1));
      getDb().prepare("UPDATE apply_reservations SET expires_at = ?").run(ago(1));
      expect(await check({ key, route: "browser" })).toMatchObject({ allowed: false, refusals: [refusal] });
    });

    it("lets the run that holds the slot send", async () => {
      const key = seedUndrafted("own", paced);
      parseJsonResult(await callTool("reserve_apply_slots", { platform: "greenhouse", gigKeys: [key] }));
      await report(key, 0, { status: "started" });
      expect(await check({ key, route: "browser" })).toMatchObject({ allowed: true });
    });

    it("only warns for a while when no daily target is set, since such a run holds no slot", async () => {
      const key = seedUndrafted("free", auto);
      await report(key, 5, { status: "started" });
      expect(await check({ key, route: "browser" })).toMatchObject({ allowed: true, warnings: [expect.stringContaining(STARTED_WITHOUT_OUTCOME)] });
      getDb().prepare("UPDATE apply_browser_reports SET observed_at = ?").run(ago(31));
      expect(await check({ key, route: "browser" })).toMatchObject({ allowed: false, refusals: [refusal] });
    });

    it("may go on after an attempt that ended before the submit step", async () => {
      const key = seedUndrafted("ended", paced);
      await report(key, 45, { status: "started" });
      await report(key, 44, { status: "blocked", reason: "captcha" });
      expect(await check({ key, route: "browser" })).toMatchObject({ allowed: true });
    });

    it.each(["page-error", "form-tool-failure", "other"])("stays held after a %s report without a checkpoint, which can follow the submit click", async (reason) => {
      const key = seedUndrafted("broke", paced);
      await report(key, 45, { status: "started" });
      await report(key, 44, { status: "blocked", reason });
      expect(await check({ key, route: "browser" })).toMatchObject({ allowed: false, refusals: [refusal] });
    });

    it("keeps a gig parked with a checkpoint as the owner's question", async () => {
      const key = seedUndrafted("doubt", paced);
      await report(key, 45, { status: "started" });
      await report(key, 44, { status: "blocked", reason: "other",
        checkpoint: { holder: "thread-1", tabId: "t1", page: "https://example.test/j", step: "fit", filledFields: [] } });
      expect(startedWithoutOutcome(getDb(), key).size).toBe(0);
      expect(await check({ key, route: "browser" })).toMatchObject({ allowed: false, refusals: [{ rule: "parked" }] });
    });

    it("gives a held gig no slot, in whatever order another run reserves, starts and checks", async () => {
      const key = seedUndrafted("stranger", paced);
      await report(key, 45, { status: "started" });
      const reserve = async () => parseJsonResult(await callTool("reserve_apply_slots", { platform: "greenhouse", gigKeys: [key] }));
      const held = { reserved: [], refused: [{ gigKey: key, limitType: "started-no-outcome", reason: STARTED_WITHOUT_OUTCOME }] };
      expect(await reserve()).toEqual(held);
      await report(key, 0, { status: "started" });
      expect(await reserve()).toEqual(held);
      expect(await check({ key, route: "browser" })).toMatchObject({ allowed: false, refusals: [refusal] });
    });

    it("does not let a second start extend the 30 minutes without a daily target", async () => {
      const key = seedUndrafted("again", auto);
      await report(key, 45, { status: "started" });
      await report(key, 0, { status: "started" });
      expect(await check({ key, route: "browser" })).toMatchObject({ allowed: false, refusals: [refusal] });
    });

    it("refuses an earlier automatic attempt that may have been sent, and says to look for proof", async () => {
      const key = seedUndrafted("maybe", auto);
      const { item } = enqueueApplication({ gigKey: key, platform: "greenhouse", url: "https://example.test/j/1", company: null, role: "Fractional CTO" });
      markApplyItemNeedsCheck(item.id);
      expect(await check({ key, route: "browser" })).toMatchObject({ allowed: false, refusals: [{ rule: "already-applied" }], warnings: [STARTED_WITHOUT_OUTCOME] });
    });
  });
});

it("raises an issue if two advisory checks pass before either send is recorded", async () => {
  const config = { submitPolicy: { default: "auto", dailyCap: 1 } };
  const first = seed("cap-1", BROWSER_SOURCE, config);
  const second = seed("cap-2", BROWSER_SOURCE, config);
  for (const key of [first, second]) {
    expect(parseJsonResult(await callTool("check_submit", { key }))).toMatchObject({ allowed: true });
  }
  parseJsonResult(await callTool("mark_draft_submitted", { key: first }));
  expect(listIssues({ open: true })).toHaveLength(0);
  parseJsonResult(await callTool("mark_draft_submitted", { key: second }));
  expect(listIssues({ open: true })).toMatchObject([{ title: "Application daily cap exceeded", context: { cap: 1, count: 2 } }]);
});

it("returns a reason when on-approval cannot send without an apply profile", async () => {
  const key = seed("no-profile", SOURCE, { submitPolicy: { default: "on-approval" }, applyProfile: undefined });
  expect(parseJsonResult(await callTool("set_draft_status", { key, status: "approved" }))).toMatchObject({
    status: "approved", submit: { status: "not-submitted", reasons: [expect.stringContaining("application profile")] },
  });
  expect(submit).not.toHaveBeenCalled();
});

it("does not treat the free-form source of an agent-saved answer as owner confirmation", async () => {
  const answer = { topic: "availability", question: "When can you start?", answer: "Monday", source: "owner" };
  expect(parseJsonResult(await callTool("remember_answer", answer))).toMatchObject({ savedBy: "agent" });
  expect(listConfirmedDraftAnswers()).toEqual([]);
});

it("warns on both saves and keeps pacing advisory even at the target", async () => {
  const key = seed("paced", BROWSER_SOURCE, { submitPolicy: { default: "auto", dailyCap: 1 } });
  const before = parseJsonResult(await callTool("check_submit", { key })) as { allowed: boolean };
  const apply = { pacing: { dailyTarget: 2 } };
  const warning = "daily target is above the submit-policy daily cap under auto; the day will stop at the cap";
  expect(parseJsonResult(await callTool("save_config_section", { apply }))).toMatchObject({ warnings: [warning] });
  expect(parseJsonResult(await callTool("set_submit_policy", { policy: { default: "auto", dailyCap: 1 } })))
    .toMatchObject({ warnings: [warning] });
  expect(parseJsonResult(await callTool("check_submit", { key }))).toMatchObject({
    allowed: before.allowed, pacing: { target: { remaining: 2 }, hasLiveReservation: false },
  });
  expect(parseJsonResult(await callTool("reserve_apply_slots", { platform: "greenhouse", gigKeys: [key] })))
    .toMatchObject({ reserved: [{ gigKey: key }], refused: [] });
  parseJsonResult(await callTool("save_config_section", { apply: { pacing: { dailyTarget: 1 } } }));
  expect(parseJsonResult(await callTool("check_submit", { key }))).toMatchObject({
    allowed: before.allowed, pacing: { target: { remaining: 0 }, hasLiveReservation: true, workTogetherExempt: false },
  });
});
