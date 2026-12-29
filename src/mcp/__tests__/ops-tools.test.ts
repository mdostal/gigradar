import { beforeEach, describe, expect, it, vi } from "vitest";

// runRadar(), the reconcilers and the credential lookup are mocked: these
// tests pin what the MCP tools do around them (which config they read,
// what they persist, what they return), with no network.
const mocks = vi.hoisted(() => ({
  credential: { value: undefined as undefined | { kind: "api-key"; provider: "anthropic"; value: string } },
  runRadar: vi.fn(),
  keepAliveSession: vi.fn(),
  fetchGoFractional: vi.fn(),
  fetchWellfound: vi.fn(),
}));

vi.mock("../../lib/config/env-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/config/env-store.js")>()),
  resolveLlmCredential: () => mocks.credential.value,
}));
vi.mock("../../lib/apply/runner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/apply/runner.js")>()),
  runRadar: mocks.runRadar,
}));
vi.mock("../../lib/auth/session-keepalive.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/auth/session-keepalive.js")>()),
  keepAliveSession: mocks.keepAliveSession,
}));
// The trackers' own fetch is the only thing replaced: the registry, the
// shared reconciler and the store are real.
vi.mock("../../lib/trackers/gofractional.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/trackers/gofractional.js")>();
  return { ...actual, gofractionalTracker: { ...actual.gofractionalTracker, fetchApplications: mocks.fetchGoFractional } };
});
vi.mock("../../lib/trackers/wellfound.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/trackers/wellfound.js")>();
  return { ...actual, wellfoundTracker: { ...actual.wellfoundTracker, fetchApplications: mocks.fetchWellfound } };
});

import { saveConfig } from "../../lib/config/save.js";
import { listIssues, raiseIssue } from "../../lib/notify/issues.js";
import { customLlmSource } from "../../lib/sources/custom-llm-source.js";
import { readRecipe, writeRecipe } from "../../lib/sources/custom-source-recipe.js";
import { ensureGig, getLastScanCycle, listApplicationLedger, listGigs } from "../../lib/store/index.js";
import { registerTracker } from "../../lib/trackers/tracker.js";
import { MISSING_API_KEY_ERROR } from "../tools/drafts.js";
import { callTool, expectToolError, parseJsonResult, useIsolatedGigradarHome, validConfigDoc, writeHandEditedConfig } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const SOURCES = [
  { id: "braintrust", enabled: true, settings: {} },
  { id: "gofractional", enabled: false, settings: {} },
  { id: "my-board", enabled: true, kind: "custom-llm", settings: { url: "https://jobs.example.com", hint: "roles" } },
];

beforeEach(() => {
  mocks.credential.value = undefined;
  mocks.runRadar.mockReset();
  mocks.keepAliveSession.mockReset();
  mocks.fetchGoFractional.mockReset();
  mocks.fetchWellfound.mockReset();
});

