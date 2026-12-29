// so-07: GigRadar asks Sosia behind a setting and writes down where it
// differs. generateDraft() is mocked (see stage-application.test.ts); Sosia
// is a stub client or a missing command, never a real twin.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config, DraftContent, Gig, MatchResult } from "../../types.js";
import type { SosiaClient } from "../../sosia/compare.js";

const { mockGenerateDraft } = vi.hoisted(() => ({ mockGenerateDraft: vi.fn() }));
vi.mock("../draft.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../draft.js")>();
  return { ...actual, generateDraft: mockGenerateDraft };
});

import { closeDb, getDb, getDraft, listSosiaAsks, listSosiaDifferences, setDraftStatus } from "../../store/index.js";
import { upsertCareerNode } from "../../store/career-graph.js";
import { stageApplication } from "../runner.js";

let tmpDir: string;
let db: DatabaseSync;
const credential = { kind: "api-key", provider: "anthropic", value: "fake-api-key" } as const;
const gig: Gig = { sourceId: "braintrust", externalId: "1", title: "Studio Lead", url: "https://example.test/braintrust/1" };
const key = "braintrust:1";
const match: MatchResult = { gig, pass: true, reasons: [], score: 1, tier: "green", matchedProfiles: [] };
const drafted: DraftContent = {
  coverText: "Dear studio...",
  answers: {},
  careerGraph: { direct: ["Kiln Firing"], crossKnowledge: [], unknown: ["Welding"] },
};

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-stage-sosia-test-"));
  db = getDb({ path: path.join(tmpDir, "gigs.db") });
  db.prepare(
    "INSERT INTO gigs (key, source_id, external_id, title, url, status, first_seen, last_seen) VALUES (?, 'braintrust', '1', ?, ?, 'new', ?, ?)",
  ).run(key, gig.title, gig.url, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  for (const name of ["Kiln Firing", "Welding"]) upsertCareerNode({ kind: "skill", name }, { db });
  mockGenerateDraft.mockReset();
  mockGenerateDraft.mockResolvedValue(drafted);
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeConfig(sosia?: Config["sosia"]): Config {
  return {
    profile: { name: "Pat Example", roles: ["Studio Lead"], skills: ["Kiln Firing"], timezone: "America/Chicago" },
    groups: [{
      id: "g1", label: "Group 1",
      needs: {
        engagementProfiles: [{ id: "any", label: "Any", types: ["contract", "fractional", "full-time"], minRate: 0, highRate: 999_999_999, maxHours: 999, maxHoursAtHighRate: 999, rateUnit: "hour" }],
        freshStageOnly: false, remoteOnly: false,
      },
    }],
    sources: [{ id: "braintrust", enabled: true }],
    applyProfile: { email: "pat@example.com" },
    ...(sosia ? { sosia } : {}),
  };
}

const sosiaSays = (answers: Record<string, "proven" | "not proven yet" | "unknown">): SosiaClient & { asked: string[] } => {
  const asked: string[] = [];
  return { asked, prove: async (skill) => { asked.push(skill); return { answer: answers[skill] ?? "unknown", link: "sosia:fact/1" }; } };
};

describe("stageApplication asks Sosia (so-07)", () => {
  it.each([undefined, { enabled: false, command: ["sosia"] }, { enabled: false }])("changes nothing when the setting is %o", async (setting) => {
    const sosia = sosiaSays({ "Kiln Firing": "not proven yet" });
    const result = await stageApplication(match, makeConfig(setting), credential, { db }, undefined, sosia);
    expect(sosia.asked).toEqual([]);
    expect(result.content).toEqual(drafted);
    expect(getDraft(key, { db })?.content).toEqual(drafted);
    expect(listSosiaDifferences({ db })).toEqual([]);
    expect(listSosiaAsks({ db })).toEqual([]);
  });

  it("keeps GigRadar's draft and writes down where Sosia differs", async () => {
    const sosia = sosiaSays({ "Kiln Firing": "not proven yet" });
    const result = await stageApplication(match, makeConfig({ enabled: true, command: ["sosia"] }), credential, { db }, undefined, sosia);
    expect(sosia.asked.sort()).toEqual(["Kiln Firing", "Welding"]);
    expect(result.content).toEqual({ ...drafted, sosia: { asked: 2, differences: 1 } });
    expect(listSosiaDifferences({ db })).toEqual([
      { gigKey: key, requirement: "Kiln Firing", gigradar: "direct", sosia: "not proven yet", link: "sosia:fact/1", matters: true, askedAt: expect.any(String) },
    ]);
  });

  it("saves the draft before asking, and keeps an edit made while Sosia answers", async () => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    const asked: string[] = [];
    const slow: SosiaClient = { prove: async (skill) => { asked.push(skill); await answered; return { answer: "unknown" }; } };
    const staging = stageApplication(match, makeConfig({ enabled: true, command: ["sosia"] }), credential, { db }, undefined, slow);
    await vi.waitFor(() => expect(asked.length).toBe(2));
    expect(getDraft(key, { db })?.content).toEqual(drafted);
    setDraftStatus(key, "approved", { db });
    answer();
    const result = await staging;
    expect(result.content.sosia).toEqual({ asked: 2, differences: 1 });
    expect(getDraft(key, { db })).toMatchObject({ status: "approved", content: { ...drafted, sosia: { asked: 2, differences: 1 } } });
  });

  it("keeps the draft and does not fail staging when the answers cannot be written down", async () => {
    db.exec("DROP TABLE sosia_asks");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await stageApplication(match, makeConfig({ enabled: true, command: ["sosia"] }), credential, { db }, undefined, sosiaSays({}));
      expect(result.status).toBe("draft");
      expect(getDraft(key, { db })?.status).toBe("draft");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not record Sosia's answers"));
    } finally {
      warn.mockRestore();
    }
  });

  it("uses GigRadar's own answer and says so when Sosia is down", async () => {
    const config = makeConfig({ enabled: true, command: [path.join(tmpDir, "no-sosia-here")] });
    const result = await stageApplication(match, config, credential, { db });
    const note = { asked: 0, differences: 0, note: "Sosia did not answer (the configured command was not found). GigRadar used its own answer." };
    expect(result.content).toEqual({ ...drafted, sosia: note });
    expect(getDraft(key, { db })?.content).toEqual({ ...drafted, sosia: note });
    expect(listSosiaDifferences({ db })).toEqual([]);
    expect(listSosiaAsks({ db })).toEqual([
      { gigKey: key, asked: 2, answered: 0, differences: 0, reason: "the configured command was not found", askedAt: expect.any(String) },
    ]);
  });

  it("finishes staging on time when the command ignores SIGTERM", async () => {
    const stubborn = [process.execPath, "-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)", "--"];
    const started = Date.now();
    const result = await stageApplication(match, makeConfig({ enabled: true, command: stubborn, timeoutMs: 500 }), credential, { db });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(result.content.sosia).toEqual({ asked: 0, differences: 0, note: "Sosia did not answer (timed out after 500 ms). GigRadar used its own answer." });
    expect(getDraft(key, { db })?.content.sosia).toEqual(result.content.sosia);
  });

  it("asks only about skills: Sosia does not look up domains or deployments", async () => {
    upsertCareerNode({ kind: "domain", name: "Ceramics Retail" }, { db });
    upsertCareerNode({ kind: "deployment", name: "Studio Cloud" }, { db });
    mockGenerateDraft.mockResolvedValueOnce({
      ...drafted, careerGraph: { direct: ["Kiln Firing", "Ceramics Retail"], crossKnowledge: [], unknown: ["Studio Cloud", "Welding", "healthcare"] },
    });
    const sosia = sosiaSays({ "Kiln Firing": "proven" });
    await stageApplication(match, makeConfig({ enabled: true, command: ["sosia"] }), credential, { db }, undefined, sosia);
    expect(sosia.asked.sort()).toEqual(["Kiln Firing", "Welding"]);
    expect(listSosiaDifferences({ db })).toEqual([]);
  });

  it("asks nothing when the draft matched no requirement", async () => {
    mockGenerateDraft.mockResolvedValueOnce({ coverText: "Hi", answers: {} });
    const sosia = sosiaSays({});
    const result = await stageApplication(match, makeConfig({ enabled: true, command: ["sosia"] }), credential, { db }, undefined, sosia);
    expect(sosia.asked).toEqual([]);
    expect(result.content).toEqual({ coverText: "Hi", answers: {} });
  });
});
