import { beforeEach, describe, expect, it, vi } from "vitest";

// runRadar(), the reconcilers and the credential lookup are mocked: these
// tests pin what the MCP tools do around them (which config they read,
// what they persist, what they return), with no network.
const mocks = vi.hoisted(() => ({
  credential: { value: undefined as undefined | { kind: "api-key"; provider: "anthropic"; value: string } },
  runRadar: vi.fn(),
  reconcileGoFractional: vi.fn(),
  reconcileWellfound: vi.fn(),
  keepAliveSession: vi.fn(),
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
vi.mock("../../lib/sources/gofractional-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/sources/gofractional-status.js")>()),
  reconcileGoFractionalStatuses: mocks.reconcileGoFractional,
}));
vi.mock("../../lib/sources/wellfound-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/sources/wellfound-status.js")>()),
  reconcileWellfoundStatuses: mocks.reconcileWellfound,
}));

import { saveConfig } from "../../lib/config/save.js";
import { listIssues, raiseIssue } from "../../lib/notify/issues.js";
import { customLlmSource } from "../../lib/sources/custom-llm-source.js";
import { getLastScanCycle } from "../../lib/store/index.js";
import { MISSING_API_KEY_ERROR } from "../tools/drafts.js";
import { callTool, expectToolError, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const SOURCES = [
  { id: "braintrust", enabled: true, settings: {} },
  { id: "gofractional", enabled: false, settings: {} },
  { id: "my-board", enabled: true, kind: "custom-llm", settings: { url: "https://jobs.example.com", hint: "roles" } },
];

beforeEach(() => {
  mocks.credential.value = undefined;
  mocks.runRadar.mockReset();
  mocks.reconcileGoFractional.mockReset();
  mocks.reconcileWellfound.mockReset();
  mocks.keepAliveSession.mockReset();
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
  it("calls the source's reconciler with its configured source", async () => {
    saveConfig(validConfigDoc({ sources: SOURCES }));
    mocks.reconcileGoFractional.mockResolvedValue({ updated: [{ key: "gofractional:1" }], alreadyCurrent: [], backfilled: [], noMatch: [], ambiguous: [], unknownStatusLabel: [] });
    const result = parseJsonResult(await callTool("reconcile_statuses", { sourceId: "gofractional" })) as { updated: unknown[] };
    expect(result.updated).toHaveLength(1);
    expect(mocks.reconcileGoFractional).toHaveBeenCalledWith(expect.objectContaining({ id: "gofractional" }));
  });

  it("errors when the source isn't configured, and rejects other source ids", async () => {
    saveConfig(validConfigDoc({ sources: SOURCES }));
    expect(expectToolError(await callTool("reconcile_statuses", { sourceId: "wellfound" }))).toContain('no "wellfound" source configured');
    expectToolError(await callTool("reconcile_statuses", { sourceId: "braintrust" }));
    expect(mocks.reconcileWellfound).not.toHaveBeenCalled();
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

  it("refuses without an LLM key and rejects a non-URL", async () => {
    expect(expectToolError(await callTool("test_custom_source", { url: "https://jobs.example.com" }))).toContain(MISSING_API_KEY_ERROR);
    expectToolError(await callTool("test_custom_source", { url: "not a url" }));
  });
});

describe("issues", () => {
  it("lists open issues by default and resolves one by id", async () => {
    const id = await raiseIssue({ severity: "warning", source: "test", title: "Needs human verification", message: "m", context: { sourceId: "braintrust" } });
    const open = parseJsonResult(await callTool("list_issues")) as { id: string }[];
    expect(open.map((i) => i.id)).toEqual([id]);

    expect(parseJsonResult(await callTool("resolve_issue", { id }))).toEqual({ id, resolved: true });
    expect(parseJsonResult(await callTool("list_issues"))).toEqual([]);
    expect(parseJsonResult(await callTool("list_issues", { open: false }))).toHaveLength(1);
    expectToolError(await callTool("resolve_issue", { id: "missing" }));
  });
});

describe("list_sources and get_source_health", () => {
  it("list_sources returns id/label/enabled/kind and never settings", async () => {
    saveConfig(validConfigDoc({ sources: SOURCES }));
    const result = await callTool("list_sources");
    const sources = parseJsonResult(result) as { id: string; label: string; enabled: boolean; kind: string | null }[];
    expect(sources.map((s) => [s.id, s.enabled, s.kind])).toEqual([
      ["braintrust", true, null],
      ["gofractional", false, null],
      ["my-board", true, "custom-llm"],
    ]);
    expect(JSON.stringify(result)).not.toContain("jobs.example.com");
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
