// gigradar's own Mnemosyne instance (gigradar#400): found through
// `<home>/instance.json`, never a shared port, tokens sent as Bearer, its
// status reported, a stopped instance falling back to the local store, and
// the idempotent backfill. Every service here is an in-process fake on a
// loopback port; nothing talks to a real instance.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/lib/notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

import { addContent } from "../../../src/lib/store/content.js";
import { upsertCareerNode } from "../../../src/lib/store/career-graph.js";
import { syncMemory } from "../../../src/lib/memory/backfill.js";
import { flushMemoryWrites, memoryStatus, resetMemoryForTests, unregisterMemoryBackend } from "../../../src/lib/memory/index.js";
import { contractRecord } from "../../../src/lib/memory/testing/contract.js";
import { listIssues } from "../../../src/lib/notify/issues.js";
import { rememberInteraction, rememberPerson, searchPeople } from "../../../src/lib/people/index.js";
import { closeDb, getDb } from "../../../src/lib/store/index.js";
import type { MemoryConfig } from "../../../src/lib/types.js";
import { DEFAULT_RESERVED_PORTS, createHttpMemoryBackend, readInstanceFile } from "../index.mjs";
import { DEFAULT_INSTANCE_PORT, instanceCommand } from "../instance.mjs";
import { startFakeMemoryService, type FakeMemoryService } from "./fake-memory-service.js";

const PLUGIN_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../index.mjs");
const record = contractRecord("answer", "notice-period", "What is your notice period?", "Four weeks");

let tmpDir: string;
let services: FakeMemoryService[];

/** Writes instance.json the way Mnemosyne does once its port is bound. */
function writeInstance(home: string, service: FakeMemoryService, extra: Record<string, unknown> = {}): void {
  fs.mkdirSync(home, { recursive: true });
  const port = Number(new URL(service.url).port);
  fs.writeFileSync(
    path.join(home, "instance.json"),
    JSON.stringify({ pid: process.pid, host: "127.0.0.1", port, home, collection_prefix: "gigradar_", auth_required: false, started_at: "2026-12-11T10:00:00.000Z", url: service.url, ...extra }),
  );
}

async function start(options?: Parameters<typeof startFakeMemoryService>[0]): Promise<FakeMemoryService> {
  const service = await startFakeMemoryService(options);
  services.push(service);
  return service;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-memory-instance-"));
  services = [];
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(services.map((s) => s.close().catch(() => undefined)));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("finding the instance", () => {
  it("defaults the home to <data dir>/mnemosyne and reads its url from instance.json", async () => {
    const service = await start();
    writeInstance(path.join(tmpDir, "mnemosyne"), service);
    const backend = createHttpMemoryBackend({}, { dataDir: tmpDir });
    await backend.save(record);
    expect(service.notes).toHaveLength(1);
  });

  it("finds the instance again after it restarts on another port, without losing the write", async () => {
    const home = path.join(tmpDir, "mnemosyne");
    const first = await start();
    writeInstance(home, first);
    const backend = createHttpMemoryBackend({ home });
    await backend.save(record);

    await first.close();
    const second = await start();
    writeInstance(home, second);
    await backend.save(record);
    expect(second.notes).toHaveLength(1);
  });

  it("reads host and port when instance.json has no url, and never quotes the file in an error", () => {
    const home = path.join(tmpDir, "h");
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, "instance.json"), JSON.stringify({ port: 8488, host: "0.0.0.0", collection_prefix: "gigradar_" }));
    expect(readInstanceFile(home)).toMatchObject({ url: "http://127.0.0.1:8488", collectionPrefix: "gigradar_" });
    fs.writeFileSync(path.join(home, "instance.json"), "token-abc {");
    expect(() => readInstanceFile(home)).toThrow("memory-http: the memory instance's instance.json is not valid JSON");
  });

  it("treats a missing instance.json or a dead pid as a stopped instance", async () => {
    const home = path.join(tmpDir, "mnemosyne");
    const backend = createHttpMemoryBackend({ home });
    await expect(backend.save(record)).rejects.toThrow("memory-http: the memory instance is not running (no instance.json in its home)");

    const service = await start();
    writeInstance(home, service, { pid: 2 ** 22 + 17 });
    await expect(backend.save(record)).rejects.toThrow(/names a stopped process/);
    expect(service.requests).toEqual([]);
  });

  it("refuses an instance with another collection prefix", async () => {
    const service = await start();
    const home = path.join(tmpDir, "mnemosyne");
    writeInstance(home, service, { collection_prefix: "pantheon_" });
    await expect(createHttpMemoryBackend({ home, collectionPrefix: "gigradar_" }).save(record)).rejects.toThrow(/collection prefix/);
    expect(service.requests).toEqual([]);
  });
});

