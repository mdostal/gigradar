// check_submit on a job gigradar has no gig for (PANT-3102): it judges the
// job as a transient gig through assessGig() and keeps nothing; only
// record_application inserts the gig. Every company, id and URL is invented.
import { describe, expect, it, vi } from "vitest";

vi.mock("../../lib/notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

import { saveConfig } from "../../lib/config/save.js";
import { getDb, getGig } from "../../lib/store/index.js";
import { callTool, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const ASHBY = "https://jobs.ashbyhq.com/southwind/9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d";

interface Check {
  allowed: boolean;
  key: string | null;
  assessment?: "full" | "title-only";
  mode: string | null;
  fit: { allowed: boolean; reasons: string[] };
  policy: { allowed: boolean; reasons: string[] };
}

function setup(submitPolicy: Record<string, unknown>) {
  const doc = validConfigDoc({ submitPolicy, applyProfile: { email: "a@example.com" } });
  const groups = doc.groups as Record<string, unknown>[];
  groups[0]!.roleArea = { coreTitles: ["Head of Data"], keywords: [], redKeywords: ["Sales"] };
  saveConfig(doc);
}

function counts() {
  const db = getDb();
  const n = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return { gigs: n("gigs"), decisions: n("autofire_decisions") };
}

async function check(title: string, url = ASHBY): Promise<Check> {
  return parseJsonResult(await callTool("check_submit", { url, title, company: "Southwind Labs" })) as Check;
}

describe("check_submit on a job with no stored gig", () => {
  it("leaves the gigs and autofire_decisions counts unchanged and judges the job on assessGig's tier", async () => {
    setup({ default: "graduated" });
    const before = counts();
    const green = await check("Head of Data");
    expect(counts()).toEqual(before);
    expect(green).toMatchObject({ key: null, assessment: "title-only", mode: "graduated" });
    // assessGig gave the transient gig a real tier: green clears the graduated tier check.
    expect(green.fit.reasons.some((r) => r.startsWith("tier check failed"))).toBe(false);

    const red = await check("Sales Lead", "https://jobs.ashbyhq.com/southwind/1b2c3d4e-0000-4a3b-9c2d-1e0f9a8b7c6d");
    expect(counts()).toEqual(before);
    expect(red.fit.reasons).toContain('tier check failed: tier is "red", not "green"');
  });

  it("still applies the non-green block under graduated", async () => {
    setup({ default: "graduated" });
    // No core title, keyword or red keyword hit: the keyword tier is yellow.
    const yellow = await check("Data Platform Lead");
    expect(yellow.allowed).toBe(false);
    expect(yellow.fit.allowed).toBe(false);
    expect(yellow.fit.reasons).toContain('tier check failed: tier is "yellow", not "green"');
  });

  it("says title-only without a description, and record_application on the same URL still inserts the gig", async () => {
    setup({ default: "auto" });
    const before = counts();
    const verdict = await check("Head of Data");
    expect(verdict.assessment).toBe("title-only");
    expect(counts().gigs).toBe(before.gigs);

    const recorded = parseJsonResult(await callTool("record_application", {
      atsUrl: ASHBY, title: "Head of Data", company: "Southwind Labs", channel: "ashby",
      resumeUsed: null, answersUsed: null, confirmation: null,
    })) as { gigKey: string };
    expect(counts().gigs).toBe(before.gigs + 1);
    expect(getGig(recorded.gigKey)).toMatchObject({ title: "Head of Data", company: "Southwind Labs" });

    // Now stored: check_submit names it and gives no transient assessment.
    const stored = await check("Head of Data");
    expect(stored.key).toBe(recorded.gigKey);
    expect(stored.assessment).toBeUndefined();
  });
});
