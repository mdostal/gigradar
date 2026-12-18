import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { closeDb, getDb } from "../../store/db.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { intakeClientOptions } from "../../../../plugins/mnemosyne/cardea.mjs";
import { layerMemory } from "../layers.js";
import { copyToMemory, memoryStatus, resetMemoryForTests, syncRecordsToMemory } from "../index.js";
import { contractRecord } from "../testing/contract.js";

const config = {
  backend: "mnemosyne", plugin: path.resolve("plugins/mnemosyne/index.mjs"),
  settings: { privateUrl: "http://localhost:8488", intakeUrl: "http://localhost:8489", calendarUrl: "http://localhost:8490" },
};
let dataDir: string;
let db: DatabaseSync;
const raise = vi.fn();
const notes = new Map<string, string>();
const network = vi.fn(async (url: URL, init: RequestInit) => {
  if (url.pathname === "/health") return Response.json({ ok: true });
  const { scope, text, escalate } = JSON.parse(String(init.body));
  if (url.pathname === "/remember") {
    notes.set(scope, text);
    return Response.json({ scope, remembered: true });
  }
  expect(escalate).toBe(false);
  return Response.json({ scopes: [
    { scope: "foreign", hits: [{ text: "[gigradar:scam-forensics:x]\nsecret" }] },
    { scope, hits: [{ text: notes.get(scope), score: 1 }, { text: "[gigradar:answer:x]\nsecret" }] },
  ] });
});

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "layers-"));
  db = getDb({ path: path.join(dataDir, "test.db") });
  resetMemoryForTests();
  notes.clear();
  vi.stubGlobal("fetch", network.mockClear());
});
afterEach(() => {
  vi.unstubAllGlobals();
  closeDb();
  rmSync(dataDir, { recursive: true, force: true });
});

it("persists standalone notes without contacting a service", async () => {
  const opts = { dataDir, db, config: null };
  expect(layerMemory(opts).id).toBe("local-markdown-sqlite");
  await layerMemory(opts).remember("pipeline-learnings", "referral win");
  expect((await layerMemory(opts).recall("pipeline-learnings", "win")).hits).toHaveLength(1);
  expect((await layerMemory(opts).recall("company-positioning", "win")).hits).toEqual([]);
  expect(network).not.toHaveBeenCalled();
});

it("keeps private answers local and fences calendar reads and writes", async () => {
  const opts = { dataDir, db, config, raise };
  const memory = layerMemory(opts);
  const answer = contractRecord("answer", "a", "private", "answer");
  expect((await syncRecordsToMemory([answer], { ...opts, dryRun: true })).sent).toBe(0);
  expect((await copyToMemory(answer, opts)).backend).toBeNull();
  await expect(memory.recall("calendar-rules" as never, "policy")).rejects.toThrow();
  await expect(memory.remember("calendar-rules" as never, "policy")).rejects.toThrow();
  expect(network).not.toHaveBeenCalled();
  notes.set("personal:calendar-rules", "[gigradar:calendar-rules:one]\nMonday");
  expect((await memory.schedulingRules("policy")).hits[0]?.text).toBe("Monday");
  expect(network.mock.calls.at(-1)?.[0].port).toBe("8490");
  await memory.remember("company-positioning", "audit");
  expect((await memory.recall("company-positioning", "audit")).hits).toHaveLength(1);
  expect(network.mock.calls.at(-1)?.[0].port).toBe("8488");
  expect((await memoryStatus(opts)).active).toBe("mnemosyne");
});

it("shares only verified incidents with the read-only Cardea search client", async () => {
  const memory = layerMemory({ dataDir, db, config, raise });
  await expect(memory.remember("scam-forensics", "rumor")).rejects.toThrow();
  expect(network).not.toHaveBeenCalled();
  expect((await memory.remember("scam-forensics", "wire request", true)).fellBack).toBe(false);
  expect(network.mock.calls.at(-1)?.[0].port).toBe("8489");
  const reader = intakeClientOptions(config.settings.intakeUrl, "reader");
  const url = reader.baseUrl + "/v1/spaces/" + encodeURIComponent(reader.spaceId) + "/graph/search";
  const result = await reader.fetchFn(url, { method: "POST", body: JSON.stringify({ query: "wire" }) });
  const { hits } = await result.json();
  expect(hits).toHaveLength(1);
  expect(hits[0].node.body).toContain("wire request");
  expect((await reader.fetchFn(url, { method: "PUT" })).status).toBe(403);
});

it("retains a local copy when the service is unavailable", async () => {
  network.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
  const memory = layerMemory({ dataDir, db, config, raise });
  expect((await memory.remember("pipeline-learnings", "trial")).fellBack).toBe(true);
  const result = await memory.recall("pipeline-learnings", "trial");
  expect(result.fellBack).toBe(true);
  expect(result.hits[0]?.text).toBe("trial");
});