describe("shared ports", () => {
  it("refuses :3000 and :8477 by default, as a base URL or a discovered one, before sending anything", async () => {
    expect(DEFAULT_RESERVED_PORTS).toEqual([3000, 8477]);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    expect(() => createHttpMemoryBackend({ baseUrl: "http://127.0.0.1:8477" })).toThrow("memory-http: port 8477 is reserved for a shared service");
    expect(() => createHttpMemoryBackend({ baseUrl: "http://localhost:3000/" })).toThrow("memory-http: port 3000 is reserved for a shared service");

    const home = path.join(tmpDir, "mnemosyne");
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, "instance.json"), JSON.stringify({ pid: process.pid, url: "http://127.0.0.1:8477" }));
    await expect(createHttpMemoryBackend({ home }).save(record)).rejects.toThrow(/port 8477 is reserved/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("lets the owner change the reserved list explicitly", () => {
    expect(() => createHttpMemoryBackend({ baseUrl: "http://127.0.0.1:8477", reservedPorts: [] })).not.toThrow();
  });

  it("starts the dedicated instance on its own home, prefix and port, never a shared one", () => {
    expect(instanceCommand({ dataDir: "/data/gigradar" })).toEqual({
      command: "mnemosyne",
      args: ["--home", "/data/gigradar/mnemosyne", "--host", "127.0.0.1", "--port", String(DEFAULT_INSTANCE_PORT), "--collection-prefix", "gigradar_"],
      home: "/data/gigradar/mnemosyne",
      port: 8488,
      collectionPrefix: "gigradar_",
    });
    expect(instanceCommand({ dataDir: "/d", port: 0 }).args).toContain("0");
    expect(() => instanceCommand({ dataDir: "/d", port: 8477 })).toThrow(/reserved/);
    expect(() => instanceCommand({ dataDir: "/d", port: 3000 })).toThrow(/reserved/);
    expect(() => instanceCommand({ dataDir: "/d", collectionPrefix: "1bad" })).toThrow(/collection prefix/);
  });
});

describe("tokens", () => {
  it("sends the read token on recall and the write token on remember, never on /health, and never names them in errors", async () => {
    const service = await start({ apiToken: "read-secret", adminToken: "write-secret" });
    const backend = createHttpMemoryBackend({ baseUrl: service.url, token: "read-secret", writeToken: "write-secret" });
    await backend.save(record);
    await backend.search({ text: "notice period" });
    expect(service.requests.map((r) => [r.path, r.authorization])).toEqual([
      ["/health", undefined],
      ["/remember", "Bearer write-secret"],
      ["/recall", "Bearer read-secret"],
    ]);

    const error = await createHttpMemoryBackend({ baseUrl: service.url, token: "read-secret" }).save(record).catch((e: Error) => e);
    expect((error as Error).message).toBe("memory-http: POST /remember returned 403: write requires the admin token");
    const unauthorized = await createHttpMemoryBackend({ baseUrl: service.url, token: "wrong-secret" }).search({ text: "notice" }).catch((e: Error) => e);
    expect((unauthorized as Error).message).not.toContain("secret");
  });
});

describe("status()", () => {
  it("reports endpoint, home, prefix and vector mode without credentials, and a stopped instance without throwing", async () => {
    const service = await start();
    const home = path.join(tmpDir, "mnemosyne");
    writeInstance(home, service, { auth_required: true });
    const backend = createHttpMemoryBackend({ home });
    expect(await backend.status()).toEqual({
      reachable: true,
      endpoint: service.url,
      home,
      vectorMode: "vector",
      collectionPrefix: "gigradar_",
      authRequired: true,
      detail: null,
    });

    fs.rmSync(path.join(home, "instance.json"));
    expect(await backend.status()).toMatchObject({ reachable: false, home, vectorMode: null, detail: expect.stringContaining("not running") });

    const withCredentials = createHttpMemoryBackend({ baseUrl: `http://user:pass@127.0.0.1:${new URL(service.url).port}/token-path` });
    expect((await withCredentials.status()).endpoint).toBe(service.url);
  });

  it("uses an instance whose vector engine is down only when requireVector is false, as degraded", async () => {
    const service = await start();
    service.behave("unhealthy");
    await expect(createHttpMemoryBackend({ baseUrl: service.url }).save(record)).rejects.toThrow("GET /health returned 503");

    const lenient = createHttpMemoryBackend({ baseUrl: service.url, requireVector: false });
    await lenient.save(record);
    expect(service.notes).toHaveLength(1);
    expect(await lenient.status()).toMatchObject({ reachable: true, vectorMode: "degraded" });
  });
});

describe("through gigradar's memory adapter", () => {
  let db: DatabaseSync;
  let config: MemoryConfig;
  let service: FakeMemoryService;
  let home: string;

  beforeEach(async () => {
    vi.stubEnv("XDG_DATA_HOME", tmpDir);
    vi.stubEnv("GIGRADAR_TEST_MEMORY_TOKEN", "token-for-tests");
    // addContent() takes no db option: the default store under XDG_DATA_HOME.
    db = getDb();
    resetMemoryForTests();
    unregisterMemoryBackend("memory-http");
    service = await start({ apiToken: "token-for-tests" });
    // The data dir default: <XDG_DATA_HOME>/gigradar/mnemosyne.
    home = path.join(tmpDir, "gigradar", "mnemosyne");
    writeInstance(home, service);
    config = { backend: "memory-http", plugin: PLUGIN_FILE, settings: { collectionPrefix: "gigradar_", token: "env:GIGRADAR_TEST_MEMORY_TOKEN" }, timeoutMs: 2_000 };
  });
  afterEach(async () => {
    await flushMemoryWrites();
    unregisterMemoryBackend("memory-http");
    vi.unstubAllEnvs();
    closeDb();
  });

  it("writes and recalls people and call notes through the dedicated instance, and nothing else", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const person = rememberPerson({ name: "Priya Raman", role: "Technical Recruiter", company: { name: "Harbor Talent", kind: "agency" } }, { db, config });
    rememberInteraction({ personId: person.person.id, kind: "call-note", summary: "Screening call about a Go platform role", source: "owner", occurredAt: "2026-12-01" }, { db, config });
    await flushMemoryWrites();
    expect(service.notes.map((n) => n.text).join("\n")).toContain("Screening call about a Go platform role");

    const found = await searchPeople("Harbor Talent Go platform", { db, config });
    expect(found.backend).toBe("memory-http");
    expect(found.people.map((p) => p.person.name)).toEqual(["Priya Raman"]);
    // gigradar's own records are matched to people, never listed as foreign notes.
    expect(found.notes).toEqual([]);

    const hosts = new Set(fetchSpy.mock.calls.map(([input]) => new URL(String(input instanceof Request ? input.url : input)).host));
    expect([...hosts]).toEqual([new URL(service.url).host]);
    expect(listIssues({}, { db })).toEqual([]);
  });

  it("reports where memory lives, and falls back to the local store cleanly once the instance stops", async () => {
    expect(await memoryStatus({ db, config })).toMatchObject({
      configured: "memory-http",
      active: "memory-http",
      external: { reachable: true, endpoint: service.url, home, vectorMode: "vector", collectionPrefix: "gigradar_" },
    });

    // Mnemosyne removes instance.json on SIGTERM.
    await service.close();
    fs.rmSync(path.join(home, "instance.json"));

    rememberPerson({ name: "Ana Souza", role: "Hiring Manager", company: { name: "Kestrel Labs", kind: "company" } }, { db, config });
    await flushMemoryWrites();
    const found = await searchPeople("Ana Souza", { db, config });
    expect(found).toMatchObject({ backend: "local", fellBack: true });
    expect(found.people.map((p) => p.person.name)).toEqual(["Ana Souza"]);

    const status = await memoryStatus({ db, config });
    expect(status).toMatchObject({ configured: "memory-http", active: "local", external: { reachable: false } });
    expect(JSON.stringify(status)).not.toContain("token-for-tests");
    const issues = listIssues({ open: true }, { db });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ severity: "warning", source: "memory:memory-http" });
  });

  it("backfills people, content and owner-confirmed career nodes once, and sends only changes on a re-run", async () => {
    const offline: MemoryConfig = { backend: "local" };
    rememberPerson({ name: "Priya Raman", role: "Technical Recruiter", company: { name: "Harbor Talent", kind: "agency" } }, { db, config: offline });
    addContent({ title: "Scaling a Go ingest pipeline", kind: "writing", source: "blog", text: "How we moved ingest to Go and cut latency." }, { db });
    addContent({ title: "Private draft", kind: "note", source: "notes", text: "Not for quoting.", neverQuote: true }, { db });
    upsertCareerNode({ kind: "skill", name: "Go", summary: "Six years of Go services", confirmationState: "owner_confirmed" }, { db });
    upsertCareerNode({ kind: "skill", name: "Rust", summary: "Guessed from a repo", confirmationState: "inferred" }, { db });

    const first = await syncMemory({ db, config });
    expect(first).toMatchObject({ backend: "memory-http", sent: first.total, unchanged: 0, stopped: false });
    expect(first.byKind).toEqual({ career: 1, company: 1, content: 1, person: 1 });
    const texts = service.notes.map((n) => n.text).join("\n");
    expect(texts).toContain("Six years of Go services");
    expect(texts).not.toContain("Guessed from a repo");
    expect(texts).not.toContain("Not for quoting");

    const notesAfterFirst = service.notes.length;
    const second = await syncMemory({ db, config });
    expect(second).toMatchObject({ sent: 0, unchanged: first.total });
    expect(service.notes).toHaveLength(notesAfterFirst);

    upsertCareerNode({ kind: "skill", name: "Go", summary: "Seven years of Go services", confirmationState: "owner_confirmed" }, { db });
    const third = await syncMemory({ db, config });
    expect(third).toMatchObject({ sent: 1, byKind: { career: 1 } });
    expect((await memoryStatus({ db, config })).synced).toEqual({ career: 1, company: 1, content: 1, person: 1 });
  });

  it("stops at the first failure and resumes on the next run", async () => {
    const offline: MemoryConfig = { backend: "local" };
    rememberPerson({ name: "Priya Raman", company: { name: "Harbor Talent", kind: "agency" } }, { db, config: offline });
    service.behave("error");
    const failed = await syncMemory({ db, config, sources: ["people"] });
    expect(failed).toMatchObject({ sent: 0, stopped: true });
    expect(service.requests.filter((r) => r.path === "/remember")).toHaveLength(1);

    service.behave("ok");
    expect(await syncMemory({ db, config, sources: ["people"] })).toMatchObject({ sent: 2, stopped: false });
  });

  it("sends nothing when no memory service is configured", async () => {
    rememberPerson({ name: "Priya Raman" }, { db, config: { backend: "local" } });
    expect(await syncMemory({ db, config: null })).toMatchObject({ backend: null, sent: 0 });
    expect(await memoryStatus({ db, config: null })).toEqual({ configured: null, active: "local", external: null, synced: {} });
    expect(service.requests).toEqual([]);
  });
});
