import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// next/cache's revalidatePath() asserts it's running inside a real Next.js
// request context (it isn't, under vitest) — mock the whole module so this
// test exercises this file's own logic (the {ok,error} convention, and that
// revalidatePath is actually called on success / not called on failure)
// without needing a real Next server. See src/app/actions.ts's file comment
// for why the call itself is load-bearing (verified for real separately,
// against `next build && next start` — see this story's report).
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The bulk action must never trigger autoPrepOnApply's prep generation --
// mock both LLM-call surfaces so a test run never makes a real network
// call, and so that is observable. Config is read through
// readRawConfig() -> getConfigPath() -> XDG_DATA_HOME, a SEPARATE
// resolution path from the DB's own GIGRADAR_DB_PATH override below.
vi.mock("@/lib/config/env-store", () => ({ resolveLlmCredential: vi.fn() }));
vi.mock("@/lib/apply/prep", () => ({ generatePrepPacket: vi.fn() }));

import { revalidatePath } from "next/cache";
import { resolveLlmCredential } from "@/lib/config/env-store";
import { generatePrepPacket } from "@/lib/apply/prep";
import { closeDb, getGig, recordScan } from "@/lib/store";
import { saveConfig } from "@/lib/config/save";
import { bulkMarkAppliedElsewhereAction } from "../actions";

// A fresh temp-file DB per test, pointed at via GIGRADAR_DB_PATH — the same
// env var src/lib/store/db.ts's getDb() resolves by default, since the
// action under test calls setStatus() with no explicit `db` option (exactly
// how the real Server Action call site works). XDG_DATA_HOME is set
// alongside it (a SEPARATE resolution path — see the mock comment above)
// so the new autoPrepOnApply config read can never fall through to this
// machine's real config.json.
let tmpDir: string;

function baseConfig(overrides: Record<string, unknown> = {}) {
  return {
    profile: { name: "Test", roles: [], skills: [], timezone: "UTC" },
    groups: [
      {
        id: "g1",
        label: "Group 1",
        needs: {
          engagementProfiles: [
            { id: "p1", label: "Hourly", types: ["contract"], minRate: 100, highRate: 150, maxHours: 20, maxHoursAtHighRate: 40, rateUnit: "hour" },
          ],
          freshStageOnly: false,
          remoteOnly: true,
        },
      },
    ],
    sources: [],
    ...overrides,
  };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-actions-test-"));
  process.env.GIGRADAR_DB_PATH = path.join(tmpDir, "gigs.db");
  process.env.XDG_DATA_HOME = tmpDir;
  vi.mocked(revalidatePath).mockClear();
  vi.mocked(resolveLlmCredential).mockReset();
  vi.mocked(generatePrepPacket).mockReset();
});

afterEach(() => {
  closeDb();
  delete process.env.GIGRADAR_DB_PATH;
  delete process.env.XDG_DATA_HOME;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("bulkMarkAppliedElsewhereAction", () => {
  it("marks every given key applied, calls revalidatePath once for '/' (not once per key), and never triggers autoPrepOnApply", async () => {
    saveConfig(baseConfig({ autoPrepOnApply: true }));
    recordScan([
      {
        sourceId: "src-a",
        gigs: [
          { sourceId: "src-a", externalId: "1", title: "T1", url: "https://example.test/1" },
          { sourceId: "src-a", externalId: "2", title: "T2", url: "https://example.test/2" },
        ],
      },
    ]);

    const result = await bulkMarkAppliedElsewhereAction(["src-a:1", "src-a:2"]);

    expect(result).toEqual({ ok: true, data: { updated: 2, errors: [] } });
    expect(getGig("src-a:1")?.status).toBe("applied");
    expect(getGig("src-a:2")?.status).toBe("applied");
    expect(revalidatePath).toHaveBeenCalledTimes(1);
    expect(revalidatePath).toHaveBeenCalledWith("/");
    // See actions.ts's own comment on bulkMarkAppliedElsewhereAction().
    expect(generatePrepPacket).not.toHaveBeenCalled();
  });

  it("collects per-key errors for unknown keys instead of throwing, and still marks the valid ones", async () => {
    recordScan([
      { sourceId: "src-a", gigs: [{ sourceId: "src-a", externalId: "1", title: "T1", url: "https://example.test/1" }] },
    ]);

    const result = await bulkMarkAppliedElsewhereAction(["src-a:1", "does-not:exist"]);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.updated).toBe(1);
      expect(result.data.errors).toHaveLength(1);
      expect(result.data.errors[0]?.key).toBe("does-not:exist");
    }
    expect(getGig("src-a:1")?.status).toBe("applied");
  });
});
