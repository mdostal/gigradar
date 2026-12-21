import { expect, it, vi } from "vitest";
import { getDb } from "../../lib/store/index.js";
import { callTool, expectToolError, parseJsonResult, useIsolatedGigradarHome, validConfigDoc, writeHandEditedConfig } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

function seed() {
  writeHandEditedConfig(validConfigDoc());
  const db = getDb();
  const at = "2026-03-10T04:59:00Z";
  const gig = db.prepare(`INSERT INTO gigs (key, source_id, external_id, title, company, url, status, first_seen, last_seen)
    VALUES (?, ?, ?, 'Role', '', ?, 'applied', ?, ?)`);
  const app = db.prepare(`INSERT INTO applications (gig_key, channel, submitted_at, stage, date_known,
    discovery_board, apply_platforms, tags_provenance) VALUES (?, ?, ?, 'applied', 1, ?, ?, ?)`);
  for (const key of ["a", "b", "c", "d", "e"]) {
    gig.run(key, key === "c" ? "builtin-signed-in" : "import", key,
      key === "b" ? "https://jobs.lever.co/example/1" : `invalid-${key}`, at, at);
  }
  app.run("a", "linkedin>greenhouse", at, "saved", null, null);
  app.run("b", "manual", at, null, '["saved"]', "unknown");
  app.run("c", "manual", at, null, null, null);
  app.run("d", "manual", at, null, null, null);
  app.run("e", "linkedin", at, "saved", null, "recorded");
  return () => db.prepare("SELECT * FROM applications ORDER BY gig_key").all();
}

const tool = "backfill_application_tags";
const run = async (args = {}) => parseJsonResult(await callTool(tool, args));

it("previews counts only, fills NULLs once and leaves both analytics tools unchanged", async () => {
  const rows = seed();
  const original = rows();
  const counts = {
    scanned: 5, filled: 4, skipped: 1,
    byProvenance: { "backfill-channel": 1, "backfill-url": 1, "backfill-source": 1, unknown: 1 },
  };
  expect(await run()).toEqual({ dryRun: true, ...counts });
  expect(rows()).toEqual(original);

  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-03-20T12:00Z"));
    const analytics = async () => [
      parseJsonResult(await callTool("get_analytics_scoreboard", {})),
      parseJsonResult(await callTool("get_apply_tally", { sinceIso: "2026-03-01T00:00:00Z" })),
    ];
    const before = await analytics();
    expect(await run({ dryRun: false })).toEqual({ dryRun: false, ...counts });
    expect(await analytics()).toEqual(before);
  } finally {
    vi.useRealTimers();
  }

  const filled = rows();
  expect(filled).toEqual([
    { ...original[0], apply_platforms: '["greenhouse"]', tags_provenance: "backfill-channel" },
    { ...original[1], discovery_board: "unknown" },
    { ...original[2], discovery_board: "builtin", apply_platforms: "[]", tags_provenance: "backfill-source" },
    { ...original[3], discovery_board: "unknown", apply_platforms: "[]", tags_provenance: "unknown" },
    original[4],
  ]);
  expect(await run({ dryRun: false })).toMatchObject({ filled: 0, skipped: 5 });
  expect(rows()).toEqual(filled);
});

it("rolls back earlier fills if an update fails", async () => {
  const rows = seed();
  const original = rows();
  getDb().exec(`CREATE TEMP TRIGGER fail_second BEFORE UPDATE ON applications
    WHEN EXISTS (SELECT 1 FROM applications WHERE discovery_board IS NOT NULL AND apply_platforms IS NOT NULL)
    BEGIN SELECT RAISE(ABORT, 'failed update'); END`);
  expectToolError(await callTool(tool, { dryRun: false }));
  expect(rows()).toEqual(original);
});