describe("run_scan", () => {
  it("runs the radar on the resolved config, records the scan cycle and returns counts", async () => {
    saveConfig(validConfigDoc({ sources: SOURCES }));
    mocks.runRadar.mockResolvedValue({ results: [], passed: [{}, {}], errors: [{ sourceId: "braintrust", message: "boom" }], newlyInsertedKeys: ["braintrust:1"] });
    const result = parseJsonResult(await callTool("run_scan")) as { passedCount: number; newCount: number; errors: unknown[] };
    expect(result).toEqual({ passedCount: 2, newCount: 1, errors: [{ sourceId: "braintrust", message: "boom" }] });
    expect(mocks.runRadar.mock.calls[0]?.[0].sources.map((s: { id: string }) => s.id)).toEqual(["braintrust", "gofractional", "my-board"]);
    expect(getLastScanCycle()).toMatchObject({ sourcesTotal: 2, incompleteSourceIds: ["braintrust"] });
  });

  it("refreshes Portunus-backed saved sessions after the scan and reports the ones that failed (PANT-1845)", async () => {
    saveConfig(validConfigDoc({
      sources: [
        { id: "gofractional", enabled: true, settings: { sessionBackend: "portunus" } },
        { id: "ateam", enabled: true, settings: { sessionBackend: "portunus" } },
        // Its scan failed, so its session is not refreshed.
        { id: "wellfound", enabled: true, settings: { sessionBackend: "portunus" } },
      ],
    }));
    mocks.runRadar.mockResolvedValue({ results: [], passed: [], errors: [{ sourceId: "wellfound", message: "needs login" }], newlyInsertedKeys: [] });
    mocks.keepAliveSession.mockImplementation(async (target: { sourceId: string }) => {
      if (target.sourceId === "ateam") throw new Error("sign in again");
    });

    const result = parseJsonResult(await callTool("run_scan")) as { sessionRefreshFailures?: string[] };

    expect(mocks.keepAliveSession.mock.calls.map(([target, source]) => [target.sourceId, source.id])).toEqual([
      ["gofractional", "gofractional"],
      ["ateam", "ateam"],
    ]);
    // Source ids only: the refresh error text is not returned.
    expect(result.sessionRefreshFailures).toEqual(["ateam"]);
    expect(JSON.stringify(result)).not.toContain("sign in again");
  });

  it("does not refresh a session that is disabled or not Portunus-backed, and omits sessionRefreshFailures when none failed", async () => {
    saveConfig(validConfigDoc({
      sources: [
        { id: "gofractional", enabled: false, settings: { sessionBackend: "portunus" } },
        { id: "ateam", enabled: true, settings: {} },
        { id: "wellfound", enabled: true, settings: { sessionBackend: "portunus" } },
      ],
    }));
    mocks.runRadar.mockResolvedValue({ results: [], passed: [], errors: [], newlyInsertedKeys: [] });
    mocks.keepAliveSession.mockResolvedValue(undefined);

    const result = parseJsonResult(await callTool("run_scan")) as Record<string, unknown>;

    expect(mocks.keepAliveSession.mock.calls.map(([target]) => target.sourceId)).toEqual(["wellfound"]);
    expect(result).not.toHaveProperty("sessionRefreshFailures");
  });

  it("is a clean tool error with no config", async () => {
    expectToolError(await callTool("run_scan"));
    expect(mocks.runRadar).not.toHaveBeenCalled();
  });
});

describe("reconcile_statuses", () => {
  it("runs any registered tracker with its configured source and returns what the shared reconciler did", async () => {
    saveConfig(validConfigDoc({ sources: SOURCES }));
    mocks.fetchGoFractional.mockResolvedValue([{ company: "Northwind Robotics", title: "Fractional CTO", stageLabel: "Passed" }]);
    const result = parseJsonResult(await callTool("reconcile_statuses", { sourceId: "gofractional" })) as {
      trackerId: string;
      found: { gigKey: string; stage: string }[];
    };
    expect(result.trackerId).toBe("gofractional");
    expect(result.found).toMatchObject([{ gigKey: "gofractional:applied-northwind-robotics-fractional-cto", stage: "rejected" }]);
    expect(mocks.fetchGoFractional).toHaveBeenCalledWith(expect.objectContaining({ id: "gofractional" }));
    expect(listApplicationLedger()).toMatchObject([{ stage: "rejected", channel: "tracker:gofractional" }]);
  });

  it("takes a tracker registered from outside the core", async () => {
    saveConfig(validConfigDoc({ sources: SOURCES }));
    registerTracker({
      id: "my-board-tracker",
      sourceId: "my-board",
      label: "My Board",
      auth: "none",
      listUrl: "https://board.example.com/applications",
      labels: { open: { stage: "applied" } },
      fetchApplications: async () => [{ company: "Lakeshore Analytics", title: "VP Engineering", stageLabel: "Open", jobId: "77" }],
    });
    const result = parseJsonResult(await callTool("reconcile_statuses", { sourceId: "my-board-tracker" })) as { found: { gigKey: string }[] };
    expect(result.found.map((f) => f.gigKey)).toEqual(["my-board-tracker:77"]);
  });

  it("errors for a tracker whose source is not configured, and for an id that is no tracker", async () => {
    saveConfig(validConfigDoc({ sources: SOURCES }));
    expect(expectToolError(await callTool("reconcile_statuses", { sourceId: "wellfound" }))).toContain('no "wellfound" source configured');
    expect(expectToolError(await callTool("reconcile_statuses", { sourceId: "braintrust" }))).toContain("import_tracker_rows");
    expect(expectToolError(await callTool("reconcile_statuses", { sourceId: "unknown-board" }))).toContain('no status tracker "unknown-board"');
    expect(mocks.fetchWellfound).not.toHaveBeenCalled();
  });
});

