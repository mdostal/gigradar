// PANT-3920: guided mode by voice, through a fake voice adapter. Invented fixtures.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../../../store/index.js";
import { startGuidedSession, getGuidedSession } from "../service.js";
import { guidedVoiceTurn, runGuidedVoice } from "../voice-turn.js";

vi.mock("../../../notify/desktop.js", () => ({ sendDesktopNotification: vi.fn() }));
const at = "2026-01-01T00:00:00.000Z";
const now = "2026-01-01T01:00:00.000Z";
beforeEach(() => {
  vi.stubEnv("GIGRADAR_DB_PATH", ":memory:");
  for (const n of [1, 2]) {
    getDb().prepare(`INSERT INTO gigs(key,source_id,external_id,title,company,url,first_seen,last_seen)
      VALUES (?, 'board', ?, 'Engineer', ?, 'https://jobs.example/x', ?, ?)`).run(`board:${n}`, String(n), `Acme${n}`, at, at);
    getDb().prepare(`INSERT INTO apply_browser_reports(report_id,platform,gig_key,observed_at,status,reason)
      VALUES (?, 'p', ?, ?, 'blocked', 'captcha')`).run(`r${n}`, `board:${n}`, `2026-01-01T00:0${n}:00.000Z`);
  }
  startGuidedSession({ now });
});
afterEach(() => { closeDb(); vi.unstubAllEnvs(); });

it("marks only the owner's step on done, goes back, and passes talk to the agent", () => {
  expect(guidedVoiceTurn("done", { now }).say).toMatch(/^Step 1 is the agent's/);
  expect(getGuidedSession()!.view.currentStep?.id).toBe("fill");
  expect(guidedVoiceTurn("what is this company?", { now })).toMatchObject({ forAgent: "what is this company?", say: "" });
  // Owner's step after the agent fills.
  const state = getGuidedSession()!;
  expect(state.view.application?.gigKey).toBe("board:1");
});

it("talks the owner through a park and a skip with a fake adapter", async () => {
  const heard = ["repeat", "park", "what pay?", "skip", "anything"];
  const said: string[] = [];
  await runGuidedVoice({ say: async t => { said.push(t); }, listen: async () => heard.shift() ?? null }, {
    now, onTalk: async () => "The agent answers.",
  });
  expect(said[0]).toMatch(/^Acme1, Engineer\./);
  expect(said[1]).toBe(said[0]);
  expect(said[2]).toMatch(/^Parked Acme1 for later\. Acme2/);
  expect(said[3]).toBe("The agent answers.");
  expect(said[4]).toMatch(/^Skipped Acme2\. Every waiting application is finished\./);
  expect(heard).toEqual(["anything"]);
});
