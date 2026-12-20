import type { Config } from "../../lib/types.js";
import { describe, expect, it } from "vitest";
import { ROLE_TEMPLATES } from "../../lib/config/role-templates.js";
import { readRawConfig, saveConfig } from "../../lib/config/save.js";
import { SOURCE_PRESETS } from "../../lib/sources/source-presets.js";
import { REDACTED, redactSecrets } from "../tools/config.js";
import { callTool, expectToolError, parseJsonResult, useIsolatedGigradarHome, validConfigDoc, writeHandEditedConfig } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const RULE = { sourceId: "braintrust", tier: "green", enabled: true, minApprovals: 3, dailyCap: 2 };

describe("get_config", () => {
  it("returns the raw document: env: references kept, pasted secret values masked", async () => {
    // Pasted by hand: saveConfig() refuses a raw secret, so write the file directly.
    writeHandEditedConfig(
      validConfigDoc({
        sources: [{ id: "my-board", enabled: true, kind: "custom-llm", settings: { url: "https://jobs.example.com", apiKey: "sk-live-pasted-value", token: "env:BOARD_TOKEN", customAuth: "browser-session", authMode: "sk-live-other" } }],
      }),
    );
    const result = await callTool("get_config");
    const config = parseJsonResult(result) as { sources: { settings: Record<string, string> }[]; profile: { name: string } };
    expect(config.profile.name).toBe("Ada");
    expect(config.sources[0]?.settings).toEqual({ url: "https://jobs.example.com", apiKey: REDACTED, token: "env:BOARD_TOKEN", customAuth: "browser-session", authMode: REDACTED });
    expect(JSON.stringify(result)).not.toContain("sk-live-pasted-value");
  });

  it("shows search keywords as they are, so a get_config, edit, save_config_section round trip keeps them", async () => {
    const doc = validConfigDoc();
    const groups = (doc.groups as Record<string, unknown>[]).map((g) => ({ ...g, roleArea: { coreTitles: ["CTO"], keywords: ["platform"], redKeywords: ["cfo"] } }));
    expect(saveConfig({ ...doc, groups }).ok).toBe(true);
    const view = parseJsonResult(await callTool("get_config")) as { groups: { roleArea: unknown }[] };
    expect(view.groups[0]?.roleArea).toEqual({ coreTitles: ["CTO"], keywords: ["platform"], redKeywords: ["cfo"] });
    parseJsonResult(await callTool("save_config_section", { groups: view.groups }));
    expect((readRawConfig().groups as { roleArea: unknown }[])[0]?.roleArea).toEqual({ coreTitles: ["CTO"], keywords: ["platform"], redKeywords: ["cfo"] });
  });

  it("returns an empty document before setup", async () => {
    expect(parseJsonResult(await callTool("get_config"))).toEqual({});
  });
});

describe("catalog tools", () => {
  it("list_role_templates and list_source_presets return the built-in catalogs", async () => {
    expect(parseJsonResult(await callTool("list_role_templates"))).toEqual(JSON.parse(JSON.stringify(ROLE_TEMPLATES)));
    expect(parseJsonResult(await callTool("list_source_presets"))).toEqual(JSON.parse(JSON.stringify(SOURCE_PRESETS)));
  });

  it("list_resumes returns id/label/uploadedAt and never the stored path", async () => {
    saveConfig(validConfigDoc({ applyProfile: { email: "a@example.com", resumes: [{ id: "r1", label: "CTO resume", path: "/private/cto.pdf", uploadedAt: "2026-11-01T00:00:00Z" }] } }));
    const result = await callTool("list_resumes");
    expect(parseJsonResult(result)).toEqual([{ id: "r1", label: "CTO resume", uploadedAt: "2026-11-01T00:00:00Z" }]);
    expect(JSON.stringify(result)).not.toContain("/private/cto.pdf");
    expect(parseJsonResult(await callTool("list_resumes"))).toHaveLength(1);
  });
});

