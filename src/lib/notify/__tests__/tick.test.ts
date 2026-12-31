import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addProfile, pauseProfile } from "../../profiles/registry.js";
import { closeDb } from "../../store/db.js";
import { runInProfile } from "../../store/profile-context.js";
import type { DesktopNotification } from "../desktop.js";
import { recordNotificationEvent } from "../events.js";
import { startBackupNotifications, tickNotifications } from "../tick.js";

let home = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "gigradar-tick-"));
  vi.stubEnv("XDG_DATA_HOME", home);
  vi.stubEnv("GIGRADAR_DB_PATH", "");
  vi.stubEnv("GIGRADAR_CONFIG_PATH", "");
  vi.stubEnv("GIGRADAR_PROFILE", "");
  vi.stubEnv("GIGRADAR_DISABLE_NOTIFICATIONS", "");
});
afterEach(() => {
  vi.useRealTimers();
  closeDb();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const other = (label: string) => addProfile({
  label, person: { name: label, roles: ["Data engineer"], skills: ["Python"], timezone: "UTC" },
  groups: [{ id: "g", label: "Contract", needs: { freshStageOnly: false, remoteOnly: false, engagementProfiles: [
    { id: "contract", label: "Contract", types: ["contract"], minRate: 50, highRate: 100, maxHours: 40, maxHoursAtHighRate: 40, rateUnit: "hour" },
  ] } }],
  consent: { mayShare: ["name"] },
});
const noon = new Date("2026-12-01T18:00:00.000Z");
const later = (minutes: number) => new Date(noon.getTime() + minutes * 60_000);
const record = (key: string) => recordNotificationEvent({ key, kind: "call-soon", title: key, body: "" }, { now: noon.toISOString() });
const send = async (_: DesktopNotification) => {};
const titles = async (opts: Parameters<typeof tickNotifications>[0]) => (await tickNotifications({ send, ...opts })).map((n) => n.title);

it("serves every active search profile and says whose it is", async () => {
  const sam = other("Sam"), resting = other("Resting");
  record("mine");
  runInProfile(sam.id, () => record("theirs"));
  runInProfile(resting.id, () => record("paused"));
  pauseProfile(resting.id);
  expect(await titles({ now: noon })).toEqual(["mine", "Sam: theirs"]);
});

it("one profile's failure does not silence the others", async () => {
  const sam = other("Sam");
  record("mine");
  runInProfile(sam.id, () => record("theirs"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const seen: string[] = [];
  await tickNotifications({ now: noon, send: async (n) => { seen.push(n.title); if (n.title === "mine") throw new Error("no display"); } });
  expect(seen).toEqual(["mine", "Sam: theirs"]);
  expect(warn).toHaveBeenCalledTimes(1);
});

it("the dashboard steps in when no scheduler runs, and only then", async () => {
  record("no scheduler");
  expect(await titles({ now: noon, backup: true })).toEqual(["no scheduler"]);
  await tickNotifications({ now: noon, send });
  record("scheduler alive");
  expect(await titles({ now: later(4), backup: true })).toEqual([]);
  expect(await titles({ now: later(6), backup: true })).toEqual(["scheduler alive"]);
});

it("a stand-in that may not show popups leaves them for one that may", async () => {
  record("kept");
  vi.stubEnv("GIGRADAR_DISABLE_NOTIFICATIONS", "1");
  expect(await titles({ now: noon, backup: true })).toEqual([]);
  vi.stubEnv("GIGRADAR_DISABLE_NOTIFICATIONS", "");
  expect(await titles({ now: noon, backup: true })).toEqual(["kept"]);
});

it("the stand-in's timer never keeps a process alive", () => {
  const timer = startBackupNotifications();
  expect(timer.hasRef()).toBe(false);
  clearInterval(timer);
});
