// The submit policy over MCP: it is the owner's setting, so a thread can
// read it and set it to anything from "manual" to "auto", and the submit
// tools act under it. What stays fixed is the mechanism around it: every
// submission goes through evaluateAutoFire() (kill switch, caps, dry run,
// audit row), and with no policy saved nothing is sent.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

import { listIssues } from "../../lib/notify/issues.js";
import { listConfirmedDraftAnswers } from "../../lib/content/answer-sources.js";
import { readRawConfig, saveConfig } from "../../lib/config/save.js";
import { getDraft, getGig, listAutoFireDecisions, recordScan, saveDraft } from "../../lib/store/index.js";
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
  it("with nothing saved, reports the graduated default and no rules", async () => {
    saveConfig(validConfigDoc());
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
    expect(readRawConfig().submitPolicy).toBeUndefined();
  });

  it("rejects selectors with no scope or unknown source and group IDs", async () => {
    saveConfig(validConfigDoc());
    for (const selector of [{}, { sourceId: "missing" }, { groupId: "missing" }]) {
      expectToolError(await callTool("set_submit_policy", {
        policy: { default: "manual", overrides: [{ ...selector, mode: "auto" }] },
      }));
      expect(readRawConfig().submitPolicy).toBeUndefined();
    }
  });

  it("rejects an unknown mode and writes nothing", async () => {
    saveConfig(validConfigDoc());
    expectToolError(await callTool("set_submit_policy", { policy: { default: "yolo" } }));
    expect(readRawConfig().submitPolicy).toBeUndefined();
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
