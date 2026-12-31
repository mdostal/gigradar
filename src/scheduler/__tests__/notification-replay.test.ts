// PANT-4782: a week of the faults that used to pop up again and again,
// replayed through the real scan cycle, status sync, mailbox read and
// delivery tick on a set clock. None of it may interrupt; each kind may
// take at most one line of a day's summary.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Cron } from "croner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sweepMailbox } from "../../lib/inbox/mailboxes.js";
import type { DesktopNotification } from "../../lib/notify/desktop.js";
import { listNotificationEvents } from "../../lib/notify/events.js";
import { listIssues, raiseIssue } from "../../lib/notify/issues.js";
import { closeDb } from "../../lib/store/db.js";
import { registerTracker } from "../../lib/trackers/tracker.js";
import type { Config } from "../../lib/types.js";
import { runDailyTrackerSync } from "../daily-trackers.js";
import { startScheduler, type SchedulerHandle } from "../index.js";

const HOUR = 3_600_000;
const START = Date.parse("2026-12-24T00:00:00Z");
const DAYS = 8;
/** Hours since the start at which each scan met the fault. Scans run every four hours, and the next one worked. */
const LINKEDIN_429 = [8, 36, 80, 124, 168];
const GOFRACTIONAL_CHECK = [12, 60, 104, 152];
const SLOW_SOURCE = [16, 88];
const MAILBOX_DOWN_DAYS: Record<string, number[]> = { "mail-one": [1, 4], "mail-two": [2] };

const config = {
  profile: { name: "Test User", roles: [], skills: [], timezone: "UTC" },
  groups: [],
  schedule: "0 */4 * * *",
  sources: [
    { id: "linkedin", enabled: true }, { id: "gofractional", enabled: true }, { id: "slow-board", enabled: true },
    { id: "replay-board", enabled: true, settings: { sessionStatePath: "/invented/session.json" } },
    { id: "mail-one", kind: "imap-mailbox", enabled: true, settings: {} }, { id: "mail-two", kind: "imap-mailbox", enabled: true, settings: {} },
  ],
} as unknown as Config;

