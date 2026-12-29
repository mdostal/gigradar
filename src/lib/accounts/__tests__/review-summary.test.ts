import { afterAll, afterEach, expect, it } from "vitest";
import { openIsolatedDb } from "../../store/db.js";
import { recordProfileSnapshots } from "../../store/profile-snapshots.js";
import { saveWeeklyReview } from "../../store/weekly-reviews.js";
import { reviewSummary } from "../review-summary.js";

const account = { id: "mine", platform: "linkedin", profileUrl: "https://linkedin.com/in/me?secret=yes" };
const raw = { accounts: [account], profile: { timezone: "America/New_York" },
  weeklyReview: { day: "monday", time: "09:00", cdpUrl: "secret" } };
const now = new Date("2026-12-21T14:00:00Z");
const takenAt = now.toISOString();
const slot = "2026-12-21";
const db = openIsolatedDb();
afterAll(() => db.close());
const opts = { db, trackers: [], now };
afterEach(() => db.exec("DELETE FROM weekly_reviews; DELETE FROM profile_snapshots"));

it("previews an unscheduled install without exposing private settings or changing config", () => {
  const input = { accounts: raw.accounts, platformAliases: { linkedin: { aliases: ["my-feed"] } },
    sources: [{ id: "my-feed" }, { id: "linkedin-feed" }, { id: "dice" }, { id: "off", enabled: false },
      { id: "inbox", kind: "gmail-digest" }, { id: "mail", kind: "imap-mailbox" },
      ...["one", "two"].map((id) => ({ id, kind: "workday", settings: { host: id + ".wd5.myworkdayjobs.com" } }))] };
  const before = structuredClone(input);
  const result = reviewSummary(input, { db, trackers: [{ id: "indeed", sourceId: "indeed" }] });
  expect(result).toMatchObject({ schedule: { state: "never configured", nextDue: null }, lastReview: null,
    disabledSources: ["off"], platforms: [
      { platform: "linkedin", state: "registered", sourceIds: ["my-feed", "linkedin-feed"] },
      { platform: "dice", state: "missing account" },
      { platform: "workday", sourceIds: ["one", "two"] },
      { platform: "indeed", state: "tracker only", accountIds: [] },
    ] });
  expect(result.coverage[0]?.lastCapture).toEqual({ profile: null, platform: null });
  expect(result.coverage[0]?.pages.length).toBeGreaterThan(0);
  expect(JSON.stringify(result)).not.toContain("secret");
  expect(input).toEqual(before);
});

it("reports the outstanding local slot only once due", () => {
  expect(reviewSummary(raw, { ...opts, now: new Date(+now - 1) }).schedule.state).toBe("scheduled");
  expect(reviewSummary(raw, opts).schedule).toMatchObject({ state: "overdue", nextDue: slot + "T09:00" });
});

it.each([false, true])("checks profile fields in the review window (populated %s)", (populated) => {
  saveWeeklyReview({ slot, takenAt, improvementIdeas: [], accounts: [{
    accountId: account.id, platform: account.platform, label: "Me", changes: [], findings: [], suggestions: [],
  }] }, [], opts);
  const base = { accountId: account.id, platform: account.platform, view: "public" as const };
  recordProfileSnapshots([
    { ...base, takenAt, fields: populated ? { headline: "Developer" } : { skills: [] } },
    { ...base, takenAt: new Date(+now + 1000).toISOString(), fields: { headline: "Later" } },
  ], opts);
  const result = reviewSummary(raw, opts);
  expect(result).toMatchObject({ status: populated ? "complete" : "partial",
    schedule: { nextDue: "2026-12-28T09:00" }, lastReview: { slot },
    coverage: [{ lastCapture: { profile: new Date(+now + 1000).toISOString() }, profileFields: populated ? 1 : 0 }] });
  expect(result.coverage[0]?.pages.some((p) => p.kind === "profile")).toBe(!populated);
});
