// PANT-3099: the optional error-issue webhook. No test calls the network:
// fetch is always a stub.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConfigSchema } from "../../config/schema.js";
import { closeDb, getDb } from "../../store/db.js";
import { listIssues, raiseIssue } from "../issues.js";
import { sendIssueWebhook } from "../webhook.js";
import { callTool, useIsolatedGigradarHome, validConfigDoc, writeHandEditedConfig } from "../../../mcp/__tests__/mcp-test-helpers.js";

useIsolatedGigradarHome();

const SENTINEL = "https://sentinel-host.invalid/hook/s3cr3t-path-token";
const VAR = "GIGRADAR_TEST_WEBHOOK_URL";

let tmpDir: string;
let db: DatabaseSync;
let fetchMock: ReturnType<typeof vi.fn>;
const logged: string[] = [];

function capture(...args: unknown[]) {
  logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === "string" ? a : JSON.stringify(a))).join(" "));
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-webhook-test-"));
  db = getDb({ path: path.join(tmpDir, "gigs.db") });
  writeHandEditedConfig(validConfigDoc({ notify: { webhookUrl: `env:${VAR}` } }));
  vi.stubEnv(VAR, SENTINEL);
  fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetchMock);
  logged.length = 0;
  for (const level of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, level).mockImplementation(capture);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const errorIssue = { severity: "error" as const, source: "apply", title: "Application stuck", message: "gig acme:1 needs a sign-in", context: { kind: "stuck-application", gigKey: "acme:1" } };

describe("notify.webhookUrl schema", () => {
  it("refuses a raw URL and accepts an env: reference", () => {
    const raw = ConfigSchema.safeParse(validConfigDoc({ notify: { webhookUrl: "https://hooks.example.com/x" } }));
    expect(raw.success).toBe(false);
    expect(JSON.stringify(raw.error?.issues)).toContain("Store a reference such as env:GIGRADAR_WEBHOOK_URL, never the URL");
    expect(ConfigSchema.safeParse(validConfigDoc({ notify: { webhookUrl: "env:GIGRADAR_WEBHOOK_URL" } })).success).toBe(true);
    expect(ConfigSchema.safeParse(validConfigDoc({ notify: {} })).success).toBe(true);
  });
});

describe("raiseIssue -> webhook", () => {
  it("POSTs once for a new error issue with a body of exactly {title, kind}", async () => {
    await raiseIssue(errorIssue, { db });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(SENTINEL);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ title: "Application stuck", kind: "stuck-application" });
  });

  it("sends kind null when the issue has no context kind", async () => {
    await raiseIssue({ severity: "error", source: "s", title: "T", message: "m" }, { db });
    expect(JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string)).toEqual({ title: "T", kind: null });
  });

  it("does not POST for a deduped repeat or a warning issue", async () => {
    await raiseIssue(errorIssue, { db });
    await raiseIssue(errorIssue, { db });
    await raiseIssue({ ...errorIssue, severity: "warning", title: "Other" }, { db });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("still fires with GIGRADAR_DISABLE_NOTIFICATIONS=1", async () => {
    vi.stubEnv("GIGRADAR_DISABLE_NOTIFICATIONS", "1");
    await raiseIssue(errorIssue, { db });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a rejected POST leaves raiseIssue returning the id, with one URL-free log line", async () => {
    fetchMock.mockRejectedValue(new TypeError(`fetch failed for ${SENTINEL}`));
    const id = await raiseIssue(errorIssue, { db });
    expect(listIssues({}, { db })[0]?.id).toBe(id);
    expect(logged).toEqual(["gigradar notify: webhook POST failed (status none)"]);
  });

  it("a non-2xx POST logs only the status", async () => {
    fetchMock.mockResolvedValue(new Response("nope", { status: 500 }));
    await raiseIssue(errorIssue, { db });
    expect(logged).toEqual(["gigradar notify: webhook POST failed (status 500)"]);
  });

  it("a slow POST is aborted at the timeout and never throws", async () => {
    const slow = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    const started = Date.now();
    await expect(sendIssueWebhook({ title: "T", kind: null }, { reference: `env:${VAR}`, fetch: slow as unknown as typeof fetch, timeoutMs: 50 })).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(slow).toHaveBeenCalledTimes(1);
    expect(logged).toEqual(["gigradar notify: webhook POST failed (status none)"]);
  });

  it("an unset env var skips the POST silently", async () => {
    vi.stubEnv(VAR, undefined);
    const id = await raiseIssue(errorIssue, { db });
    expect(id).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logged).toEqual([]);
  });

  it("no notify block means no POST", async () => {
    writeHandEditedConfig(validConfigDoc());
    await raiseIssue(errorIssue, { db });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("resolved webhook URL never leaks (sentinel)", () => {
  it("appears in no console output, return value, thrown error or MCP tool result", async () => {
    // Use the isolated home's default DB so list_issues reads these rows.
    closeDb();
    const outputs: unknown[] = [];
    fetchMock.mockRejectedValueOnce(new TypeError(`connect ECONNREFUSED ${SENTINEL}`));
    outputs.push(await raiseIssue(errorIssue));
    fetchMock.mockResolvedValueOnce(new Response(SENTINEL, { status: 502 }));
    outputs.push(await raiseIssue({ ...errorIssue, title: "Second" }));
    outputs.push(await sendIssueWebhook({ title: "T", kind: null }));
    try {
      await sendIssueWebhook({ title: "T", kind: null }, { fetch: (() => { throw new Error(SENTINEL); }) as unknown as typeof fetch });
    } catch (e) {
      outputs.push(String(e), (e as Error).stack);
    }
    closeDb();
    const config = await callTool("get_config");
    const issues = await callTool("list_issues");
    expect(config.isError ?? false).toBe(false);
    expect(issues.isError ?? false).toBe(false);
    expect(JSON.stringify(issues)).toContain("Application stuck");
    outputs.push(config, issues);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    const haystack = JSON.stringify(outputs) + logged.join("\n");
    expect(haystack).not.toContain(SENTINEL);
    expect(haystack).not.toContain("sentinel-host");
    expect(haystack).not.toContain("s3cr3t-path-token");
    // get_config still shows the raw reference.
    expect(JSON.stringify(outputs)).toContain(`env:${VAR}`);
  });
});
