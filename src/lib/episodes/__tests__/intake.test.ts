import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runDailyEpisodeIntake } from "../../../scheduler/episodes.js";
import { ConfigObjectSchema } from "../../config/schema.js";
import { applySosiaSwitch } from "../../sosia/switch.js";
import { openIsolatedDb } from "../../store/db.js";
import { listConsolidationProposals, listEpisodes } from "../../store/episodes.js";
import { consolidationOwner, runEpisodeIntake } from "../intake.js";

// Every name and key below is invented.
const VAR = "GIGRADAR_TEST_CIRCLEBACK_KEY";
const SECRET = "cb-test-secret-0000";
const config = {
  profile: { name: "Avery Owner" } as never,
  episodes: {
    owner: { emails: ["avery@example.test"] },
    circleback: { apiKey: `env:${VAR}` },
    git: { repos: [{ path: "/work/robot-arm" }], authors: ["avery@example.test"] },
  },
};

function fakeApi(seen: string[]) {
  return (async (input: string | URL, init?: RequestInit) => {
    seen.push(String((init?.headers as Record<string, string>).Authorization));
    const url = new URL(String(input));
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (url.pathname === "/api/meetings") {
      return json({ meetings: [{ id: "m1", name: "Intro", createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-01T10:00:00Z", status: "READY", duration: 30, attendees: [{ name: "Robin Vale", email: "robin@acme.test" }] }] });
    }
    return json({ id: "m1", notes: "Talked about the platform." });
  }) as typeof fetch;
}

const gitLog = async () => "\x1eaaaaaaaa1\x1f2026-12-01T10:00:00+00:00\x1fAdd consumer\nsrc/a.ts\n";

let db: DatabaseSync;
beforeEach(() => {
  db = openIsolatedDb();
  process.env[VAR] = SECRET;
});
afterEach(() => {
  db.close();
  delete process.env[VAR];
});

describe("runEpisodeIntake", () => {
  it("reads Circleback with the resolved key and git, then stages proposals, and never returns the key", async () => {
    const seen: string[] = [];
    const result = await runEpisodeIntake(config, { db, dataDir: null, fetchFn: fakeApi(seen), sleep: async () => {}, gitLog, now: "2026-12-05T00:00:00Z" });
    expect(seen.every((header) => header === `Bearer ${SECRET}`)).toBe(true);
    expect(result.circleback).toMatchObject({ inserted: 1, errors: [] });
    expect(result.git).toMatchObject({ inserted: 1, errors: [] });
    expect(result.consolidation).toMatchObject({ episodes: 2 });
    expect(listEpisodes({}, { db }).map((e) => e.source).sort()).toEqual(["circleback", "git"]);
    expect(listConsolidationProposals({ kind: "person" }, { db }).map((p) => p.label)).toEqual([expect.stringContaining("Robin Vale")]);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("keeps real intake writes without consolidation while Sosia owns", async () => {
    applySosiaSwitch({ mode: "own", switchedAt: "2026-12-01T00:00:00Z", wayBackUntil: null }, { db });
    const result = await runEpisodeIntake(config, { db, dataDir: null, fetchFn: fakeApi([]), sleep: async () => {}, gitLog, now: "2026-12-05T00:00:00Z" });
    expect(result.circleback).toMatchObject({ inserted: 1, errors: [] });
    expect(result.git).toMatchObject({ inserted: 1, errors: [] });
    expect(result.consolidation).toBeUndefined();
    expect(listEpisodes({}, { db })).toHaveLength(2);
    expect(listConsolidationProposals({}, { db })).toEqual([]);
  });

  it("reports an unset key by name, never a value, and still reads git", async () => {
    delete process.env[VAR];
    const result = await runEpisodeIntake(config, { db, dataDir: null, fetchFn: fakeApi([]), gitLog, now: "2026-12-05T00:00:00Z" });
    expect(result.circleback).toMatchObject({ errors: [expect.stringContaining(VAR)] });
    expect(result.git).toMatchObject({ inserted: 1 });
  });

  it("skips what is not configured, and takes the owner from the profile when unnamed", async () => {
    const result = await runEpisodeIntake({ profile: config.profile }, { db, skipConsolidation: true });
    expect(result).toEqual({ circleback: { skipped: expect.any(String) }, git: { skipped: expect.any(String) } });
    expect(consolidationOwner(config)).toEqual({ names: ["Avery Owner"], emails: ["avery@example.test"] });
  });
});

describe("runDailyEpisodeIntake", () => {
  it("runs once per local day", async () => {
    let runs = 0;
    const runFn = async () => {
      runs++;
      return {};
    };
    const opts = { config, timezone: "UTC", db, runFn };
    expect(await runDailyEpisodeIntake({ ...opts, now: "2026-12-05T08:00:00Z" })).toMatchObject({ day: "2026-12-05" });
    expect(await runDailyEpisodeIntake({ ...opts, now: "2026-12-05T20:00:00Z" })).toBeUndefined();
    expect(await runDailyEpisodeIntake({ ...opts, now: "2026-12-06T08:00:00Z" })).toMatchObject({ day: "2026-12-06" });
    expect(await runDailyEpisodeIntake({ config: { profile: config.profile }, timezone: "UTC", db, runFn })).toBeUndefined();
    expect(runs).toBe(2);
  });
});

describe("config schema", () => {
  it("accepts an env reference for the Circleback key and refuses a raw key", () => {
    const shape = ConfigObjectSchema.shape.episodes;
    expect(shape.safeParse(config.episodes).success).toBe(true);
    expect(shape.safeParse({ circleback: { apiKey: SECRET } }).success).toBe(false);
  });
});