describe("import_tracker_rows and list_trackers", () => {
  const ROW = { company: "Acme Robotics", title: "Founding CTO", stageLabel: "Expired", applicationUrl: "https://wellfound.com/jobs/applications/archived/700100200-4100200" };

  it("reconciles rows another browser read, with no config and no fetch", async () => {
    const result = parseJsonResult(await callTool("import_tracker_rows", { trackerId: "wellfound", rows: [ROW], takenAt: "2026-11-15T10:00:00Z" })) as {
      trackerId: string;
      rows: number;
      found: { gigKey: string; stage: string }[];
    };
    expect(result).toMatchObject({ trackerId: "wellfound", rows: 1, found: [{ gigKey: "wellfound:4100200", stage: "expired" }] });
    expect(listApplicationLedger()).toMatchObject([{ stage: "expired", channel: "tracker:wellfound", stageUpdatedAt: "2026-11-15T10:00:00.000Z" }]);
    expect(mocks.fetchWellfound).not.toHaveBeenCalled();

    const again = parseJsonResult(await callTool("import_tracker_rows", { trackerId: "wellfound", rows: [ROW] })) as { found: unknown[]; current: unknown[] };
    expect([again.found.length, again.current.length]).toEqual([0, 1]);
  });

  it.each([
    { id: "ateam", url: "https://platform.a.team/mission/0123456789abcdef01234567", key: "0123456789abcdef01234567", label: "Not selected", stage: "rejected" },
    { id: "braintrust", url: "https://app.usebraintrust.com/jobs/1000000207/", key: "1000000207", label: "Interview", stage: "interview" },
  ])("imports $id rows using the board's job ID and stage map", async ({ id, url, key, label, stage }) => {
    const rows = [
      { company: "Alder Test Labs", title: "Platform Lead", stageLabel: label, jobUrl: url },
      { company: "Birch Test Labs", title: "Systems Lead", stageLabel: "Client queue" },
    ];
    const result = parseJsonResult(await callTool("import_tracker_rows", { trackerId: id, rows }));
    expect(result).toMatchObject({
      trackerId: id,
      found: expect.arrayContaining([expect.objectContaining({ gigKey: `${id}:${key}`, stage, gigCreated: true })]),
      unknownLabels: [{ label: "Client queue", title: "Systems Lead" }],
    });
    expect(parseJsonResult(await callTool("list_trackers"))).toEqual(expect.arrayContaining([
      expect.objectContaining({ id, canFetch: false, extractorScript: expect.any(String), lastRun: expect.objectContaining({ outcome: "ok" }) }),
    ]));
  });

  it("advertises the messaging extractor and reconciles its rows without exporting previews", async () => {
    const trackerId = "linkedin";
    expect(parseJsonResult(await callTool("list_trackers"))).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: trackerId, threads: { pageUrls: [expect.stringContaining("/messaging")], extractorScript: expect.any(String) } }),
    ]));
    const thread = {
      id: "abc", counterpart: "Taylor Gray", company: "Cedar Systems", direction: "inbound",
      url: "https://www.linkedin.com/messaging/thread/abc/", lastMessageAt: "2026-12-01T09:00:00Z",
      excerpt: "Invented confidential preview",
    };
    const result = parseJsonResult(await callTool("import_tracker_rows", { trackerId, threadRows: [thread] }));
    expect(result).toEqual({ trackerId, threadsSynced: 1 });
    expect(expectToolError(await callTool("import_tracker_rows", { trackerId, rows: [], threadRows: [thread] })))
      .toContain("separate calls");
  });

  it("takes a saved page instead of rows", async () => {
    const html = '<table><tbody><tr><td><span class="line-clamp-1">Northwind Robotics</span></td><td><div>Fractional CTO</div></td><td></td><td>Passed</td><td>1 month ago</td></tr></tbody></table>';
    const result = parseJsonResult(await callTool("import_tracker_rows", { trackerId: "gofractional", html })) as { found: { stage: string }[] };
    expect(result.found).toMatchObject([{ stage: "rejected" }]);
  });

  it("errors on both or neither input, an unknown tracker, a page with no rows and a malformed row", async () => {
    expect(expectToolError(await callTool("import_tracker_rows", { trackerId: "wellfound" }))).toContain("either rows or html");
    expect(expectToolError(await callTool("import_tracker_rows", { trackerId: "wellfound", rows: [], html: "<p>x</p>" }))).toContain("either rows or html");
    expect(expectToolError(await callTool("import_tracker_rows", { trackerId: "nope", rows: [] }))).toContain('no status tracker "nope"');
    expect(expectToolError(await callTool("import_tracker_rows", { trackerId: "wellfound", html: "<p>Log in</p>" }))).toContain("no application rows found");
    expectToolError(await callTool("import_tracker_rows", { trackerId: "wellfound", rows: [{ ...ROW, applicationUrl: "nope" }] }));
    expect(listApplicationLedger()).toEqual([]);
  });

  it("exposes ambiguity, merge and reversal through the tools", async () => {
    const keys = ["first", "mirror"].map((sourceId) => ensureGig({
      sourceId, externalId: "invented", title: ROW.title, company: ROW.company, url: `https://${sourceId}.example.test/job`,
    }).key);
    const imported = parseJsonResult(await callTool("import_tracker_rows", { trackerId: "wellfound", rows: [ROW] }));
    expect(imported).toMatchObject({ unmatched: [{ reason: "ambiguous", candidateGigKeys: keys }] });
    const trackers = parseJsonResult(await callTool("list_trackers"));
    expect(trackers).toContainEqual(expect.objectContaining({
      id: "wellfound",
      lastRun: expect.objectContaining({ summary: expect.objectContaining({ ambiguous: [keys] }) }),
    }));
    const merged = parseJsonResult(await callTool("merge_gigs", { keepKey: keys[0], duplicateKey: keys[1] })) as { id: number };
    expect(listGigs()).toMatchObject([{ key: keys[0] }]);
    expect(parseJsonResult(await callTool("undo_gig_merge", merged))).toEqual(merged);
    expect(listGigs()).toHaveLength(2);
  });

  it("reports a partial import and preserves the previous last successful run", async () => {
    await callTool("import_tracker_rows", { trackerId: "wellfound", rows: [], takenAt: "2026-11-14T10:00:00Z" });
    const result = parseJsonResult(await callTool("import_tracker_rows", { trackerId: "wellfound", rows: [ROW], reportedRows: 2 }));
    expect(result).toMatchObject({ outcome: "partial", rows: 1, reportedRows: 2 });
    expect(listApplicationLedger()).toEqual([]);
    expect(parseJsonResult(await callTool("list_trackers"))).toContainEqual(expect.objectContaining({
      id: "wellfound",
      lastOkAt: "2026-11-14T10:00:00.000Z",
      lastRun: expect.objectContaining({ outcome: "partial", summary: expect.objectContaining({ rows: 1, reportedRows: 2 }) }),
    }));
  });

  it("lists each tracker with its pages, its page-side extractor and its last run", async () => {
    await callTool("import_tracker_rows", { trackerId: "wellfound", rows: [ROW], takenAt: "2026-11-15T10:00:00Z" });
    const trackers = parseJsonResult(await callTool("list_trackers")) as {
      id: string;
      pageUrls: string[];
      canFetch: boolean;
      extractorScript: string | null;
      lastRun: { ranAt: string; outcome: string; summary: { rows: number } } | null;
    }[];
    const wellfound = trackers.find((t) => t.id === "wellfound")!;
    expect(wellfound.pageUrls).toEqual(["https://wellfound.com/jobs/applications", "https://wellfound.com/jobs/applications/archived"]);
    expect(wellfound.canFetch).toBe(true);
    expect(wellfound.extractorScript).toMatch(/\(document\)$/);
    expect(wellfound.lastRun).toMatchObject({ ranAt: "2026-11-15T10:00:00.000Z", outcome: "ok", summary: { rows: 1 } });
    expect(trackers.find((t) => t.id === "gofractional")).toMatchObject({ pageUrls: ["https://app.gofractional.com/work"], lastRun: null });
  });
});

