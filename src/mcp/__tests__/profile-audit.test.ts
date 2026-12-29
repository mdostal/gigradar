import { expect, it, vi } from "vitest";
import { auditProfiles } from "../../lib/accounts/profile-audit.js";
import * as llmClient from "../../lib/config/llm-client.js";
import * as envStore from "../../lib/config/env-store.js";
import { saveConfig } from "../../lib/config/save.js";
import { addContent } from "../../lib/store/content.js";
import { ingestProfileCorpus } from "../../lib/profile-ingestion/corpus.js";
import { profileDirectory } from "../../lib/profile-ingestion/profile-store.js";
import { writeProfileJson, type ProfileTree } from "../../lib/profile-ingestion/tree.js";
import { callTool, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const board = { id: "sample-board", platform: "gofractional", editUrl: "https://example.test/owner/edit", profileUrl: "https://example.test/rowan" };
const website = { id: "sample-site", platform: "website", profileUrl: "https://site.example.test/about" };
const applicationTerms = { hourlyAsk: 160, hourlyFloor: 137, annualFloor: 120001, availableWeeklyHours: 20 };
const profile = { name: "Rowan Example", timezone: "UTC", roles: ["Engineering Lead"], skills: [], homeBase: { city: "New Harbor", lat: 0, lng: 0 } };

async function runAudit() {
  return parseJsonResult(await callTool("audit_profiles")) as Awaited<ReturnType<typeof auditProfiles>>;
}

async function capture(accountId: string, args: Record<string, unknown>) {
  return parseJsonResult(await callTool("import_profile_snapshot", { accountId, ...args }));
}

it("checks latest saved views against configuration and cited employment without a model key", async () => {
  vi.spyOn(envStore, "resolveLlmCredential").mockReturnValue(undefined);
  expect(saveConfig(validConfigDoc({ accounts: [board, website], applicationTerms, profile })).ok).toBe(true);
  await ingestProfileCorpus([], [], [], async () => []);
  const evidence = [{ source: "fictional-resume.md", passage: "Platform Architect at Orchard Systems from 2016 to 2019", offset: 0 }];
  const tree: ProfileTree = { people: [], other: [], employers: [{
    kind: "employer", name: "Orchard Systems", evidence, dates: [], children: [{
      kind: "role", name: "Platform Architect", evidence, children: [], dates: [{ start: "2016", end: "2019", evidence }],
    }],
  }] };
  await writeProfileJson(`${profileDirectory()}/tree.json`, { tree, failures: [], cacheHits: 0 });

  await capture(board.id, { takenAt: "2026-01-05T00:00:00Z", snapshot: { views: [{ headline: "Historical capture" }] } });
  await capture(board.id, {
    takenAt: "2026-01-06T00:00:00Z",
    html: `<section data-profile-view="public">
      <h1 data-profile-field="headline">Engineering Lead in Old Creek</h1>
      <p data-profile-field="location">Old Creek, Example Country</p>
      <p data-profile-field="rate">$450/hour</p>
      <p data-profile-field="availability">10 hrs/week through 2000-01-01</p>
      <p data-profile-field="titles">Unverified Director</p>
      <section data-profile-employment>
        <span data-profile-field="employer">Orchard Systems Ltd.</span>
        <span data-profile-field="title">Platform Architect</span>
        <span data-profile-field="start">2016-09</span>
        <span data-profile-field="end">Present</span>
      </section>
      <section data-profile-employment><span data-profile-field="employer">Invented Employer</span></section>
    </section><section data-profile-view="preview">
      <h1 data-profile-field="headline">Former preview headline</h1>
    </section>`,
  });
  await capture(website.id, { snapshot: { views: [{ headline: "Engineering Lead", location: "New Harbor", rate: "$160/hour" }] } });
  const result = await runAudit();

  expect(result.careerProfileAvailable).toBe(true);
  expect(result.wordingStatus).toBe("skipped");
  expect(result.findings).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "mismatch", field: "headline", expected: { value: "New Harbor", source: { config: "profile.homeBase.city" } } }),
    expect.objectContaining({ kind: "mismatch", field: "location" }),
    expect.objectContaining({ kind: "mismatch", field: "availability" }),
    expect.objectContaining({ kind: "stale", field: "availability" }),
    expect.objectContaining({ kind: "missing", field: "rate", observed: expect.objectContaining({ source: expect.objectContaining({ view: "preview" }) }) }),
    expect.objectContaining({ kind: "mismatch", field: "rate", expected: expect.objectContaining({ value: [{ min: 100, max: 250, unit: "hour" }] }) }),
    expect.objectContaining({ kind: "mismatch", field: "titles", observed: expect.objectContaining({ value: "Unverified Director" }) }),
    expect.objectContaining({ kind: "stale", field: "employment",
      observed: expect.objectContaining({ value: { employer: "Orchard Systems Ltd.", title: "Platform Architect", start: "2016-09", end: null } }),
      expected: { value: [{ start: "2016", end: "2019" }], source: { citations: ["fictional-resume.md"] } },
    }),
    expect.objectContaining({ kind: "mismatch", field: "employment",
      observed: expect.objectContaining({ value: { employer: "Invented Employer" } }),
    }),
    expect.objectContaining({ kind: "cross-view", field: "headline",
      observed: expect.objectContaining({ value: "Former preview headline", source: expect.objectContaining({ accountId: board.id, view: "preview", url: board.profileUrl }) }),
      expected: expect.objectContaining({ value: "Engineering Lead in Old Creek", source: expect.objectContaining({ accountId: board.id, view: "public" }) }),
    }),
    expect.objectContaining({ kind: "cross-platform", field: "rate",
      observed: expect.objectContaining({ value: "$450/hour", source: expect.objectContaining({ url: board.profileUrl }) }),
      expected: expect.objectContaining({ value: "$160/hour", source: expect.objectContaining({ url: website.profileUrl }) }),
    }),
  ]));
  expect(JSON.stringify(result)).not.toContain("Historical capture");
  expect(result.suggestions).toContainEqual({
    accountId: board.id, view: "public", field: "location", proposedText: "New Harbor",
    editUrl: board.editUrl, application: "manual", origin: "rule",
  });
  expect(result.suggestions.every(({ accountId }) => accountId === board.id)).toBe(true);
});

