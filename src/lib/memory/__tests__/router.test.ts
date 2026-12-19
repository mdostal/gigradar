// Memory adapter (#255): backend selection, the copy to a second backend,
// and the fallback to the local store when that backend cannot be used.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

import { forgetAnswer, recallAnswers, recallAnswersFromMemory, rememberAnswer } from "../../apply/answer-memory.js";
import { listIssues } from "../../notify/issues.js";
import { closeDb, getDb } from "../../store/db.js";
import type { MemoryConfig } from "../../types.js";
import {
  configuredMemoryBackendId,
  flushMemoryWrites,
  registerMemoryBackend,
  resetMemoryForTests,
  saveToMemory,
  searchMemory,
  unregisterMemoryBackend,
} from "../index.js";
import { contractRecord } from "../testing/contract.js";
import { createInMemoryBackend, type InMemoryBackend } from "../testing/in-memory-backend.js";

let tmpDir: string;
let db: DatabaseSync;
let fake: InMemoryBackend;
let created: Array<Readonly<Record<string, unknown>>>;
const FAKE: MemoryConfig = { backend: "fake-memory", timeoutMs: 200 };

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-memory-router-"));
  db = getDb({ path: path.join(tmpDir, "gigs.db") });
  fake = createInMemoryBackend("fake-memory");
  created = [];
  resetMemoryForTests();
  registerMemoryBackend({
    id: "fake-memory",
    create(settings) {
      created.push(settings);
      return fake;
    },
  });
});

afterEach(async () => {
  await flushMemoryWrites();
  unregisterMemoryBackend("fake-memory");
  unregisterMemoryBackend("file-memory");
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const NOTICE = { topic: "notice-period", question: "What is your notice period?", answer: "Four weeks" };

describe("no backend configured", () => {
  it("saves and recalls from the local store and touches no other backend", async () => {
    rememberAnswer(NOTICE, { db, config: null });
    await flushMemoryWrites();

    expect(recallAnswers("notice period", { db }).map((a) => a.answer)).toEqual(["Four weeks"]);
    expect(await recallAnswersFromMemory("notice period", { db, config: null })).toEqual(recallAnswers("notice period", { db }));
    expect(await searchMemory({ text: "notice period", kind: "answer" }, { db, config: null })).toMatchObject({ backend: "local", fellBack: false });
    expect(fake.calls).toEqual({ save: 0, search: 0, remove: 0 });
    expect(listIssues({}, { db })).toEqual([]);
  });

  it('treats backend "local" as none, and reads no backend from a missing config.json', () => {
    expect(configuredMemoryBackendId({ config: { backend: "local" } })).toBeNull();
    expect(configuredMemoryBackendId()).toBeNull();
    expect(configuredMemoryBackendId({ config: FAKE })).toBe("fake-memory");
  });
});

describe("a second backend configured", () => {
  it("writes the answer locally and copies it to the backend", async () => {
    const saved = rememberAnswer(NOTICE, { db, config: FAKE });
    expect(recallAnswers("notice period", { db })).toEqual([saved]);

    await flushMemoryWrites();
    expect(fake.records()).toHaveLength(1);
    expect(fake.records()[0]).toMatchObject({ kind: "answer", key: "notice-period", fields: { answer: "Four weeks" } });
    expect(fake.records()[0]!.text).toContain("Four weeks");
  });

  it("removes a forgotten answer from the backend too", async () => {
    rememberAnswer(NOTICE, { db, config: FAKE });
    await flushMemoryWrites();
    expect(forgetAnswer("notice-period", { db, config: FAKE })).toBe(true);
    await flushMemoryWrites();
    expect(fake.records()).toEqual([]);
  });

  it("asks the backend first on search", async () => {
    await saveToMemory(contractRecord("answer", "notice-period", NOTICE.question, NOTICE.answer), { db, config: FAKE });
    const found = await searchMemory({ text: "notice period", kind: "answer" }, { db, config: FAKE });
    expect(found).toMatchObject({ backend: "fake-memory", fellBack: false });
    expect(found.hits.map((h) => h.key)).toEqual(["notice-period"]);
    expect(fake.calls.search).toBe(1);
  });

  it("adds a backend's candidate only when that answer is saved locally, with the local text", async () => {
    rememberAnswer(NOTICE, { db, config: FAKE });
    await flushMemoryWrites();
    // The backend matches on words the local matcher does not have, holds a
    // stale wording, and holds an answer that was never saved locally.
    await fake.save({ ...contractRecord("answer", "notice-period", "How soon could you start?", "Six weeks"), match: "start soon" });
    await fake.save({ ...contractRecord("answer", "salary", "When could you start discussing salary?", "Never saved locally"), match: "start soon salary" });

    expect(recallAnswers("How soon can you start?", { db })).toEqual([]);
    const recalled = await recallAnswersFromMemory("How soon can you start?", { db, config: FAKE });
    expect(recalled.map((a) => [a.topic, a.answer])).toEqual([["notice-period", "Four weeks"]]);
  });
});

describe("the backend fails", () => {
  it("keeps the answer, does not throw, and raises one issue", async () => {
    fake.failWith(new Error("connection refused"));
    const saved = rememberAnswer(NOTICE, { db, config: FAKE });
    rememberAnswer({ topic: "home-city", question: "Which city are you based in?", answer: "Springfield" }, { db, config: FAKE });
    await flushMemoryWrites();

    expect(recallAnswers("notice period", { db })).toEqual([saved]);
    const issues = listIssues({ open: true }, { db });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ severity: "warning", source: "memory:fake-memory", context: { backend: "fake-memory", operation: "save" } });
    expect(issues[0]!.message).toContain("connection refused");
  });

  it("falls back to the local store on search", async () => {
    rememberAnswer(NOTICE, { db, config: null });
    fake.failWith(new Error("boom"));

    const found = await searchMemory({ text: "notice period", kind: "answer" }, { db, config: FAKE });
    expect(found).toMatchObject({ backend: "local", fellBack: true });
    expect(found.hits.map((h) => h.key)).toEqual(["notice-period"]);
    expect((await recallAnswersFromMemory("notice period", { db, config: FAKE })).map((a) => a.answer)).toEqual(["Four weeks"]);
    expect(listIssues({ open: true }, { db })).toHaveLength(1);
  });

  it("treats a call that never returns as a failure after the timeout", async () => {
    rememberAnswer(NOTICE, { db, config: null });
    fake.hang(true);

    const started = Date.now();
    const found = await searchMemory({ text: "notice period", kind: "answer" }, { db, config: { ...FAKE, timeoutMs: 50 } });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(found).toMatchObject({ backend: "local", fellBack: true });
    expect(listIssues({ open: true }, { db })[0]!.message).toContain("timed out");
  });

  it("falls back and raises an issue when the backend is not registered", async () => {
    const result = await saveToMemory(contractRecord("answer", "notice-period", NOTICE.question, NOTICE.answer), { db, config: { backend: "nowhere" } });
    expect(result).toEqual({ backend: "nowhere", fellBack: true });
    expect(recallAnswers("notice period", { db })).toHaveLength(1);
    expect(listIssues({ open: true }, { db })[0]!.message).toContain('"nowhere" is not registered');
  });

  it("does not fail the save when the issue cannot be raised either", async () => {
    fake.failWith(new Error("down"));
    const raise = vi.fn(() => {
      throw new Error("issue store is gone");
    });
    await expect(saveToMemory(contractRecord("answer", "notice-period", NOTICE.question, NOTICE.answer), { db, config: FAKE, raise })).resolves.toEqual({
      backend: "fake-memory",
      fellBack: true,
    });
    expect(raise).toHaveBeenCalledTimes(1);
  });
});

