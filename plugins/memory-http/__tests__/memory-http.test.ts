// The memory-http plugin against an in-process fake of the memory service:
// the shared backend contract, the wire format, failure handling, and the
// whole path through gigradar's memory adapter. Invented data throughout;
// no real service is contacted.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/lib/notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

import { recallAnswersFromMemory, rememberAnswer } from "../../../src/lib/apply/answer-memory.js";
import { flushMemoryWrites, resetMemoryForTests, unregisterMemoryBackend } from "../../../src/lib/memory/index.js";
import { contractRecord, describeMemoryBackendContract } from "../../../src/lib/memory/testing/contract.js";
import { listIssues } from "../../../src/lib/notify/issues.js";
import { rememberPerson, searchPeople } from "../../../src/lib/people/index.js";
import { closeDb, getDb } from "../../../src/lib/store/index.js";
import type { MemoryConfig } from "../../../src/lib/types.js";
import { createHttpMemoryBackend, memoryBackend, noteText, parseNote } from "../index.mjs";
import { startFakeMemoryService, type FakeMemoryService } from "./fake-memory-service.js";

const PLUGIN_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../index.mjs");

let service: FakeMemoryService;

describeMemoryBackendContract("memory-http plugin against a fake service", {
  async create() {
    service = await startFakeMemoryService();
    return createHttpMemoryBackend({ baseUrl: service.url });
  },
  dispose: () => service.close(),
  otherKind: "note",
  // The service only appends notes; it cannot replace or delete one.
  replaces: false,
});

