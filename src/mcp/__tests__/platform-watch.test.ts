import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import { parseHTML } from "linkedom";
import { beforeEach, expect, it, vi } from "vitest";
import { resolveLlmCredential } from "../../lib/config/env-store.js";
import { generateHarnessObject } from "../../lib/config/llm-client.js";
import { saveConfig } from "../../lib/config/save.js";
import { callTool, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

vi.mock("../../lib/config/env-store.js", async (original) => ({
  ...await original<typeof import("../../lib/config/env-store.js")>(),
  resolveLlmCredential: vi.fn(),
}));
vi.mock("../../lib/config/llm-client.js", async (original) => ({
  ...await original<typeof import("../../lib/config/llm-client.js")>(),
  generateHarnessObject: vi.fn(),
}));
useIsolatedGigradarHome();

const accountId = "juniper-casey";
const account = { id: accountId, platform: "juniper", programs: [{ name: "Manual program", joined: "2026-10" }] };
const otherAccount = { id: "juniper-robin", platform: "juniper" };
const url = "https://juniper-board.example/programs";
const first = "2026-12-01T00:00:00Z";
const second = "2026-12-08T00:00:00Z";
const fixture = (name: string) => readFileSync(new URL(`./fixtures/platform-watch/${name}.html`, import.meta.url), "utf8");

beforeEach(() => {
  expect(saveConfig(validConfigDoc({ accounts: [account, otherAccount] })).ok).toBe(true);
  vi.mocked(resolveLlmCredential).mockReturnValue(undefined);
});

it("imports saved HTML and browser items, then reports dated program, navigation and state changes", async () => {
  const baseline = { accountId, kind: "program", url, takenAt: first, html: fixture("week-one") };
  expect(parseJsonResult(await callTool("import_platform_capture", baseline))).toMatchObject({ changes: [] });
  const plan = parseJsonResult(await callTool("get_platform_watch_plan", { accountId, page: { kind: "program", url } })) as { extractorScript: string };
  const script = transformSync(`const items = ${plan.extractorScript}; items;`, { keepNames: true }).code;
  const items: unknown = runInNewContext(script, { document: parseHTML(fixture("week-two")).document, URL });
  const input = { accountId, kind: "program", url, takenAt: second, items };
  const result = parseJsonResult(await callTool("import_platform_capture", input));
  expect(result).toMatchObject({
    takenAt: "2026-12-08T00:00:00.000Z",
    changes: [
      { description: "New section: Perks", item: { url: "https://juniper-board.example/perks" } },
      {
        description: "Founding alerts changed dates, terms.",
        previous: { dates: "January 5", terms: "Weekly roundups" },
        item: { dates: "January 12", terms: "Real-time alerts" },
      },
      { description: "New program: Juniper community" },
    ],
  });
  expect(parseJsonResult(await callTool("import_platform_capture", input))).toEqual(result);
  expect(parseJsonResult(await callTool("list_platform_captures", { accountId }))).toMatchObject({
    captures: [{ takenAt: "2026-12-08T00:00:00.000Z" }, { takenAt: "2026-12-01T00:00:00.000Z" }],
    programStates: [
      { name: "Founding alerts", state: "Waitlist joined" },
      { name: "Juniper community", state: "Intro scheduled · 25 points · Trailblazer badge" },
    ],
  });
  expect(parseJsonResult(await callTool("list_platform_captures", { accountId: otherAccount.id }))).toEqual({ captures: [], programStates: [] });
  expect(parseJsonResult(await callTool("list_accounts", { detail: true }))).toMatchObject({
    accounts: [account, otherAccount],
    programStates: [{ accountId, programs: [expect.any(Object), expect.any(Object)] }, { accountId: otherAccount.id, programs: [] }],
  });
  expect(parseJsonResult(await callTool("list_accounts", { id: accountId }))).toMatchObject({
    account,
    programs: [expect.any(Object), expect.any(Object)],
  });
});

it.each([["notifications", "notification"], ["changelog", "announcement"]])(
  "baselines and records new %s entries",
  async (kind, itemKind) => {
    const page = { accountId, kind, url: `https://juniper-board.example/${kind}` };
    parseJsonResult(await callTool("import_platform_capture", { ...page, takenAt: first, items: [] }));
    const result = parseJsonResult(await callTool("import_platform_capture", { ...page, takenAt: second, html: fixture("updates") }));
    expect(result).toMatchObject({
      changes: [{ item: { kind: itemKind, title: "Community introductions launch", dates: "2027-01-03", url: "https://juniper-board.example/updates/community" } }],
    });
  },
);

it("adds and persists advice with a configured model and keeps descriptions on model failure", async () => {
  vi.mocked(resolveLlmCredential).mockReturnValue({ kind: "claude-code-harness" });
  vi.mocked(generateHarnessObject)
    .mockResolvedValueOnce({ suggestions: [{ relevance: "Meet engineering peers.", action: "Check who is eligible for intros." }] })
    .mockRejectedValueOnce(new Error("Fake model is offline"));
  const page = { accountId, kind: "program", url };
  parseJsonResult(await callTool("import_platform_capture", { ...page, takenAt: first, items: [] }));

  const items = [{ kind: "program", title: "Peer introductions", state: "Private member state" }];
  expect(parseJsonResult(await callTool("import_platform_capture", { ...page, takenAt: second, items }))).toMatchObject({
    changes: [{ description: "New program: Peer introductions", suggestion: { action: "Check who is eligible for intros." } }],
  });
  expect(vi.mocked(generateHarnessObject).mock.calls[0]?.[1]).toContain("Fractional CTO");
  expect(vi.mocked(generateHarnessObject).mock.calls[0]?.[1]).not.toContain("Private member state");
  expect(parseJsonResult(await callTool("list_platform_captures", { accountId, limit: 1 }))).toMatchObject({
    captures: [{ changes: [{ suggestion: { relevance: "Meet engineering peers." } }] }],
  });

  expect(parseJsonResult(await callTool("import_platform_capture", {
    ...page, takenAt: "2026-12-15T00:00:00Z", items: [...items, { kind: "program", title: "New workshops" }],
  }))).toMatchObject({ suggestionStatus: "unavailable", changes: [{ description: "New program: New workshops" }] });
});
