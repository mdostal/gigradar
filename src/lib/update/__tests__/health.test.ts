import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkDashboard, checkMcpTools, checkStore, guardedSettingsFingerprint } from "../health.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-health-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function store(schema: number | null): string {
  const dbPath = path.join(dir, "gigs.db");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE store_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)");
  if (schema !== null) db.prepare("INSERT INTO store_meta VALUES ('schema_version', ?)").run(schema);
  db.close();
  return dbPath;
}

describe("checkStore", () => {
  it("passes a database at the expected schema", () => {
    expect(checkStore(store(2), 2)).toEqual([]);
  });
  it("names an old schema, a missing mark and a file that is no database", () => {
    expect(checkStore(store(1), 2)).toEqual(["the database is at schema 1, not 2"]);
    fs.rmSync(path.join(dir, "gigs.db"));
    expect(checkStore(store(null), 2)).toEqual(["the database has no schema version recorded"]);
    const junk = path.join(dir, "junk.db");
    fs.writeFileSync(junk, "not a database, just invented text ".repeat(200));
    expect(checkStore(junk, 2)[0]).toMatch(/^the database (does not open|fails its check)/);
  });
});

function fakeFetch(answers: Array<Record<string, { status: number; body?: unknown } | Error>>): typeof fetch {
  let call = 0;
  return (async (input: string | URL | Request) => {
    const round = answers[Math.min(Math.floor(call++ / 2), answers.length - 1)];
    const answer = round?.[new URL(String(input)).pathname];
    if (!answer) throw new Error("unexpected request");
    if (answer instanceof Error) throw answer;
    return new Response(answer.body === undefined ? "page" : JSON.stringify(answer.body), { status: answer.status });
  }) as typeof fetch;
}

describe("checkDashboard", () => {
  const healthy = { "/api/health": { status: 200, body: { service: "gigradar", ok: true } }, "/": { status: 200 } };

  it("waits while the dashboard starts, then passes", async () => {
    let clock = 0;
    const problems = await checkDashboard({
      port: 3917,
      fetch: fakeFetch([{ "/api/health": new Error("ECONNREFUSED"), "/": new Error("ECONNREFUSED") }, healthy]),
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    });
    expect(problems).toEqual([]);
  });

  it("reports what still fails when time runs out", async () => {
    let clock = 0;
    const problems = await checkDashboard({
      port: 3917,
      fetch: fakeFetch([{ "/api/health": { status: 503, body: { service: "gigradar", ok: false } }, "/": { status: 500 } }]),
      timeoutMs: 10_000,
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    });
    expect(problems).toEqual(["/api/health answers 503", "/ answers 500"]);
  });
});

describe("checkMcpTools", () => {
  it("passes when tools are listed and names a server that lists none or fails", async () => {
    expect(await checkMcpTools(async () => ["list_gigs"])).toEqual([]);
    expect(await checkMcpTools(async () => [])).toEqual(["the MCP server lists no tools"]);
    expect(await checkMcpTools(async () => Promise.reject(new Error("exited with code 1")))).toEqual([
      "the MCP server does not list its tools: exited with code 1",
    ]);
  });
});

describe("guardedSettingsFingerprint", () => {
  const config = { schedule: "0 7 * * *", submitPolicy: { mode: "manual", dailyCap: 3 }, autoFire: { killSwitch: false }, digest: { hour: 7 } };

  it("ignores key order and settings outside the guarded ones", () => {
    const reordered = { digest: { hour: 9 }, autoFire: { killSwitch: false }, submitPolicy: { dailyCap: 3, mode: "manual" }, schedule: "0 7 * * *" };
    expect(guardedSettingsFingerprint(reordered)).toBe(guardedSettingsFingerprint(config));
  });

  it("changes when the schedule, the submit policy or the kill switch changes, and never contains them", () => {
    const base = guardedSettingsFingerprint(config);
    expect(guardedSettingsFingerprint({ ...config, schedule: "0 8 * * *" })).not.toBe(base);
    expect(guardedSettingsFingerprint({ ...config, submitPolicy: { mode: "auto", dailyCap: 3 } })).not.toBe(base);
    expect(guardedSettingsFingerprint({ ...config, autoFire: { killSwitch: true } })).not.toBe(base);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });
});