describe("wire format", () => {
  beforeEach(async () => {
    service = await startFakeMemoryService();
  });
  afterEach(() => service.close());

  it("checks GET /health once, then POSTs /remember with the note, tag and explicit provenance", async () => {
    const backend = createHttpMemoryBackend({ baseUrl: service.url });
    const record = contractRecord("answer", "notice-period", "What is your notice period?", "Four weeks");
    await backend.save(record);
    await backend.save(record);

    expect(service.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /health", "POST /remember", "POST /remember"]);
    expect(service.requests[1]!.body).toEqual({
      text: "[gigradar:answer:notice-period]\nWhat is your notice period?\nFour weeks\n(source: contract test; saved: 2026-01-05T10:00:00.000Z)",
      tag: "gigradar",
      status: "confirmed",
      source_ref: { branch: "gigradar" },
    });
  });

  it("POSTs /recall with query, limit and hits, and maps hits back to records", async () => {
    const backend = createHttpMemoryBackend({ baseUrl: `${service.url}/` });
    await backend.save(contractRecord("answer", "notice-period", "What is your notice period?", "Four weeks"));
    service.seed("The notice board is by the door", "notes/office.md");

    const hits = await backend.search({ text: "notice period", limit: 5 });
    expect(service.requests.at(-1)).toEqual({ method: "POST", path: "/recall", body: { query: "notice period", limit: 5, hits: 5 } });
    expect(hits).toEqual([
      { kind: "answer", key: "notice-period", text: expect.stringContaining("Four weeks"), score: 1, source: "notes/1-gigradar.md" },
      { kind: null, key: null, text: "The notice board is by the door", score: 0.5, source: "notes/office.md" },
    ]);
    // The service's own header comment and the marker line are not part of the text.
    expect(hits[0]!.text).not.toMatch(/<!--|\[gigradar:/);
  });

  it("sends scope, tag, status and branch from settings", async () => {
    const backend = createHttpMemoryBackend({ baseUrl: service.url, scope: "jobs", tag: "people", status: "provisional", branch: "gigradar/people" });
    await backend.save(contractRecord("answer", "notice-period", "What is your notice period?", "Four weeks"));
    await backend.search({ text: "notice period" });
    expect(service.requests[1]!.body).toMatchObject({ scope: "jobs", tag: "people", status: "provisional", source_ref: { branch: "gigradar/people" } });
    expect(service.requests[2]!.body).toEqual({ query: "notice period", limit: 10, hits: 10, scope: "jobs" });
    expect(service.notes[0]).toMatchObject({ scope: "jobs", tag: "people" });
  });

  it("asks nothing for an empty query or a zero limit", async () => {
    const backend = createHttpMemoryBackend({ baseUrl: service.url });
    expect(await backend.search({ text: "  " })).toEqual([]);
    expect(await backend.search({ text: "notice", limit: 0 })).toEqual([]);
    expect(service.requests).toEqual([]);
  });

  it("round-trips the marker line", () => {
    const record = contractRecord("person", "42", "Person", "Priya Raman");
    expect(parseNote(noteText(record))).toMatchObject({ kind: "person", key: "42" });
    expect(parseNote("plain note")).toEqual({ kind: null, key: null, text: "plain note" });
    expect(parseNote(undefined)).toEqual({ kind: null, key: null, text: "" });
  });
});

describe("settings", () => {
  it("requires a base URL and rejects bad values, without echoing the URL", () => {
    expect(memoryBackend.id).toBe("memory-http");
    expect(() => memoryBackend.create({})).toThrow(/settings\.baseUrl is required/);
    expect(() => createHttpMemoryBackend({ baseUrl: "not a url with token-abc" })).toThrow("memory-http: settings.baseUrl is not a valid URL");
    expect(() => createHttpMemoryBackend({ baseUrl: "ftp://files.example.test/token-abc" })).toThrow("memory-http: settings.baseUrl must be http or https");
    expect(() => createHttpMemoryBackend({ baseUrl: "http://127.0.0.1:1", status: "final" })).toThrow(/settings\.status must be one of/);
    expect(() => createHttpMemoryBackend({ baseUrl: "http://127.0.0.1:1", branch: "has space" })).toThrow(/must not contain whitespace/);
  });
});

describe("failures", () => {
  beforeEach(async () => {
    service = await startFakeMemoryService();
  });
  afterEach(() => service.close());

  const record = contractRecord("answer", "notice-period", "What is your notice period?", "Four weeks");

  it("refuses to write when the service is not healthy, and recovers when it is again", async () => {
    const backend = createHttpMemoryBackend({ baseUrl: service.url });
    service.behave("unhealthy");
    await expect(backend.save(record)).rejects.toThrow("memory-http: GET /health returned 503");
    expect(service.notes).toEqual([]);

    service.behave("ok");
    await backend.save(record);
    expect(service.notes).toHaveLength(1);
  });

  it("reports the status and the service's own error text, and checks health again afterwards", async () => {
    const backend = createHttpMemoryBackend({ baseUrl: service.url });
    await backend.save(record);
    service.behave("error");
    await expect(backend.save(record)).rejects.toThrow("memory-http: POST /remember returned 500: index command errored");
    service.behave("ok");
    await backend.search({ text: "notice" });
    expect(service.requests.map((r) => `${r.method} ${r.path}`).slice(-2)).toEqual(["GET /health", "POST /recall"]);
  });

  it("times out, rejects a non-JSON answer, and reports an unreachable service, never naming the URL", async () => {
    const slow = createHttpMemoryBackend({ baseUrl: service.url, timeoutMs: 60 });
    service.behave("slow");
    await expect(slow.search({ text: "notice" })).rejects.toThrow("memory-http: GET /health timed out after 60 ms");

    service.behave("not-json");
    await expect(createHttpMemoryBackend({ baseUrl: service.url }).search({ text: "notice" })).rejects.toThrow("memory-http: GET /health did not return JSON");

    const url = service.url;
    await service.close();
    const error = await createHttpMemoryBackend({ baseUrl: `${url}/secret-token-path` })
      .save(record)
      .catch((e: Error) => e);
    expect((error as Error).message).toBe("memory-http: GET /health could not reach the memory service");
  });
});

describe("through gigradar's memory adapter", () => {
  let tmpDir: string;
  let db: DatabaseSync;
  let config: MemoryConfig;

  beforeEach(async () => {
    service = await startFakeMemoryService();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-memory-http-"));
    db = getDb({ path: path.join(tmpDir, "gigs.db") });
    resetMemoryForTests();
    unregisterMemoryBackend("memory-http");
    vi.stubEnv("GIGRADAR_TEST_MEMORY_HTTP_URL", service.url);
    config = { backend: "memory-http", plugin: PLUGIN_FILE, settings: { baseUrl: "env:GIGRADAR_TEST_MEMORY_HTTP_URL" }, timeoutMs: 2_000 };
  });
  afterEach(async () => {
    await flushMemoryWrites();
    unregisterMemoryBackend("memory-http");
    vi.unstubAllEnvs();
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await service.close();
  });

  it("is loaded from the configured path, receives answers, and adds recall candidates", async () => {
    rememberAnswer({ topic: "notice-period", question: "What is your notice period?", answer: "Four weeks", source: "owner" }, { db, config });
    await flushMemoryWrites();
    expect(service.notes.map((n) => n.text)).toEqual([expect.stringContaining("[gigradar:answer:notice-period]")]);

    // The service matches on the answer's own words, which the local matcher never searches.
    const recalled = await recallAnswersFromMemory("four weeks", { db, config });
    expect(recalled.map((a) => [a.topic, a.answer])).toEqual([["notice-period", "Four weeks"]]);
    expect(listIssues({}, { db })).toEqual([]);
  });

  it("receives people and company facts without contact handles, and returns the service's own notes on recall", async () => {
    rememberPerson(
      {
        name: "Priya Raman",
        role: "Technical Recruiter",
        company: { name: "Harbor Talent", kind: "agency" },
        handles: [{ channel: "email", handle: "priya@harbor.example" }],
        facts: [{ text: "Hires for platform teams", source: "owner", date: "2026-03-02" }],
      },
      { db, config },
    );
    await flushMemoryWrites();
    const written = service.notes.map((n) => n.text).join("\n");
    expect(written).toContain("Person: Priya Raman, Technical Recruiter at Harbor Talent (agency)");
    expect(written).toContain("Company: Harbor Talent (agency)");
    expect(written).toContain("Hires for platform teams (source: owner)");
    expect(written).not.toContain("priya@harbor.example");

    service.seed("Harbor Talent pays invoices late, per a peer", "notes/vendors.md");
    const found = await searchPeople("Harbor Talent invoices", { db, config });
    expect(found.backend).toBe("memory-http");
    expect(found.people.map((p) => p.person.name)).toEqual(["Priya Raman"]);
    expect(found.notes).toEqual([{ text: "Harbor Talent pays invoices late, per a peer", score: expect.any(Number), source: "notes/vendors.md", backend: "memory-http" }]);
  });

  it("falls back to the local store and raises an issue that does not contain the URL when the service is down", async () => {
    const url = service.url;
    service.behave("error");
    const saved = rememberAnswer({ topic: "notice-period", question: "What is your notice period?", answer: "Four weeks" }, { db, config });
    await flushMemoryWrites();

    expect(await recallAnswersFromMemory("notice period", { db, config })).toEqual([saved]);
    const issues = listIssues({ open: true }, { db });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ severity: "warning", source: "memory:memory-http" });
    expect(JSON.stringify(issues)).not.toContain(url);
  });
});