it("offers model wording only from screened choices and keeps rule findings if the model fails", async () => {
  const protectedText = "Internal context about the Blue Quarry initiative";
  expect(saveConfig(validConfigDoc({
    accounts: [board], applicationTerms,
    profile: { ...profile, homeBase: { ...profile.homeBase, city: "Blue Quarry" }, roles: ["Engineering Lead 137"] },
  })).ok).toBe(true);
  addContent({ title: "Invented protected note", text: protectedText, neverQuote: true, kind: "note", source: "fictional-note" });
  await capture(board.id, { snapshot: { views: [{
    headline: "Consultant in Old Creek, pay floor 137", location: "Old Creek", availability: "Unavailable",
  }] } });

  vi.spyOn(envStore, "resolveLlmCredential").mockReturnValue({ kind: "claude-code-harness" });
  const model = vi.spyOn(llmClient, "generateHarnessObject").mockResolvedValueOnce({ choices: [0] }).mockRejectedValueOnce(new Error("offline"));
  const result = await runAudit();
  expect(result.wordingStatus).toBe("available");
  expect(result.suggestions.map(({ proposedText, origin }) => ({ proposedText, origin }))).toEqual([
    { proposedText: "20 hours per week", origin: "rule" },
    { proposedText: "Available for 20 hours per week", origin: "model" },
  ]);
  expect(model).toHaveBeenCalledTimes(1);
  const prompt = model.mock.calls[0]?.[1];
  expect(prompt).toEqual(expect.any(String));
  expect(prompt).not.toMatch(/137|Blue Quarry|Old Creek|Internal context/);
  const failed = await runAudit();
  expect(failed.wordingStatus).toBe("unavailable");
  expect(failed.findings).toEqual(result.findings);
  expect(failed.suggestions).toEqual(result.suggestions.filter(({ origin }) => origin === "rule"));

  // A caller that only reads the findings (board care) skips the model (#751).
  const quiet = await auditProfiles({ wording: false });
  expect(quiet.wordingStatus).toBe("skipped");
  expect(quiet.findings).toEqual(result.findings);
  expect(model).toHaveBeenCalledTimes(2);
});