let dir: string;
let handle: SchedulerHandle | undefined;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-notification-replay-"));
  closeDb();
  vi.stubEnv("XDG_DATA_HOME", dir);
  fs.mkdirSync(path.join(dir, "gigradar"), { recursive: true });
  fs.writeFileSync(path.join(dir, "gigradar", "config.json"), JSON.stringify(config), { mode: 0o600 });
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => {
  handle?.stop();
  handle = undefined;
  closeDb();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

it("24 to 31 December: no popup for any of it, and at most one summary line for each kind a day", async () => {
  registerTracker({
    id: "replay-board", label: "Replay Board", auth: "browser-session", listUrl: "https://replay-board.example.com/applications",
    labels: { open: { stage: "applied" } }, fetchApplications: async () => [],
  });
  const sent: DesktopNotification[] = [];
  const met = { "Source fetch failed": 0, "Needs sign-in": 0, sync: 0, mailbox: 0 };
  handle = startScheduler({
    loadConfigFn: () => config, exitFn: vi.fn(), now: () => Date.now(),
    notifyFn: async (n: DesktopNotification) => { sent.push(n); },
    runRadarFn: async (cycle: Config) => {
      const hour = (Date.now() - START) / HOUR;
      const errors: { sourceId: string; message: string; needsVerification?: boolean; blockedUrl?: string; outcome?: "needs-sign-in" }[] = [];
      const scanned = (id: string) => cycle.sources.some((s) => s.id === id);
      if (LINKEDIN_429.includes(hour) && scanned("linkedin")) errors.push({ sourceId: "linkedin", message: "HTTP 429 from https://www.linkedin.com/jobs-guest/api" });
      if (SLOW_SOURCE.includes(hour) && scanned("slow-board")) errors.push({ sourceId: "slow-board", message: "timed out after 300000ms" });
      if (GOFRACTIONAL_CHECK.includes(hour) && scanned("gofractional")) {
        errors.push({ sourceId: "gofractional", message: "verification page", needsVerification: true, blockedUrl: "https://www.gofractional.com/", outcome: "needs-sign-in" });
      }
      for (const e of errors) met[e.needsVerification ? "Needs sign-in" : "Source fetch failed"]++;
      return { results: [], passed: [], errors, newlyInsertedKeys: [] };
    },
  } as unknown as Parameters<typeof startScheduler>[0]);

  for (let quarter = 0; quarter < DAYS * 96; quarter++) {
    const now = START + quarter * 15 * 60_000;
    vi.setSystemTime(now);
    const day = Math.floor(quarter / 96);
    if (quarter % 16 === 0) await (handle.getJob() as Cron).trigger();
    if (quarter % 96 === 24) {
      const summary = await runDailyTrackerSync({ config, timezone: "UTC", now: new Date(now).toISOString() });
      expect(summary).toMatchObject({ moved: 0, new: 0, unmatched: 0 });
      met.sync++;
    }
    if (quarter % 96 === 28) {
      for (const [id, down] of Object.entries(MAILBOX_DOWN_DAYS)) {
        const result = await sweepMailbox(config.sources.find((s) => s.id === id)!, new Set(), {
          now, sweepImap: async () => { if (down.includes(day)) throw new Error("connect ETIMEDOUT"); return `${id}@example.test`; },
        });
        if (result.outcome !== "ok") met.mailbox++;
      }
    }
    if (quarter === 3 * 96 + 40) await raiseIssue({ severity: "error", source: "scheduler:auto-draft", title: "Auto-draft failed", message: "database is locked" });
    await (handle.getNotifyJob() as Cron).trigger();
  }

  // The faults really were replayed, and every one was written down.
  expect(met).toEqual({ "Source fetch failed": 7, "Needs sign-in": 4, sync: 8, mailbox: 3 });
  const stored = listIssues({}).map((i) => i.title);
  expect(stored.filter((t) => t === "Source fetch failed")).toHaveLength(7);
  expect(stored.filter((t) => t === "Needs sign-in")).toHaveLength(4);
  expect(stored).toEqual(expect.arrayContaining(["Application status sync summary", "Auto-draft failed"]));
  expect(listIssues({}).filter((i) => i.title === "Application status sync summary").every((i) => i.severity !== "error")).toBe(true);

  expect(listNotificationEvents({ limit: 500 }).filter((e) => e.outcome === "popup")).toEqual([]);
  // The one thing worth a line is the draft that failed: one quiet summary in eight days.
  expect(sent.map((n) => [n.title, n.body])).toEqual([["Your daily summary", "Auto-draft failed"]]);
}, 60_000);

it("a source that stays down is told once, then stays quiet until it has worked and failed again", async () => {
  const sent: { at: number; n: DesktopNotification }[] = [];
  const downUntil = 5 * 24;
  const downAgainFrom = 6 * 24;
  handle = startScheduler({
    loadConfigFn: () => config, exitFn: vi.fn(), now: () => Date.now(),
    notifyFn: async (n: DesktopNotification) => { sent.push({ at: (Date.now() - START) / HOUR, n }); },
    runRadarFn: async (cycle: Config) => {
      const hour = (Date.now() - START) / HOUR;
      const down = ((hour >= 10 && hour < downUntil) || hour >= downAgainFrom + 10) && cycle.sources.some((s) => s.id === "linkedin");
      return { results: [], passed: [], errors: down ? [{ sourceId: "linkedin", message: "HTTP 429" }] : [], newlyInsertedKeys: [] };
    },
  } as unknown as Parameters<typeof startScheduler>[0]);
  for (let quarter = 0; quarter < DAYS * 96; quarter++) {
    vi.setSystemTime(START + quarter * 15 * 60_000);
    if (quarter % 16 === 8) await (handle.getJob() as Cron).trigger();
    await (handle.getNotifyJob() as Cron).trigger();
  }
  // Both outages begin at 10:00.
  expect(sent.map(({ at, n }) => ({ at, title: n.title, body: n.body, url: n.action?.url }))).toEqual([24, downAgainFrom + 24].map((lasted) => ({
    at: lasted + 10, title: "LinkedIn has not worked for 24 hours", body: "New gigs there are being missed. Retries have not helped.",
    url: "http://127.0.0.1:3000/issues?source=linkedin&channel=scan",
  })));
}, 60_000);