describe("retry_source", () => {
  it("re-fetches only that source (enabled even if off) and resolves its issues on success", async () => {
    saveConfig(validConfigDoc({ sources: SOURCES }));
    await raiseIssue({ severity: "error", source: "runRadar:gofractional", title: "Source fetch failed", message: "x", context: { sourceId: "gofractional" } });
    mocks.runRadar.mockResolvedValue({ results: [{}, {}, {}], passed: [], errors: [], newlyInsertedKeys: [] });
    const result = parseJsonResult(await callTool("retry_source", { sourceId: "gofractional" })) as { foundCount: number; resolvedIssues: number };
    expect(result).toEqual({ ok: true, foundCount: 3, resolvedIssues: 1 });
    expect(mocks.runRadar.mock.calls[0]?.[0].sources).toEqual([expect.objectContaining({ id: "gofractional", enabled: true })]);
    // The matching rules judge stored gigs of every source.
    expect(mocks.runRadar.mock.calls[0]?.[2].fullConfig.sources.map((s: { id: string }) => s.id)).toEqual(SOURCES.map((s) => s.id));
    expect(listIssues({ open: true })).toEqual([]);
  });

  it("surfaces the source's own error and keeps its issues open", async () => {
    saveConfig(validConfigDoc({ sources: SOURCES }));
    await raiseIssue({ severity: "error", source: "runRadar:braintrust", title: "Source fetch failed", message: "x", context: { sourceId: "braintrust" } });
    mocks.runRadar.mockResolvedValue({ results: [], passed: [], errors: [{ sourceId: "braintrust", message: "403 from braintrust" }], newlyInsertedKeys: [] });
    expect(expectToolError(await callTool("retry_source", { sourceId: "braintrust" }))).toContain("403 from braintrust");
    expect(listIssues({ open: true })).toHaveLength(1);
    expect(expectToolError(await callTool("retry_source", { sourceId: "nope" }))).toContain('no source configured with id "nope"');
  });
});

