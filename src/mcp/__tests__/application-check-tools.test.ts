// check_submit / record_application / mark_draft_submitted across channels
// (#367): one job reached as a board listing, an out-link and the employer
// ATS page is one application. Every company, id and URL is invented.
import { describe, expect, it, vi } from "vitest";

vi.mock("../../lib/notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

import { saveConfig } from "../../lib/config/save.js";
import { getGig, listApplications, recordScan, saveDraft } from "../../lib/store/index.js";
import { callTool, expectToolError, makeGig, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const ATS = "https://boards.greenhouse.io/northwind/jobs/4012345";
const LINKEDIN = "https://www.linkedin.com/jobs/view/3900000001/";
const OUTLINK = `https://jobgether.com/offer/66f0c0ffee/apply?redirect=${encodeURIComponent(ATS)}`;

interface Check {
  allowed: boolean;
  key: string | null;
  alreadyApplied: boolean;
  reasons: string[];
  priorApplications: { gigKey: string; match: string }[];
  resolved: { channel: string; ats: { identity: string } | null } | null;
}

function setup() {
  saveConfig(validConfigDoc({ submitPolicy: { default: "auto" }, applyProfile: { email: "a@example.com" } }));
}

async function recordFirst(): Promise<string> {
  const recorded = parseJsonResult(await callTool("record_application", {
    atsUrl: ATS,
    boardUrl: LINKEDIN,
    title: "Staff Platform Engineer",
    company: "Northwind Robotics",
    channel: "greenhouse",
    resumeUsed: null,
    answersUsed: null,
    confirmation: "Thanks for applying",
  })) as { gigKey: string; atsUrl: string; boardUrl: string };
  expect(recorded).toMatchObject({ atsUrl: ATS, boardUrl: LINKEDIN });
  return recorded.gigKey;
}

describe("record_application by URL", () => {
  it("records against a new gig for the board listing, then the same gig on a retry from the ATS side", async () => {
    setup();
    const key = await recordFirst();
    expect(key.startsWith("import:")).toBe(true);
    const again = parseJsonResult(await callTool("record_application", {
      atsUrl: ATS, channel: "greenhouse", resumeUsed: null, answersUsed: null, confirmation: null,
    })) as { gigKey: string };
    expect(again.gigKey).toBe(key);
    expect(listApplications()).toHaveLength(1);
  });

  it("needs a gigKey or a URL, and a title for a URL gigradar has no gig for", async () => {
    setup();
    expect(expectToolError(await callTool("record_application", { channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null })))
      .toContain("give a gigKey");
    expect(expectToolError(await callTool("record_application", { atsUrl: ATS, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null })))
      .toContain("title");
  });
});

describe("check_submit by URL", () => {
  it.each([
    ["the board out-link", OUTLINK],
    ["the direct ATS URL", `${ATS}?gh_src=careers`],
    ["the board listing", `${LINKEDIN}?trk=mail`],
  ])("%s reports the one earlier application and is not allowed", async (_label, url) => {
    setup();
    const first = await recordFirst();
    const check = parseJsonResult(await callTool("check_submit", { url })) as Check;
    expect(check).toMatchObject({ allowed: false, alreadyApplied: true, key: first });
    expect(check.priorApplications.map((p) => [p.gigKey, p.match])).toEqual([[first, "same-job"]]);
    expect(check.reasons[0]).toContain("already applied: Staff Platform Engineer at Northwind Robotics via greenhouse");
  });

  it("a repost under a new LinkedIn id matches by employer and title", async () => {
    setup();
    const first = await recordFirst();
    const check = parseJsonResult(await callTool("check_submit", {
      url: "https://www.linkedin.com/jobs/view/3900000999/", title: "Staff Platform Engineer (Remote)", company: "Northwind Robotics, Inc.",
    })) as Check;
    expect(check).toMatchObject({ allowed: false, alreadyApplied: true });
    expect(check.key).not.toBe(first);
    expect(check.priorApplications.map((p) => [p.gigKey, p.match])).toEqual([[first, "same-employer-title"]]);
  });

  it("a new job is checked against the policy as a transient gig, with nothing recorded (PANT-3102)", async () => {
    setup();
    await recordFirst();
    const check = parseJsonResult(await callTool("check_submit", {
      url: "https://jobs.ashbyhq.com/southwind/9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d", title: "Head of Data", company: "Southwind Labs",
    })) as Check;
    expect(check.alreadyApplied).toBe(false);
    expect(check.priorApplications).toEqual([]);
    expect(check.key).toBeNull();
    expect(check.resolved).toMatchObject({ channel: "ashby", ats: { identity: "ashby:9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d" } });
  });

  it("a URL gigradar has no gig for and no title is not allowed, and says what to give", async () => {
    setup();
    const check = parseJsonResult(await callTool("check_submit", { url: "https://www.indeed.com/rc/clk?jk=abc123" })) as Check;
    expect(check).toMatchObject({ allowed: false, key: null, alreadyApplied: false });
    expect(check.reasons.at(-1)).toContain("give the job title and company");
    expect(expectToolError(await callTool("check_submit", {}))).toContain("give the gig key, or the job url");
  });
});

describe("mark_draft_submitted with URLs", () => {
  it("stores the channel and the ATS and board URLs, so check_submit on the ATS link finds it", async () => {
    setup();
    const gig = makeGig({ sourceId: "linkedin", externalId: "3900000001", title: "Staff Platform Engineer", url: LINKEDIN });
    recordScan([{ sourceId: "linkedin", gigs: [gig] }]);
    saveDraft("linkedin:3900000001", { coverText: "Dear hiring team, a cover letter long enough to pass review here.", answers: {} });
    parseJsonResult(await callTool("mark_draft_submitted", { key: "linkedin:3900000001", channel: "greenhouse", atsUrl: ATS, boardUrl: LINKEDIN }));
    expect(listApplications()[0]).toMatchObject({ channel: "greenhouse", atsUrl: ATS, boardUrl: LINKEDIN });
    const check = parseJsonResult(await callTool("check_submit", { url: OUTLINK })) as Check;
    expect(check.priorApplications.map((p) => p.gigKey)).toEqual(["linkedin:3900000001"]);
  });
});

describe("no company read from a board URL (#475)", () => {
  it("a no-company listing on a board is not a duplicate of another, and its gig gets no company", async () => {
    setup();
    parseJsonResult(await callTool("record_application", {
      boardUrl: "https://www.fractionaljobs.io/jobs/fractional-cto-at-stealth-fintech", title: "Fractional CTO", channel: "fractionaljobs",
      resumeUsed: null, answersUsed: null, confirmation: null,
    }));
    const check = parseJsonResult(await callTool("check_submit", { url: "https://www.fractionaljobs.io/jobs/fractional-cto-at-health-startup", title: "Fractional CTO" })) as Check;
    expect(check.alreadyApplied).toBe(false);
    const upwork = parseJsonResult(await callTool("record_application", {
      boardUrl: "https://www.upwork.com/jobs/~0123456789", title: "Fractional CTO", channel: "upwork",
      resumeUsed: null, answersUsed: null, confirmation: null,
    })) as { gigKey: string };
    expect(getGig(upwork.gigKey)?.company ?? null).toBeNull();
  });
});

describe("aliasUrls (#475)", () => {
  const MARKET = "https://marketplace.example/jobs/northwind-staff-platform-42";
  const RECRUITER_POST = "https://www.linkedin.com/jobs/view/3900000777/";

  it("record_application's aliases make a later check_submit on a recruiter's repost find the application", async () => {
    setup();
    const recorded = parseJsonResult(await callTool("record_application", {
      boardUrl: MARKET, title: "Staff Platform Engineer", company: "Northwind Robotics", channel: "marketplace",
      resumeUsed: null, answersUsed: null, confirmation: null, aliasUrls: [RECRUITER_POST],
    })) as { gigKey: string };
    const check = parseJsonResult(await callTool("check_submit", { url: RECRUITER_POST, title: "Platform Lead", company: "Talent Partners" })) as Check;
    expect(check).toMatchObject({ allowed: false, alreadyApplied: true });
    expect(check.priorApplications.map((p) => [p.gigKey, p.match])).toEqual([[recorded.gigKey, "same-job"]]);
  });

  it("check_submit's aliases link a repost to the page it reposts", async () => {
    setup();
    const recorded = parseJsonResult(await callTool("record_application", {
      boardUrl: MARKET, title: "Staff Platform Engineer", company: "Northwind Robotics", channel: "marketplace",
      resumeUsed: null, answersUsed: null, confirmation: null,
    })) as { gigKey: string };
    const args = { url: RECRUITER_POST, title: "Platform Lead", company: "Talent Partners" };
    expect((parseJsonResult(await callTool("check_submit", args)) as Check).alreadyApplied).toBe(false);
    const linked = parseJsonResult(await callTool("check_submit", { ...args, aliasUrls: [MARKET] })) as Check;
    expect(linked.priorApplications.map((p) => p.gigKey)).toEqual([recorded.gigKey]);
  });
});

describe("record_application without a gigKey (#564)", () => {
  const BOARD = "https://www.theladders.com/job/staff-platform-engineer-northwind_81234567";
  const details = { channel: "ladders", resumeUsed: null, answersUsed: null, confirmation: null };
  interface Recorded { gigKey: string; gigMatch: { key: string; created: boolean; by: string; sourceId: string; reason: string } }
  const withLadders = () => saveConfig(validConfigDoc({
    submitPolicy: { default: "auto" }, sources: [{ id: "ladders", enabled: true }],
  }));

  it("matches the scanned gig by URL and says so", async () => {
    setup();
    recordScan([{ sourceId: "ladders", gigs: [makeGig({ sourceId: "ladders", externalId: "81234567", title: "Staff Platform Engineer", url: BOARD })] }]);
    const recorded = parseJsonResult(await callTool("record_application", { ...details, boardUrl: `${BOARD}?utm_source=mail` })) as Recorded;
    expect(recorded.gigKey).toBe("ladders:81234567");
    expect(recorded.gigMatch).toMatchObject({ key: "ladders:81234567", created: false, by: "url", sourceId: "ladders" });
    expect(recorded.gigMatch.reason).toContain("same job URL");
  });

  it("matches the scanned gig by company and role when the URL is the employer's ATS", async () => {
    setup();
    recordScan([{ sourceId: "ladders", gigs: [makeGig({ sourceId: "ladders", externalId: "81234567", title: "Staff Platform Engineer", company: "Northwind Robotics", url: BOARD })] }]);
    const recorded = parseJsonResult(await callTool("record_application", {
      ...details, atsUrl: ATS, title: "Staff Platform Engineer (Remote)", company: "Northwind Robotics, Inc.",
    })) as Recorded;
    expect(recorded.gigMatch).toMatchObject({ key: "ladders:81234567", created: false, by: "company-role" });
    expect(listApplications()).toHaveLength(1);
    expect(listApplications()[0]).toMatchObject({ gigKey: "ladders:81234567", atsUrl: ATS });
  });

  it("never folds a new application into a gig that already has one by company and role", async () => {
    setup();
    const first = await recordFirst();
    const again = parseJsonResult(await callTool("record_application", {
      ...details, atsUrl: "https://boards.greenhouse.io/northwind/jobs/4099999", title: "Staff Platform Engineer", company: "Northwind Robotics",
    })) as Recorded;
    expect(again.gigMatch).toMatchObject({ created: true, by: "new" });
    expect(again.gigKey).not.toBe(first);
    expect(again.gigMatch.reason).toContain("already has an application");
  });

  it("files a new gig under the configured source the board URL's host maps to", async () => {
    withLadders();
    const recorded = parseJsonResult(await callTool("record_application", {
      ...details, boardUrl: BOARD, atsUrl: ATS, title: "Staff Platform Engineer", company: "Northwind Robotics",
    })) as Recorded;
    expect(recorded.gigKey.startsWith("ladders:")).toBe(true);
    expect(recorded.gigMatch).toMatchObject({ created: true, by: "new", sourceId: "ladders" });
    expect(recorded.gigMatch.reason).toContain('filed under source "ladders"');
    expect(getGig(recorded.gigKey)).toMatchObject({ sourceId: "ladders", url: BOARD });
    // A retry from the ATS side finds the same gig.
    const again = parseJsonResult(await callTool("record_application", { ...details, atsUrl: ATS })) as Recorded;
    expect(again.gigMatch).toMatchObject({ key: recorded.gigKey, by: "url" });
  });

  it("files under import only when no configured source reads the host", async () => {
    withLadders();
    const recorded = parseJsonResult(await callTool("record_application", {
      ...details, atsUrl: ATS, title: "Staff Platform Engineer", company: "Northwind Robotics",
    })) as Recorded;
    expect(recorded.gigKey.startsWith("import:")).toBe(true);
    expect(recorded.gigMatch).toMatchObject({ created: true, by: "new", sourceId: "import" });
    expect(recorded.gigMatch.reason).toContain('filed under "import"');
  });

  it("reports a given gigKey as the match", async () => {
    setup();
    recordScan([{ sourceId: "ladders", gigs: [makeGig({ sourceId: "ladders", externalId: "81234567", title: "Staff Platform Engineer", url: BOARD })] }]);
    const recorded = parseJsonResult(await callTool("record_application", { ...details, gigKey: "ladders:81234567" })) as Recorded;
    expect(recorded.gigMatch).toMatchObject({ key: "ladders:81234567", by: "gigKey", sourceId: "ladders", created: false });
  });
});

describe("check_submit on a repost whose earlier title carries a ledger note (#807)", () => {
  const LEDGER_URL = "https://careers.example.org/openings/head-of-engineering";
  const REPOST = "https://www.linkedin.com/jobs/view/3900000777/";

  /** An application whose gig title kept the ledger's bracketed note, as imports stored it before #807. */
  async function recordNotedTitle(title: string): Promise<string> {
    const gig = makeGig({ sourceId: "import", externalId: "ledger807", title, company: "Harbor Freightworks", url: LEDGER_URL });
    recordScan([{ sourceId: "import", gigs: [gig] }]);
    const recorded = parseJsonResult(await callTool("record_application", {
      gigKey: "import:ledger807", channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null,
    })) as { gigKey: string };
    return recorded.gigKey;
  }

  it.each([
    ["the page's bare title", "Head of Engineering (remote; pay unknown)", "Head of Engineering"],
    ["another ledger note", "Head of Engineering (remote; pay unknown)", "Head of Engineering (Seattle or US remote, 80% hands-on, pay unknown)"],
  ])("reports already-applied by employer and title for %s", async (_label, stored, checked) => {
    setup();
    const first = await recordNotedTitle(stored);
    const check = parseJsonResult(await callTool("check_submit", { url: REPOST, title: checked, company: "Harbor Freightworks" })) as Check;
    expect(check).toMatchObject({ allowed: false, alreadyApplied: true });
    expect(check.priorApplications.map((p) => [p.gigKey, p.match])).toEqual([[first, "same-employer-title"]]);
  });

  it("record_application stores the bare title and keeps the note apart", async () => {
    setup();
    const recorded = parseJsonResult(await callTool("record_application", {
      boardUrl: LEDGER_URL, title: "Head of Engineering (remote; pay unknown)", company: "Harbor Freightworks",
      channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null,
    })) as { gigKey: string };
    expect(getGig(recorded.gigKey)).toMatchObject({ title: "Head of Engineering", raw: { ledgerNote: "remote; pay unknown" } });
  });
});