describe("save_config_section", () => {
  it("saves the schedule and toggles and describes the cron", async () => {
    saveConfig(validConfigDoc());
    const result = parseJsonResult(await callTool("save_config_section", { schedule: "0 8 * * *", autoDraftOnScan: true })) as {
      saved: string[];
      schedule: string;
      scheduleDescription: string;
    };
    expect(result.saved.sort()).toEqual(["autoDraftOnScan", "schedule"]);
    expect(result.scheduleDescription).toEqual(expect.any(String));
    expect(readRawConfig()).toMatchObject({ schedule: "0 8 * * *", autoDraftOnScan: true, profile: { name: "Ada" } });
  });

  it("replaces groups (criteria edits) after validating them", async () => {
    saveConfig(validConfigDoc());
    const groups = (validConfigDoc().groups as Record<string, unknown>[]).map((g) => ({ ...g, label: "Renamed" }));
    parseJsonResult(await callTool("save_config_section", { groups }));
    expect((readRawConfig().groups as { label: string }[])[0]?.label).toBe("Renamed");

    expectToolError(await callTool("save_config_section", { groups: [] }));
    expect((readRawConfig().groups as unknown[]).length).toBe(1);
  });

  it("rejects autoFire, sources and other sections, an empty edit and a bad cron, writing nothing", async () => {
    saveConfig(validConfigDoc());
    const before = JSON.stringify(readRawConfig());
    expectToolError(await callTool("save_config_section", { autoFire: { killSwitch: false, rules: [RULE] } }));
    expectToolError(await callTool("save_config_section", { sources: [{ id: "x", enabled: true }] }));
    expectToolError(await callTool("save_config_section", { applyProfile: { email: "x@example.com" } }));
    expectToolError(await callTool("save_config_section", {}));
    expect(expectToolError(await callTool("save_config_section", { schedule: "whenever" }))).toContain("cron");
    expect(JSON.stringify(readRawConfig())).toBe(before);
  });
});

describe("propose_config_edit", () => {
  it("lists what would change and writes nothing; save_config_section with the same arguments then saves it", async () => {
    saveConfig(validConfigDoc());
    const before = JSON.stringify(readRawConfig());
    const profile = { name: "Ada", roles: ["Fractional CTO", "Interim VP Engineering"], skills: ["TypeScript"], timezone: "America/Chicago" };
    const proposal = parseJsonResult(await callTool("propose_config_edit", { profile, schedule: "0 8 * * 1" })) as {
      valid: boolean; sections: string[]; changes: { path: string; before?: unknown; after?: unknown }[]; scheduleDescription: string;
    };
    expect(proposal.valid).toBe(true);
    expect(proposal.sections.sort()).toEqual(["profile", "schedule"]);
    expect(proposal.changes).toEqual(expect.arrayContaining([
      { path: "profile.roles.1", after: "Interim VP Engineering" },
      { path: "schedule", after: "0 8 * * 1" },
    ]));
    expect(proposal.changes).toHaveLength(2);
    expect(proposal.scheduleDescription).toEqual(expect.any(String));
    expect(JSON.stringify(readRawConfig())).toBe(before);

    parseJsonResult(await callTool("save_config_section", { profile, schedule: "0 8 * * 1" }));
    expect(readRawConfig()).toMatchObject({ profile, schedule: "0 8 * * 1" });
    expect(parseJsonResult(await callTool("propose_config_edit", { profile }))).toMatchObject({ valid: true, changes: [] });
  });

  it("works on a fresh install and reports an edit the saved config can't take as invalid", async () => {
    const fresh = parseJsonResult(await callTool("propose_config_edit", { schedule: "0 9 * * *" })) as { valid: boolean; error: string; changes: unknown[] };
    // No profile/groups yet, so the whole config doesn't validate: the proposal says so instead of throwing.
    expect(fresh.valid).toBe(false);
    expect(fresh.error).toEqual(expect.any(String));
    expect(fresh.changes).toEqual([{ path: "schedule", after: "0 9 * * *" }]);
    expect(readRawConfig()).toEqual({});
    expect(expectToolError(await callTool("propose_config_edit", { schedule: "whenever" }))).toContain("cron");
    expectToolError(await callTool("propose_config_edit", { sources: [] }));
  });

  it("masks pay floors in the changes and keeps a masked floor as it is", async () => {
    const doc = validConfigDoc() as unknown as Config;
    Object.assign(doc.groups[0]!.needs.engagementProfiles[0]!, { privateFloor: 137 });
    expect(saveConfig({ ...doc }).ok).toBe(true);
    const view = parseJsonResult(await callTool("get_config")) as typeof doc;
    expect(parseJsonResult(await callTool("propose_config_edit", { groups: view.groups }))).toMatchObject({ valid: true, changes: [] });
    const groups = JSON.parse(JSON.stringify(view.groups)) as typeof doc.groups;
    Object.assign(groups[0]!.needs.engagementProfiles[0]!, { privateFloor: 151 });
    const result = await callTool("propose_config_edit", { groups });
    expect(parseJsonResult(result)).toMatchObject({ changes: [{ path: "groups.0.needs.engagementProfiles.0.privateFloor", before: REDACTED, after: REDACTED }] });
    expect(JSON.stringify(result)).not.toMatch(/137|151/);
  });
});

