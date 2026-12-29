import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config, Gig } from "../../types.js";
import { PartialSourceFetchError, registerSource } from "../../sources/source.js";
import { VerificationChallengeError } from "../../sources/verification-challenge.js";
import { SessionAuthError } from "../../auth/browser-session.js";
import { closeDb, getDb, linkSourceRunsToCycle, listSourceRuns, recordScanCycle } from "../../store/index.js";
import { GmailApiError } from "../../sources/gmail-digest-source.js";
import { classifySourceError, runRadar } from "../runner.js";

// #505: one source_runs row per enabled source per runRadar() call. Fixture
// sources only; no network.
let alphaGigs: Gig[] = [];
let betaError: unknown;
let betaGigs: Gig[] = [];
let coverage: boolean | null = null;

registerSource({
  id: "alpha",
  label: "Alpha (test double)",
  auth: "none",
  async fetch() {
    return alphaGigs;
  },
});

registerSource({
  id: "beta",
  label: "Beta (test double)",
  auth: "browser-session",
  async fetch() {
    if (betaError) throw betaError;
    return betaGigs;
  },
});

registerSource({
  id: "covered",
  label: "Covered (test double)",
  auth: "none",
  async fetch() {
    throw new Error("the runner must call fetchWithCoverage instead");
  },
  async fetchWithCoverage() {
    return { gigs: [gig("covered", "c1")], complete: coverage };
  },
});

let tmpDir: string;
let db: DatabaseSync;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-source-runs-test-"));
  db = getDb({ path: path.join(tmpDir, "gigs.db") });
  alphaGigs = [];
  betaGigs = [];
  betaError = undefined;
  coverage = null;
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function gig(sourceId: string, externalId: string): Gig {
  return { sourceId, externalId, title: "Fractional CTO", url: `https://example.com/${sourceId}/${externalId}` };
}

function config(...ids: string[]): Config {
  return {
    profile: { name: "Test User", roles: [], skills: [], timezone: "UTC" },
    groups: [{
      id: "g1",
      label: "Group 1",
      needs: {
        engagementProfiles: [{ id: "any", label: "Any", types: ["contract", "fractional"], minRate: 0, highRate: 999_999, maxHours: 999, maxHoursAtHighRate: 999, rateUnit: "hour" }],
        freshStageOnly: false,
        remoteOnly: false,
      },
    }],
    sources: ids.map((id) => ({ id, enabled: true })),
  };
}

