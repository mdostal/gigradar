import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { expect, it, vi } from "vitest";
import { listApplicationLedger } from "../../store/index.js";
import type { TrackerRow } from "../tracker.js";
import { axialTracker } from "../axialsearch.js";
import { importTrackerRows } from "../import.js";
import { historyOf, useTrackerDb } from "./tracker-test-helpers.js";

useTrackerDb();
const first = readFileSync(new URL("./fixtures/axial-applications.html", import.meta.url), "utf8");
const pages = [1, 2, 3].map(n => first.replaceAll("-1", "-"+n).replace("Page 1", "Page "+n)
  .replace("Submitted", ["Submitted", "Interview", "Rejected"][n - 1]!));
const extract = new Function("document", "return " + axialTracker.extractorScript);
const rows: TrackerRow[] = pages.flatMap(html => extract(parseHTML(html).document));
const session = vi.hoisted(() => vi.fn());
vi.mock("../../auth/browser-session.js", () => ({ withBrowserSession: session }));

it.each([
  ["Sep 12, 2026", "2026-09-12T00:00:00.000Z"],
  ["09/12/2026", "2026-09-12T00:00:00.000Z"],
  ["2026-09-12", "2026-09-12T00:00:00.000Z"],
  ["2026-09-12T23:30:00-05:00", "2026-09-13T04:30:00.000Z"],
])("preserves the application date or instant for %s", (value, expected) => {
  const html = first.replace("Applied on Sep 12, 2026", `<time datetime="${value}"></time>`);
  expect(extract(parseHTML(html).document)[0].appliedAt).toBe(expected);
});

it("imports a rendered three-page tab and keeps equal roles and dates separate on replay", () => {
  expect(rows[0]).toMatchObject({ title: "Director", appliedAt: "2026-09-12T00:00:00.000Z",
    applicationUrl: "https://axialsearch.com/applications/app-1", jobUrl: "https://axialsearch.com/jobs/role-1" });
  const result = importTrackerRows("axialsearch", { rows });
  expect(result.found.map(r => r.stage)).toEqual(["applied", "interview", "rejected"]);
  const history = result.found.map(r => historyOf(r.gigKey));
  expect(importTrackerRows("axialsearch", { rows }).current).toHaveLength(3);
  expect(result.found.map(r => historyOf(r.gigKey))).toEqual(history);
  expect(listApplicationLedger()).toHaveLength(3);
  expect(() => importTrackerRows("axialsearch", { rows: [rows[0], rows[2]] })).toThrow(/incomplete/);
  expect(listApplicationLedger()).toHaveLength(3);
});

it("reports ambiguous rows and distinguishes signed out, preferences, incomplete and confirmed empty", () => {
  const read = (html: string) => importTrackerRows("axialsearch", { html });
  expect(() => read('<input type="password">')).toThrow(/signed out/);
  expect(() => read(first.replace("false", "true"))).toThrow(/Applications tab/);
  expect(() => read(first)).toThrow(/incomplete/);
  expect(read("<main data-applications>No applications yet</main>").rows).toBe(0);
  const unknown = { title: "Director", stageLabel: "Withdrawn" };
  expect(importTrackerRows("axialsearch", { rows: [unknown, unknown] }).unmatched).toHaveLength(2);
  expect(listApplicationLedger()).toEqual([]);
});

it("advances the signed-in tab and refuses a skipped page", async () => {
  let index = 0;
  const next = { evaluate: async () => true, click: async () => index++, or: () => next };
  const page = {
    url: () => axialTracker.listUrl, waitForLoadState: async () => {},
    getByRole: () => ({ evaluate: async () => true, click: async () => {} }), locator: () => ({ getByRole: () => next }),
    content: async () => pages[index],
  };
  session.mockImplementation((_options, run) => run(page));
  const fetch = () => axialTracker.fetchApplications!({ id: "axialsearch", enabled: true });
  expect(await fetch()).toEqual(rows);
  index = 0;
  next.click = async () => index += 2;
  await expect(fetch()).rejects.toThrow(/incomplete/);
});

it("derives identity from job links on JSON imports and leaves an ambiguous withdrawal for review", () => {
  const linked = rows.map(({ jobUrl, title, appliedAt }) => ({ jobUrl, title, appliedAt, stageLabel: "Submitted" }));
  expect(importTrackerRows("axialsearch", { rows: linked }).found).toHaveLength(3);
  const result = importTrackerRows("axialsearch", { rows: [{ title: "Director", stageLabel: "Withdrawn" }] });
  expect(result.unmatched[0]?.reason).toBe("ambiguous");
  expect(listApplicationLedger().map(row => row.stage)).toEqual(["applied", "applied", "applied"]);
});
