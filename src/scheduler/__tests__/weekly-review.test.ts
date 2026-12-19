import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { registerPlatform } from "../../lib/accounts/platforms.js";
import { runWeeklyReview } from "../../lib/accounts/weekly-review.js";
import * as credentials from "../../lib/config/env-store.js";
import { ConfigSchema } from "../../lib/config/schema.js";
import { listApplicationDue } from "../../lib/store/application-due.js";
import { recordNetworkingOpportunity } from "../../lib/store/networking.js";
import { getWeeklyReview, listOpenReviewActions } from "../../lib/store/weekly-reviews.js";
import { callTool, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "../../mcp/__tests__/mcp-test-helpers.js";
import { startScheduler } from "../index.js";
import { runDueWeeklyReview } from "../weekly-review.js";

useIsolatedGigradarHome();

const home = "https://juniper-board.example.test/";
registerPlatform({
  id: "juniper-board", label: "Juniper Board", home,
  sourceIds: [], trackerIds: [], profilePages: [],
  programPages: [{ label: "Programs", url: home + "programs", confirmed: true }],
  notificationPages: [{ label: "Notifications", url: home + "notifications", confirmed: true }],
});
const profileHtml = readFileSync(new URL("./fixtures/weekly-review/profile.html", import.meta.url), "utf8");
function watchHtml(file: string) {
  return readFileSync(new URL(`../../mcp/__tests__/fixtures/platform-watch/${file}.html`, import.meta.url), "utf8");
}

it("runs the whole weekly job against saved pages and keeps action status across reviews", async () => {
  vi.spyOn(credentials, "resolveLlmCredential").mockReturnValue(undefined);
  const raw = validConfigDoc({
    profile: { name: "Rowan Example", roles: ["Fractional CTO"], skills: [], timezone: "America/Chicago",
      homeBase: { city: "New Harbor", lat: 0, lng: 0 } },
    accounts: [
      { id: "juniper", platform: "juniper-board", profileUrl: home + "rowan", editUrl: home + "edit" },
      { id: "other", platform: "juniper-board", profileUrl: home + "other" },
    ],
    weeklyReview: { day: "monday", time: "09:00", cdpUrl: "env:INVENTED_CDP" },
  });
  const config = ConfigSchema.parse(raw);
  recordNetworkingOpportunity({
    sourceRef: "invented-event", kind: "event", title: "Juniper roundtable", platform: "juniper-board",
    date: "2026-12-30", url: home + "roundtable", people: [],
  });
  let now = Date.parse("2026-12-07T14:59:00Z");
  let profile = profileHtml;
  let watch = watchHtml("week-one");
  const captureHtml = vi.fn<NonNullable<Parameters<typeof runWeeklyReview>[0]["captureHtml"]>>(async (page, context) => {
    if (context.account.id === "other") throw new Error("Invented extractor failure");
    return page.kind === "profile" ? profile : watch;
  });
  const handle = startScheduler({
    loadConfigFn: () => config, now: () => now,
    runDueWeeklyReviewFn: (cfg, date) => runDueWeeklyReview(cfg, date,
      (input) => runWeeklyReview({ ...input, captureHtml }), () => raw),
  });
  const job = handle.getWeeklyReviewJob()!;
  try {
    await job.trigger();
    expect(captureHtml).not.toHaveBeenCalled();
    now += 60_000;
    await job.trigger();
    expect(captureHtml).toHaveBeenCalledTimes(8);
    expect(captureHtml.mock.calls[0]![1].cdpUrl).toBe("env:INVENTED_CDP");
    await job.trigger();
    expect(captureHtml).toHaveBeenCalledTimes(8);
    const first = getWeeklyReview().review!;
    expect(first.slot).toBe("2026-12-07");
    expect(first.accounts[1]!.needsHuman?.pages.map(({ tool }) => tool)).toEqual([
      "import_profile_snapshot", "import_platform_capture", "import_platform_capture", "import_platform_capture",
    ]);
    expect(first.improvementIdeas.some(({ description }) => description.includes("extractor"))).toBe(true);
    const location = first.accounts[0]!.suggestions.find(({ title }) => title.includes("location"))!;
    expect(location).toMatchObject({ proposedText: "New Harbor", url: home + "edit", status: "open" });
    expect(listApplicationDue().find(({ kind }) => kind === "weekly-review")).toBeDefined();
    expect(first.accounts[0]!.suggestions.some(({ title }) => title.includes("roundtable"))).toBe(true);
    const headline = first.accounts[0]!.suggestions.find(({ title }) => title.includes("headline"))!;
    expect(headline).toBeDefined();
    await callTool("set_weekly_review_action_status", { id: location.id, status: "dismissed" });
    await callTool("set_weekly_review_action_status", { id: headline.id, status: "done" });
    expect(listOpenReviewActions().map(({ id }) => id)).not.toContain(location.id);

    watch = watchHtml("week-two");
    now += 7 * 86_400_000;
    await job.trigger();
    const second = getWeeklyReview().review!;
    expect(second.accounts[0]!.suggestions.map(({ id }) => id)).not.toContain(location.id);
    expect(second.accounts[0]!.suggestions.map(({ id }) => id)).not.toContain(headline.id);
    expect(second.accounts[0]!.changes.some(({ description }) => description.includes("Founding alerts changed"))).toBe(true);
    expect(second.improvementIdeas.some(({ url }) => url === home + "perks")).toBe(true);

    profile = profile.replaceAll("Old Creek", "Older Creek");
    now += 7 * 86_400_000;
    await job.trigger();
    expect(getWeeklyReview().review?.accounts[0]!.suggestions).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: location.title, status: "open" }),
      expect.objectContaining({ title: headline.title, status: "open" }),
    ]));
    const saved = await callTool("get_weekly_review", { week: first.slot });
    expect(saved.structuredContent).toMatchObject({ review: { slot: first.slot } });
    expect(parseJsonResult(saved)).toMatchObject({ history: expect.arrayContaining([{ slot: first.slot, takenAt: first.takenAt }]) });
  } finally {
    handle.stop();
  }
  expect(job.isStopped()).toBe(true);
});
