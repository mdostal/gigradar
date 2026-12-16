// Staging stays side-effect-free, and explicit draft actions use the shared submit policy.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config, Gig } from "../../types.js";

vi.mock("../../apply/draft.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../apply/draft.js")>()),
  generateDraft: vi.fn(async () => ({ coverText: "Staged cover letter explaining relevant fractional leadership experience and availability for this role.", answers: [] })),
}));

import { saveConfig } from "../../config/save.js";
import { registerSource } from "../../sources/source.js";
import { registerSubmitAdapter } from "../../submit/adapter.js";
import { closeDb, getDb, getDraft, getGig } from "../../store/index.js";
import { actOnDraft, inFlightRun, stageDraft, startRun, type AdapterDeps } from "../adapter.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.resolve(here, "..");
const routesDir = path.resolve(here, "../../../app/api/pantheon");

/** Every route the adapter serves, and the only methods each may export. */
const EXPECTED_ROUTES: Record<string, string[]> = {
  "runs/route.ts": ["GET", "POST"],
  "runs/[id]/route.ts": ["GET"],
  "shortlist/route.ts": ["GET"],
  "drafts/route.ts": ["POST", "PATCH"],
};
const HTTP_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? walk(full) : [full];
  });
}

describe("the Pantheon adapter uses the shared submit path", () => {
  it("serves exactly the expected routes", () => {
    const routes = walk(routesDir)
      .filter((f) => path.basename(f) === "route.ts")
      .map((f) => path.relative(routesDir, f).split(path.sep).join("/"))
      .sort();
    expect(routes).toEqual(Object.keys(EXPECTED_ROUTES).sort());
    for (const r of routes) expect(r).not.toMatch(/submit|approve|fire|send/i);
  });

  it("each route module exports only its expected HTTP methods", async () => {
    for (const [route, methods] of Object.entries(EXPECTED_ROUTES)) {
      const mod = (await import(path.join(routesDir, route))) as Record<string, unknown>;
      const exported = HTTP_METHODS.filter((m) => typeof mod[m] === "function");
      expect({ route, exported }).toEqual({ route, exported: methods });
    }
  });

  it("adapter routes do not bypass the shared review and submit path", () => {
    const forbidden = [
      "submit/adapter",
      "getSubmitAdapter",
      "listSubmitAdapters",
      "apply/autofire",
      "evaluateAutoFire",
      "attemptAutoFire",
      "markDraftSubmitted",
      "markDraftSubmitting",
      "setDraftStatus",
      "scheduler/",
    ];
    const files = [...walk(libDir), ...walk(routesDir)].filter((f) => f.endsWith(".ts") && !f.includes(`${path.sep}__tests__${path.sep}`));
    expect(files.length).toBeGreaterThan(4);
    for (const f of files) {
      const src = fs.readFileSync(f, "utf8").replace(/^\s*(\/\/|\*).*$/gm, "");
      for (const word of forbidden) expect({ file: path.basename(f), hit: src.includes(word) ? word : null }).toEqual({ file: path.basename(f), hit: null });
    }
  });
});

describe("staging a draft through the adapter stops at `draft`", () => {
  let tmpDir: string;
  let nextGigs: Gig[] = [];
  const submit = vi.fn();

  registerSource({ id: "pantheon-no-submit-source", label: "test double", auth: "none", fetch: async () => nextGigs });
  registerSubmitAdapter({ id: "pantheon-no-submit-source", prepare: async () => ({ readResumeFileName: async () => null, submit }) });

  const config: Config = {
    profile: { name: "Test User", roles: ["Fractional CTO"], skills: [], timezone: "UTC" },
    groups: [
      {
        id: "g1",
        label: "Group 1",
        needs: {
          engagementProfiles: [
            { id: "p", label: "Any", types: ["contract", "fractional"], minRate: 0, highRate: 999, maxHours: 99, maxHoursAtHighRate: 99, rateUnit: "hour" },
          ],
          freshStageOnly: false,
          remoteOnly: false,
        },
      },
    ],
    sources: [{ id: "pantheon-no-submit-source", enabled: true }],
    applyProfile: { email: "test@example.com" },
    // The research gate (PANT-2754) has its own tests: off here.
    researchGate: { applicationsMode: "off" },
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-pantheon-no-submit-test-"));
    process.env.GIGRADAR_DB_PATH = path.join(tmpDir, "gigs.db");
    getDb();
    submit.mockReset().mockResolvedValue({ ok: true, confirmation: "Application received" });
    const saved = saveConfig(config as unknown as Record<string, unknown>);
    expect(saved.ok).toBe(true);
    nextGigs = [{ sourceId: "pantheon-no-submit-source", externalId: "1", title: "Fractional CTO", url: "https://example.com/jobs/1" }];
  });

  afterEach(() => {
    closeDb();
    delete process.env.GIGRADAR_DB_PATH;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function stage() {
    const deps: AdapterDeps = {
      loadConfigFn: () => config,
      registerSourcesFn: async () => {},
      resolveSecretsFn: async () => ({ ANTHROPIC_API_KEY: "facade-injected" }),
    };
    startRun(deps);
    await inFlightRun();

    return stageDraft({ key: "pantheon-no-submit-source:1" }, deps);
  }

  it("persists the draft and leaves the gig new without invoking the submit adapter", async () => {
    const staged = await stage();
    expect(staged.status).toBe("draft");
    expect(getDraft("pantheon-no-submit-source:1")?.status).toBe("draft");
    expect(getGig("pantheon-no-submit-source:1")?.status).toBe("new");
    expect(submit).not.toHaveBeenCalled();
  });
  it("applies manual and dry-run gates to explicit submission, then allows on-approval", async () => {
    await stage();
    const key = "pantheon-no-submit-source:1";

    expect(saveConfig({ submitPolicy: { default: "manual" } }).ok).toBe(true);
    expect((await actOnDraft(key, "submit")).submit).toMatchObject({ status: "not-submitted", mode: "manual" });
    expect(saveConfig({ submitPolicy: { default: "on-approval", dryRun: true } }).ok).toBe(true);
    expect((await actOnDraft(key, "approve")).submit).toMatchObject({ status: "not-submitted", dryRun: true });
    expect(submit).not.toHaveBeenCalled();

    expect(saveConfig({ submitPolicy: { default: "on-approval" } }).ok).toBe(true);
    expect((await actOnDraft(key, "approve")).submit).toMatchObject({ status: "submitted", mode: "on-approval" });
    expect(submit).toHaveBeenCalledTimes(1);
  });
});
