// record_application is never refused because config.json cannot be read
// (#501, CLAUDE.md): the owner's zone falls back to UTC and the application
// is recorded. Below it, what a live record stores and reports as missing
// (#689). Every company, id, URL and figure is invented.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../lib/notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

import { getConfigPath } from "../../lib/config/load.js";
import { listApplications } from "../../lib/store/index.js";
import { getApplicationSnapshot } from "../../lib/store/application-snapshot.js";
import { saveResume } from "../../lib/documents/resume-store.js";
import { callTool, expectToolError, parseJsonResult, useIsolatedGigradarHome, validConfigDoc, writeHandEditedConfig } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

function breakConfig() {
  const configPath = getConfigPath();
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, "{ not json", { mode: 0o600 });
}

const base = {
  atsUrl: "https://boards.greenhouse.io/northwind/jobs/4019876",
  title: "Fractional CTO",
  company: "Northwind Robotics",
  channel: "greenhouse",
  resumeUsed: null,
  answersUsed: null,
  confirmation: null,
};

describe("record_application with an unreadable config.json", () => {
  it("records an instant", async () => {
    breakConfig();
    const recorded = parseJsonResult(await callTool("record_application", { ...base, submittedAt: "2026-12-10T15:00:00.000Z" }));
    expect(recorded).toMatchObject({ submittedAt: "2026-12-10T15:00:00.000Z", submittedPrecision: "instant" });
    expect(listApplications()).toHaveLength(1);
  });

  it("records a date-only day in UTC", async () => {
    breakConfig();
    const recorded = parseJsonResult(await callTool("record_application", { ...base, submittedAt: "2026-12-10" }));
    expect(recorded).toMatchObject({ submittedAt: "2026-12-10T00:00:00.000Z", submittedPrecision: "day" });
  });
});

describe("record_application snapshots a live send", () => {
  type Reply = { gigKey: string; missing: string[]; snapshotNote: string; warnings?: string[]; resumeUsed: string | null };
  const record = async (args: Record<string, unknown> = {}) => parseJsonResult(await callTool("record_application", { ...base, ...args })) as Reply;

  it("stores the application and names what is missing", async () => {
    const reply = await record();
    expect(listApplications()).toHaveLength(1);
    expect(reply.missing).toEqual(["resume", "ask", "posting"]);
    expect(reply.snapshotNote).toMatch(/resume.*ask.*posting/);
  });

  it("counts not-asked as a complete ask, and fills the rest on a second call", async () => {
    const first = await record({ payAsked: "not-asked", postingText: "Lead the invented robots." });
    expect(first.missing).toEqual(["resume"]);
    const second = await record({ gigKey: first.gigKey, resumeUsed: "Elsewhere.pdf" });
    expect(second.missing).toEqual([]);
    expect(second.warnings).toHaveLength(1);
    expect(getApplicationSnapshot(first.gigKey)).toMatchObject({
      resume: { id: "Elsewhere.pdf", sha256: null }, posting: { text: "Lead the invented robots." }, ask: { state: "not-asked" },
    });
  });

  it("reads the stored resume from the config and stores a stated ask, which the reply does not repeat", async () => {
    const saved = saveResume(Buffer.from("%PDF invented"), "application/pdf", "resume-a");
    writeHandEditedConfig(validConfigDoc({ applyProfile: { resumes: [{ id: "resume-a", label: "A.pdf", path: saved.path, uploadedAt: "2026-01-01T00:00:00.000Z" }] } }));
    const reply = await record({ resumeUsed: "resume-a", payAsked: { amount: 98765, unit: "year" }, postingText: "Invented posting words." });
    expect(reply).toMatchObject({ missing: [] });
    expect(reply.warnings).toBeUndefined();
    expect(JSON.stringify(reply)).not.toMatch(/98765|Invented posting words/);
    expect(getApplicationSnapshot(reply.gigKey)).toMatchObject({ resume: { id: "resume-a", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }, ask: { state: "stated", amount: 98765, unit: "year" } });
  });

  it("corrects a wrong ask only with correct: true", async () => {
    const { gigKey } = await record({ payAsked: { amount: 10, unit: "hour" } });
    await record({ gigKey, payAsked: "not-asked" });
    expect(getApplicationSnapshot(gigKey)?.ask).toMatchObject({ amount: 10 });
    await record({ gigKey, payAsked: "not-asked", correct: true });
    expect(getApplicationSnapshot(gigKey)).toMatchObject({ ask: { state: "not-asked" }, corrections: [{ field: "ask" }] });
  });

  it("keeps nothing for a dated record, unless it is said to be a live send", async () => {
    const dated = await record({ submittedAt: "2026-12-10T15:00:00.000Z", payAsked: "not-asked" });
    expect(dated.missing).toEqual([]);
    expect(dated.snapshotNote).toMatch(/liveSend/);
    expect(getApplicationSnapshot(dated.gigKey)).toBeNull();
    const live = await record({ atsUrl: "https://boards.greenhouse.io/northwind/jobs/4019877", title: "Fractional VP Product", submittedAt: "2026-12-10T15:00:00.000Z", liveSend: true });
    expect(live.missing).toEqual(["resume", "ask", "posting"]);
    expect(getApplicationSnapshot(live.gigKey)).not.toBeNull();
  });

  it("says so when the row on record has no snapshot to fill", async () => {
    const { gigKey } = await record({ submittedAt: "2026-12-10" });
    const again = await record({ gigKey, payAsked: "not-asked" });
    expect(again.missing).toEqual([]);
    expect(again.snapshotNote).toMatch(/already on record without a snapshot/);
    expect(getApplicationSnapshot(gigKey)).toBeNull();
  });

  it("refuses an ask that is not an amount", async () => {
    expectToolError(await callTool("record_application", { ...base, payAsked: { amount: 0, unit: "hour" } }));
  });

  it("records with an unreadable config", async () => {
    breakConfig();
    expect(await record({ resumeUsed: "resume-a", payAsked: "not-asked" })).toMatchObject({ missing: ["posting"], warnings: [expect.stringContaining("resume-a")] });
  });
});