describe("test_custom_source", () => {
  it("fetches once with a throwaway config and persists nothing", async () => {
    saveConfig(validConfigDoc({ sources: SOURCES }));
    mocks.credential.value = { kind: "api-key", provider: "anthropic", value: "sk-test" };
    const fetchSpy = vi.spyOn(customLlmSource, "fetch").mockResolvedValue(
      Array.from({ length: 7 }, (_, i) => ({ sourceId: "x", externalId: String(i), title: `Role ${i}`, url: "https://x" })),
    );
    const result = parseJsonResult(await callTool("test_custom_source", { url: "https://jobs.example.com/list", hint: "the table" })) as {
      count: number;
      titles: string[];
    };
    expect(result.count).toBe(7);
    expect(result.titles).toHaveLength(5);
    expect(fetchSpy.mock.calls[0]?.[0]).toMatchObject({ kind: "custom-llm", settings: { url: "https://jobs.example.com/list", hint: "the table" } });
    expect(mocks.runRadar).not.toHaveBeenCalled();
  });

  it("re-derives on every test: drops a recipe left by an earlier test before fetching, and its own after", async () => {
    mocks.credential.value = { kind: "api-key", provider: "anthropic", value: "sk-test" };
    writeRecipe("mcp-test-custom-source", { listItemSelector: ".old", titleSelector: "h3", urlSelector: "a", derivedAt: "2026-01-01T00:00:00.000Z" });
    let cachedDuringFetch: unknown = "unset";
    vi.spyOn(customLlmSource, "fetch").mockImplementation(async (cfg) => {
      cachedDuringFetch = readRecipe(cfg.id);
      writeRecipe(cfg.id, { listItemSelector: ".new", titleSelector: "h3", urlSelector: "a", derivedAt: "2026-01-02T00:00:00.000Z" });
      return [];
    });
    parseJsonResult(await callTool("test_custom_source", { url: "https://jobs.example.com/list", hint: "another hint" }));
    expect(cachedDuringFetch).toBeUndefined();
    expect(readRecipe("mcp-test-custom-source")).toBeUndefined();
  });

  it("refuses without an LLM key and rejects a non-URL", async () => {
    expect(expectToolError(await callTool("test_custom_source", { url: "https://jobs.example.com" }))).toContain(MISSING_API_KEY_ERROR);
    expectToolError(await callTool("test_custom_source", { url: "not a url" }));
  });
});