describe("engage_kill_switch", () => {
  it("sets killSwitch true and keeps the rules; repeat calls are idempotent", async () => {
    saveConfig(validConfigDoc({ autoFire: { killSwitch: false, rules: [RULE] } }));
    expect(parseJsonResult(await callTool("engage_kill_switch"))).toEqual({ killSwitch: true, rulesKept: 1 });
    expect(parseJsonResult(await callTool("engage_kill_switch"))).toEqual({ killSwitch: true, rulesKept: 1 });
    expect(readRawConfig().autoFire).toEqual({ killSwitch: true, killSwitchSetBy: "agent", killSwitchSetAt: expect.any(String), rules: [RULE] });
  });

  it("works with no auto-fire configured (rules stay empty, nothing is armed)", async () => {
    saveConfig(validConfigDoc());
    expect(parseJsonResult(await callTool("engage_kill_switch"))).toEqual({ killSwitch: true, rulesKept: 0 });
    expect(readRawConfig().autoFire).toEqual({ killSwitch: true, killSwitchSetBy: "agent", killSwitchSetAt: expect.any(String), rules: [] });
  });
});

describe("save_resume_rules", () => {
  it("round-trips the rules and exposes the chosen resume and reason on an email lead", async () => {
    const { recordScan } = await import("../../lib/store/gigs.js");
    const { setResumeOverride } = await import("../../lib/store/resume-overrides.js");
    const resumes = ["engineering", "agentic"].map((id) => ({
      id, label: id, path: `/private/${id}.pdf`, uploadedAt: "2026-11-01",
    }));
    saveConfig(validConfigDoc({ applyProfile: { email: "a@example.test", resumes, phone: "env:PHONE" } }));
    const settings = { resumeRules: [{ keywords: ["agentic AI"], resumeId: "agentic" }], defaultResumeId: "engineering" };
    expect(parseJsonResult(await callTool("save_resume_rules", settings))).toEqual(settings);
    expect(parseJsonResult(await callTool("get_config"))).toMatchObject({ applyProfile: { ...settings, phone: "env:PHONE" } });

    recordScan([{ sourceId: "email-alerts", gigs: [{
      sourceId: "email-alerts", externalId: "1", title: "Engineering Director",
      description: "Build an agentic AI platform.", url: "https://example.test/job",
    }] }]);
    const key = "email-alerts:1";
    expect(parseJsonResult(await callTool("list_gigs"))).toMatchObject({
      gigs: [{
        key, resumeChoice: { resumeId: "agentic", source: "rule", reason: expect.stringContaining("agentic AI") },
      }],
      total: 1,
      nextCursor: null,
    });
    setResumeOverride(key, "engineering");
    expect(parseJsonResult(await callTool("get_gig", { key }))).toMatchObject({
      resumeChoice: { resumeId: "engineering", source: "override" },
    });
    setResumeOverride(key, null);
    expect(parseJsonResult(await callTool("get_gig", { key }))).toMatchObject({
      resumeChoice: { resumeId: "agentic", source: "rule" },
    });
    expectToolError(await callTool("save_resume_rules", { ...settings, defaultResumeId: "missing" }));
    expect(readRawConfig()).toMatchObject({ applyProfile: settings });
  });
});