function rowFor(sourceId: string) {
  const rows = listSourceRuns({ sourceId }, { db });
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

describe("source_runs rows from runRadar()", () => {
  it("writes exactly one row per enabled source per call, linked to a run_scan-style cycle", async () => {
    alphaGigs = [gig("alpha", "1"), gig("alpha", "2")];
    betaGigs = [gig("beta", "1")];
    const cfg = { ...config("alpha", "beta"), sources: [...config("alpha", "beta").sources, { id: "off", enabled: false }] };

    // As src/mcp/tools/ops.ts's runScan() does it.
    const first = await runRadar(cfg, { db, now: "2026-12-01T10:00:00.000Z" });
    const cycleId = recordScanCycle({ sourcesTotal: 2, incompleteSourceIds: first.errors.map((e) => e.sourceId) }, { db });
    linkSourceRunsToCycle(first.sourceRunIds ?? [], cycleId, { db });

    const rows = listSourceRuns({}, { db });
    expect(rows.map((r) => r.sourceId).sort()).toEqual(["alpha", "beta"]);
    expect(rows.every((r) => r.cycleId === cycleId && r.outcome === "ok" && r.ranAt === "2026-12-01T10:00:00.000Z")).toBe(true);
    expect(rowFor("alpha")).toMatchObject({ fetched: 2, new: 2, passed: 2, complete: null, errorClass: null });

    // A second call writes two more rows; re-seen gigs are not new.
    await runRadar(cfg, { db, now: "2026-12-02T10:00:00.000Z" });
    const second = listSourceRuns({ since: "2026-12-02T00:00:00.000Z" }, { db });
    expect(second).toHaveLength(2);
    expect(second.find((r) => r.sourceId === "alpha")).toMatchObject({ fetched: 2, new: 0, cycleId: null });
    expect(listSourceRuns({ until: "2026-12-02T00:00:00.000Z" }, { db })).toHaveLength(2);
  });

  it("writes exactly one row per enabled source for a scheduler-style call", async () => {
    alphaGigs = [gig("alpha", "1")];
    betaError = new Error("beta: boom");
    const cfg = config("alpha", "beta");

    // As src/scheduler/index.ts's cycle does it: inboxSources passed, cycle recorded after.
    const result = await runRadar(cfg, { db }, { inboxSources: cfg.sources });
    const cycleId = recordScanCycle({ sourcesTotal: 2, incompleteSourceIds: ["beta"] }, { db });
    linkSourceRunsToCycle(result.sourceRunIds ?? [], cycleId, { db });

    const rows = listSourceRuns({}, { db });
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.cycleId === cycleId)).toBe(true);
    expect(rowFor("beta")).toMatchObject({ outcome: "failed", errorClass: "error", fetched: null, new: null, passed: null });
  });

  it.each([
    ["HTTP 403", new Error("beta: fetch failed for https://example.com/jobs: HTTP 403 Forbidden"), "http-403"],
    ["HTTP 429", new Error("beta: https://example.com/jobs answered HTTP 429"), "http-429"],
    ["a verification page", new VerificationChallengeError("beta", "https://example.com/challenge"), "verification-challenge"],
  ])("a headless %s is headless-blocked, never failed", async (_label, error, errorClass) => {
    betaError = error;
    await runRadar(config("beta"), { db });
    expect(rowFor("beta")).toMatchObject({ outcome: "headless-blocked", errorClass });
  });

  it("a needs-sign-in error is needs-sign-in", async () => {
    betaError = new SessionAuthError("beta: not signed in");
    await runRadar(config("beta"), { db });
    expect(rowFor("beta")).toMatchObject({ outcome: "needs-sign-in", errorClass: "sign-in" });
  });

  it("other errors are failed with a core error_class and no raw message anywhere in the row", async () => {
    const secretish = "beta: page said <h1>Hello Jane</h1> token=abc123";
    betaError = new Error(secretish);
    await runRadar(config("beta"), { db });
    expect(rowFor("beta")).toMatchObject({ outcome: "failed", errorClass: "error" });
    const raw = JSON.stringify(db.prepare("SELECT * FROM source_runs").all());
    expect(raw).not.toContain("Hello Jane");
    expect(raw).not.toContain("abc123");
    expect(raw).not.toContain("example.com");
  });

  it("a partial fetch is partial with its counts and complete 0", async () => {
    betaError = new PartialSourceFetchError("beta: page 2 failed", [gig("beta", "1")]);
    await runRadar(config("beta"), { db });
    expect(rowFor("beta")).toMatchObject({ outcome: "partial", errorClass: "partial-fetch", fetched: 1, new: 1, complete: false });
  });

  it.each([[true, 1], [false, 0], [null, null]] as const)("fetchWithCoverage complete %s is stored as %s", async (value, stored) => {
    coverage = value;
    await runRadar(config("covered", "alpha"), { db });
    expect(rowFor("covered")).toMatchObject({ outcome: "ok", fetched: 1, complete: value });
    expect(rowFor("alpha").complete).toBeNull();
    const raw = db.prepare("SELECT source_id, complete FROM source_runs ORDER BY source_id").all() as { source_id: string; complete: number | null }[];
    expect(raw).toEqual([{ source_id: "alpha", complete: null }, { source_id: "covered", complete: stored }]);
  });

  it("an unregistered source still gets a failed row", async () => {
    await runRadar(config("nope"), { db });
    expect(rowFor("nope")).toMatchObject({ outcome: "failed", errorClass: "unregistered-source" });
  });
});

describe("classifySourceError", () => {
  it("reads only the type and status code", () => {
    expect(classifySourceError(new Error("x: answered 403"))).toEqual({ outcome: "headless-blocked", errorClass: "http-403" });
    expect(classifySourceError(Object.assign(new Error("rate limited"), { status: 429 }))).toEqual({ outcome: "headless-blocked", errorClass: "http-429" });
    expect(classifySourceError(new Error("x: fetch failed: HTTP 500 Internal"))).toEqual({ outcome: "failed", errorClass: "http-error" });
    expect(classifySourceError(Object.assign(new Error("x"), { outcome: "needs-sign-in" }))).toEqual({ outcome: "needs-sign-in", errorClass: "sign-in" });
    expect(classifySourceError("a string")).toEqual({ outcome: "failed", errorClass: "error" });
    // #487: a Gmail API refusal is a real failure, not a headless page's 403.
    expect(classifySourceError(new GmailApiError(403, "insufficientPermissions"))).toEqual({ outcome: "failed", errorClass: "error" });
  });
});