describe("issues", () => {
  it("lists open issues by default and resolves one by id", async () => {
    const id = await raiseIssue({ severity: "warning", source: "test", title: "Needs human verification", message: "m", context: { sourceId: "braintrust" } });
    const open = parseJsonResult(await callTool("list_issues")) as { issues: { id: string }[]; total: number; nextCursor: string | null };
    expect(open.issues.map((i) => i.id)).toEqual([id]);
    expect(open.total).toBe(1);
    expect(open.nextCursor).toBeNull();

    expect(parseJsonResult(await callTool("resolve_issue", { id }))).toEqual({ id, resolved: true });
    expect(parseJsonResult(await callTool("list_issues"))).toEqual({ issues: [], total: 0, nextCursor: null });
    expect((parseJsonResult(await callTool("list_issues", { open: false })) as { issues: unknown[] }).issues).toHaveLength(1);
    expectToolError(await callTool("resolve_issue", { id: "missing" }));
  });
});

describe("list_sources and get_source_health", () => {
  it("list_sources returns id/label/enabled/kind and the raw settings, never a pasted secret", async () => {
    saveConfig(validConfigDoc({ sources: SOURCES }));
    const sources = parseJsonResult(await callTool("list_sources")) as { id: string; enabled: boolean; kind: string | null; settings: Record<string, unknown> }[];
    expect(sources.map((s) => [s.id, s.enabled, s.kind])).toEqual([
      ["braintrust", true, null],
      ["gofractional", false, null],
      ["my-board", true, "custom-llm"],
    ]);
    expect(sources[2]?.settings).toEqual({ url: "https://jobs.example.com", hint: "roles" });

    writeHandEditedConfig(validConfigDoc({ sources: [{ id: "x", enabled: true, settings: { token: "env:X_TOKEN", apiKey: "sk-live-pasted" } }] }));
    const result = await callTool("list_sources");
    expect((parseJsonResult(result) as { settings: unknown }[])[0]?.settings).toEqual({ token: "env:X_TOKEN", apiKey: "[redacted]" });
    expect(JSON.stringify(result)).not.toContain("sk-live-pasted");
  });

  it("get_source_health reports session readiness and open issues per source", async () => {
    saveConfig(validConfigDoc({ sources: SOURCES }));
    await raiseIssue({ severity: "error", source: "runRadar:braintrust", title: "Source fetch failed", message: "x", context: { sourceId: "braintrust" } });
    const health = parseJsonResult(await callTool("get_source_health")) as {
      sources: { id: string; session: string; openIssues: number }[];
      lastScanCycle: unknown;
    };
    const byId = Object.fromEntries(health.sources.map((s) => [s.id, s]));
    expect(byId.braintrust?.openIssues).toBe(1);
    expect(byId["my-board"]?.session).toBe("no-login-needed");
    expect(["connected", "needs-login", "no-login-needed"]).toContain(byId.gofractional?.session);
    expect(health.lastScanCycle).toBeNull();
  });
});