describe("get_config and the private pay floors", () => {
  it("masks a private profile floor and preserves it when the MCP view is saved back", async () => {
    const doc = validConfigDoc() as unknown as Config;
    const profile = doc.groups[0]!.needs.engagementProfiles[0]!;
    Object.assign(profile, { privateFloor: 137, askRate: 191 });
    expect(saveConfig({ ...doc }).ok).toBe(true);
    const view = parseJsonResult(await callTool("get_config")) as typeof doc;
    expect(view.groups[0]?.needs.engagementProfiles[0]).toMatchObject({ privateFloor: REDACTED, askRate: 191 });
    expect(JSON.stringify(view.groups)).not.toContain("137");
    const result = await callTool("save_config_section", { groups: view.groups });
    expect(parseJsonResult(result)).toMatchObject({ saved: ["groups"] });
    expect(readRawConfig().groups).toMatchObject(doc.groups);
  });

  it("masks the floors and leaves the asks readable", () => {
    const view = redactSecrets({
      applicationTerms: { hourlyAsk: 140, hourlyFloor: 87, annualAsk: 210_000, annualFloor: 163_000, availableWeeklyHours: 30 },
    }) as { applicationTerms: Record<string, unknown> };
    expect(view.applicationTerms).toEqual({
      hourlyAsk: 140, hourlyFloor: REDACTED, annualAsk: 210_000, annualFloor: REDACTED, availableWeeklyHours: 30,
    });
    expect(JSON.stringify(view)).not.toMatch(/\b87\b|163/);
  });
});

it("masks priority thresholds in reads and diffs, restoring reordered masks by id and unit", async () => {
  const top = { id: "top", label: "Top", rate: { unit: "hour", atLeast: 8765 } };
  const mid = { id: "mid", label: "Mid", rate: { unit: "hour", atLeast: 6543 } };
  const apply = { priorityLevels: [top, mid] };
  expect(saveConfig(validConfigDoc({ apply })).ok).toBe(true);
  const view = parseJsonResult(await callTool("get_config")) as {
    apply: { priorityLevels: { id: string; rate: { unit: string; atLeast: string } }[] };
  };
  expect(view.apply.priorityLevels.map((l) => l.rate.atLeast)).toEqual([REDACTED, REDACTED]);
  const proposal = await callTool("propose_config_edit", {
    apply: { priorityLevels: [{ ...top, rate: { ...top.rate, atLeast: 9876 } }, mid] },
  });
  expect(parseJsonResult(proposal)).toMatchObject({
    changes: [{ path: "apply.priorityLevels.0.rate.atLeast", before: REDACTED, after: REDACTED }],
  });
  expect(JSON.stringify(proposal)).not.toMatch(/8765|9876/);
  view.apply.priorityLevels.reverse();
  parseJsonResult(await callTool("save_config_section", { apply: view.apply }));
  expect(readRawConfig().apply).toEqual({ priorityLevels: [mid, top] });
  view.apply.priorityLevels[0]!.rate.unit = "year";
  expectToolError(await callTool("save_config_section", { apply: view.apply }));
});
