// #292 (GoFractional part): past jobs, matched by their Job ID, and a
// verification challenge that becomes a needs-human item and is retried.
// Invented data; the "page" is a saved fixture.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseHTML } from "linkedom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import type { Config } from "../../types.js";

const withBrowserSessionMock = vi.fn();
vi.mock("../../auth/browser-session.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../auth/browser-session.js")>(),
  withBrowserSession: (...args: unknown[]) => withBrowserSessionMock(...args),
}));

import { runDailyTrackerSync } from "../../../scheduler/daily-trackers.js";
import { VerificationChallengeError } from "../../sources/verification-challenge.js";
import { listGigs } from "../../store/index.js";
import { latestTrackerRuns } from "../../store/tracker-runs.js";
import { gofractionalTracker, jobIdFromGoFractionalUrl, scrapeApplicationStatuses } from "../gofractional.js";
import { importTrackerRows } from "../import.js";
import { registerAllTrackers } from "../register-all.js";
import { seedApplication, seedGig, stageOf, useTrackerDb } from "./tracker-test-helpers.js";

useTrackerDb();

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const OPEN = fs.readFileSync(path.join(FIXTURES, "gofractional-past-jobs.html"), "utf8");

/** The fixture as a browser shows it first: past jobs collapsed, shown only once the button is pressed (`opens: false`: never). */
function workPage(opts: { opens: boolean; reported?: number }) {
  const { document } = parseHTML(OPEN.replace("Past jobs (2)", `Past jobs (${opts.reported ?? 2})`));
  const button = document.querySelector("section button")!;
  const list = document.querySelector("section ul")!;
  const hidden = list.innerHTML;
  list.innerHTML = "";
  button.setAttribute("aria-expanded", "false");
  let pressed = 0;
  (button as unknown as { click(): void }).click = () => {
    pressed += 1;
    if (!opts.opens) return;
    button.setAttribute("aria-expanded", "true");
    list.innerHTML = hidden;
  };
  const page = {
    waitForLoadState: async () => undefined,
    waitForSelector: async () => undefined,
    waitForTimeout: async () => undefined,
    evaluate: async (script: string) => (new Function("document", "window", `return ${script};`) as (d: unknown, w: unknown) => unknown)(document, {}),
  } as unknown as Page;
  return { page, pressed: () => pressed };
}

beforeEach(() => {
  withBrowserSessionMock.mockReset();
});

describe("past jobs", () => {
  it("are read with their Job ID, label and updated text, next to the table rows", () => {
    expect(gofractionalTracker.parse!(OPEN)).toEqual([
      { company: "Northwind Robotics", title: "Fractional CTO", stageLabel: "Applied", updatedText: "3 days ago" },
      { company: "Confidential Healthcare Company", title: "Head of Data", stageLabel: "Not selected", jobId: "1a2b3c4d", list: "past", updatedText: "Updated 2 months ago", rate: "$150/hr", hours: "20 hrs/week" },
      { company: "Stealth Startup", title: "Fractional VP Engineering", stageLabel: "Job closed", jobId: "9z8y7x6w", list: "past", updatedText: "Updated 5 months ago", rate: "$200/hr", hours: "10 hrs/week" },
    ]);
  });

  it("are opened before the page is read", async () => {
    const { page, pressed } = workPage({ opens: true });
    const rows = await scrapeApplicationStatuses(page);
    expect(pressed()).toBe(1);
    expect(rows.map((r) => r.jobId ?? null)).toEqual([null, "1a2b3c4d", "9z8y7x6w"]);
  });

  it("throw when the page reports more past jobs than could be read", async () => {
    await expect(scrapeApplicationStatuses(workPage({ opens: false, reported: 6 }).page)).rejects.toThrow(/read 0 of 6 reported past jobs: "Past jobs \(6\)" is collapsed/);
  });

  it("match the scanned gig by Job ID, whatever name the board gives the company", () => {
    // The public listing names the real company; the past job hides it.
    const rejected = seedGig({ sourceId: "gofractional", externalId: "head-of-data-1a2b3c4d", title: "Head of Data & Analytics", company: "Lakeshore Analytics", url: "https://www.gofractional.com/job/head-of-data-1a2b3c4d" });
    const closed = seedGig({ sourceId: "mail-digest", externalId: "d-4", title: "VP Engineering (Fractional)", company: "Harbor Labs", url: "https://www.gofractional.com/job/fractional-vp-engineering-9Z8Y7X6W?utm_source=mail" });
    seedApplication(rejected);
    seedApplication(closed);

    const result = importTrackerRows("gofractional", { html: OPEN });

    expect(result.moved.map((m) => [m.gigKey, m.to, m.label])).toEqual([[rejected, "rejected", "Not selected"], [closed, "expired", "Job closed"]]);
    expect(result.unknownLabels).toEqual([]);
    expect([stageOf(rejected), stageOf(closed)]).toEqual(["rejected", "expired"]);
    // Only the table row, which nothing matched, became a gig.
    expect(listGigs()).toHaveLength(3);
  });

  it("read the job id out of a public job URL's slug", () => {
    expect(jobIdFromGoFractionalUrl("https://www.gofractional.com/job/head-of-data-1A2B3C4D")).toBe("1a2b3c4d");
    expect(jobIdFromGoFractionalUrl("https://www.gofractional.com/job/acme-jobs")).toBeUndefined();
    expect(jobIdFromGoFractionalUrl("https://jobs.example.com/job/head-of-data-1a2b3c4d")).toBeUndefined();
  });
});

describe("a human-verification challenge", () => {
  const config = { sources: [{ id: "gofractional", enabled: true, settings: { sessionStatePath: "/fake/gf.json" } }] } as unknown as Config;

  it("becomes a needs-human item with the URL, and the next day's run retries and succeeds", async () => {
    registerAllTrackers();
    withBrowserSessionMock.mockRejectedValueOnce(new VerificationChallengeError("gofractional", "https://app.gofractional.com/work"));
    const first = await runDailyTrackerSync({ config, timezone: "UTC", now: "2026-12-01T09:00:00Z" });
    expect(first?.needsHuman).toMatchObject([{ trackerId: "gofractional", pageUrls: ["https://app.gofractional.com/work"] }]);
    expect(first?.synced).toEqual([]);
    expect(latestTrackerRuns().map((r) => [r.trackerId, r.last.outcome, r.lastOk])).toEqual([["gofractional", "needs-sign-in", null]]);

    withBrowserSessionMock.mockResolvedValueOnce([{ company: "Northwind Robotics", title: "Fractional CTO", stageLabel: "Applied" }]);
    const second = await runDailyTrackerSync({ config, timezone: "UTC", now: "2026-12-02T09:00:00Z" });
    expect(second?.needsHuman).toEqual([]);
    expect(second?.synced).toEqual(["gofractional"]);
    expect(second?.new).toBe(1);
    expect(latestTrackerRuns()[0]?.last.outcome).toBe("ok");
  });
});