describe("settings and secrets", () => {
  it("resolves env: references for the backend and passes other values through", async () => {
    vi.stubEnv("GIGRADAR_TEST_MEMORY_URL", "http://127.0.0.1:1/secret-path-token");
    await searchMemory({ text: "anything" }, { db, config: { ...FAKE, settings: { baseUrl: "env:GIGRADAR_TEST_MEMORY_URL", scope: "jobs", nested: { key: "env:LEFT_ALONE" } } } });
    expect(created).toEqual([{ baseUrl: "http://127.0.0.1:1/secret-path-token", scope: "jobs", nested: { key: "env:LEFT_ALONE" } }]);
  });

  it("never puts a resolved value in the issue it raises", async () => {
    vi.stubEnv("GIGRADAR_TEST_MEMORY_URL", "http://127.0.0.1:1/secret-path-token");
    fake.failWith(new Error("GET http://127.0.0.1:1/secret-path-token/health failed"));
    await searchMemory({ text: "anything" }, { db, config: { ...FAKE, settings: { baseUrl: "env:GIGRADAR_TEST_MEMORY_URL" } } });

    const [issue] = listIssues({ open: true }, { db });
    expect(JSON.stringify(issue)).not.toContain("secret-path-token");
    expect(issue!.message).toContain("[redacted]");
  });

  it("names an unset env var, falls back, and never creates the backend", async () => {
    const found = await searchMemory({ text: "anything" }, { db, config: { ...FAKE, settings: { baseUrl: "env:GIGRADAR_TEST_MEMORY_UNSET" } } });
    expect(found.fellBack).toBe(true);
    expect(created).toEqual([]);
    expect(listIssues({ open: true }, { db })[0]!.message).toContain('env var "GIGRADAR_TEST_MEMORY_UNSET"');
  });
});

describe("plugin loading", () => {
  const pluginSource = `
    const records = [];
    export const memoryBackend = {
      id: "file-memory",
      create(settings) {
        return {
          id: "file-memory",
          async save(record) { records.push({ ...record, tag: settings.tag }); },
          async search(query) {
            return records.filter((r) => r.text.includes(query.text)).map((r) => ({ kind: r.kind, key: r.key, text: r.text + " #" + r.tag, score: 1, source: r.source }));
          },
        };
      },
    };
  `;

  it("loads the module named in memory.plugin and uses the backend it exports", async () => {
    const file = path.join(tmpDir, "file-memory.mjs");
    fs.writeFileSync(file, pluginSource);
    const config: MemoryConfig = { backend: "file-memory", plugin: file, settings: { tag: "loaded" } };

    await saveToMemory(contractRecord("answer", "notice-period", NOTICE.question, NOTICE.answer), { db, config });
    const found = await searchMemory({ text: "Four weeks" }, { db, config });
    expect(found.backend).toBe("file-memory");
    expect(found.hits[0]!.text).toContain("#loaded");
    expect(listIssues({}, { db })).toEqual([]);
  });

  it("falls back and raises an issue when the plugin module cannot be loaded", async () => {
    const config: MemoryConfig = { backend: "file-memory", plugin: path.join(tmpDir, "missing.mjs") };
    const result = await saveToMemory(contractRecord("answer", "notice-period", NOTICE.question, NOTICE.answer), { db, config });
    expect(result.fellBack).toBe(true);
    expect(recallAnswers("notice period", { db })).toHaveLength(1);
    expect(listIssues({ open: true }, { db })).toHaveLength(1);
  });
});
