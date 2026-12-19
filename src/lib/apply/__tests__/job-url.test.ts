// Job URL resolution (#367). Every id and URL here is invented.
import { describe, expect, it } from "vitest";
import { atsJobFromUrl, boardChannel, companyFromJobUrl, jobIdentities, resolveJobUrl } from "../job-url.js";

const LEVER = "3f1c2a4b-5d6e-4f70-8a9b-0c1d2e3f4a5b";
const ASHBY = "9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d";

describe("atsJobFromUrl", () => {
  it.each([
    ["https://boards.greenhouse.io/northwind/jobs/4012345", "greenhouse:4012345", "northwind"],
    ["https://job-boards.eu.greenhouse.io/northwind/jobs/4012345?gh_src=x", "greenhouse:4012345", "northwind"],
    ["https://boards.greenhouse.io/embed/job_app?for=northwind&token=4012345", "greenhouse:4012345", "northwind"],
    ["https://careers.northwind.example/jobs?gh_jid=4012345", "greenhouse:4012345", null],
    [`https://jobs.lever.co/northwind/${LEVER}/apply`, `lever:${LEVER}`, "northwind"],
    [`https://jobs.eu.lever.co/northwind/${LEVER.toUpperCase()}`, `lever:${LEVER}`, "northwind"],
    [`https://jobs.ashbyhq.com/northwind/${ASHBY}/application`, `ashby:${ASHBY}`, "northwind"],
    [`https://northwind.example/careers?ashby_jid=${ASHBY}`, `ashby:${ASHBY}`, null],
    ["https://apply.workable.com/northwind/j/ab12cd34ef/apply", "workable:AB12CD34EF", "northwind"],
    ["https://jobs.smartrecruiters.com/Northwind/744000012345678-staff-platform-engineer", "smartrecruiters:744000012345678", "northwind"],
    ["https://northwind.wd5.myworkdayjobs.com/en-US/External/job/Remote-USA/Staff-Platform-Engineer_R-10442", "workday:northwind:R-10442", "northwind"],
  ])("%s -> %s", (url, identity, board) => {
    expect(atsJobFromUrl(url)).toMatchObject({ identity, board });
  });

  it("is undefined for a board listing, a careers page with no job id, and anything not http(s)", () => {
    expect(atsJobFromUrl("https://www.linkedin.com/jobs/view/3900000001/")).toBeUndefined();
    expect(atsJobFromUrl("https://boards.greenhouse.io/northwind")).toBeUndefined();
    expect(atsJobFromUrl("ftp://boards.greenhouse.io/northwind/jobs/4012345")).toBeUndefined();
    expect(atsJobFromUrl("not a url")).toBeUndefined();
  });
});

describe("resolveJobUrl", () => {
  it("a direct ATS link is its own channel and has no board URL", () => {
    expect(resolveJobUrl("https://boards.greenhouse.io/northwind/jobs/4012345")).toMatchObject({
      ats: { identity: "greenhouse:4012345" },
      boardUrl: null,
      channel: "greenhouse",
    });
  });

  it("unwraps an out-link, encoded once or twice, and names the board", () => {
    const target = `https://jobs.lever.co/northwind/${LEVER}`;
    for (const url of [
      `https://www.theladders.com/out?url=${encodeURIComponent(target)}`,
      `https://www.linkedin.com/redir/redirect?url=${encodeURIComponent(encodeURIComponent(target))}`,
      `https://talenthop.com/r?dest=${encodeURIComponent(`https://track.example/c?redirect=${encodeURIComponent(target)}`)}`,
    ]) {
      const resolved = resolveJobUrl(url)!;
      expect(resolved.ats?.identity).toBe(`lever:${LEVER}`);
      expect(resolved.boardUrl).toBe(resolved.url);
      expect(resolved.identities).toContain(`lever:${LEVER}`);
    }
  });

  it("an opaque out-link resolves to the board listing only", () => {
    const resolved = resolveJobUrl("https://www.indeed.com/rc/clk?jk=abc123def456&from=vj")!;
    expect(resolved).toMatchObject({ ats: null, channel: "indeed" });
    expect(resolved.identities).toHaveLength(1);
  });

  it("is undefined for anything that is not an http(s) URL", () => {
    expect(resolveJobUrl("javascript:alert(1)")).toBeUndefined();
    expect(resolveJobUrl("")).toBeUndefined();
  });
});

describe("boardChannel and jobIdentities", () => {
  it("names known boards, and others by host", () => {
    expect(boardChannel("https://uk.linkedin.com/jobs/view/1")).toBe("linkedin");
    expect(boardChannel("https://www.jobgether.com/offer/1")).toBe("jobgether");
    expect(boardChannel("https://uk.indeed.co.uk/viewjob?jk=1")).toBe("indeed");
    expect(boardChannel("https://www.example-board.test/j/1")).toBe("example-board.test");
  });

  it("collects the identities of several URLs, skipping blanks", () => {
    const ids = jobIdentities("https://boards.greenhouse.io/northwind/jobs/4012345", null, undefined, "nope", "https://www.linkedin.com/jobs/view/3900000001/");
    expect(ids.has("greenhouse:4012345")).toBe(true);
    expect(ids.has("linkedin:3900000001")).toBe(true);
  });
});

describe("companyFromJobUrl (#475)", () => {
  it.each([
    ["https://boards.greenhouse.io/northwind/jobs/4012345", "northwind"],
    [`https://jobs.lever.co/northwind/${LEVER}`, "northwind"],
    ["https://northwind.bamboohr.com/careers/42", "northwind"],
    ["https://careers.northwind.example/open-roles/42", "northwind"],
    ["https://www.northwind.example/careers/42", null],
    ["https://www.fractionaljobs.io/jobs/fractional-cto-at-stealth-fintech", null],
    ["https://www.gofractional.com/jobs/42", null],
    ["https://fractionus.com/jobs/42", null],
    ["https://app.usebraintrust.com/jobs/42", null],
    ["https://platform.a.team/missions/42", null],
    ["https://www.upwork.com/jobs/~0123456789", null],
    ["https://wd5.myworkdaysite.com/recruiting/northwind/External/job/42", null],
    ["https://docs.google.com/forms/d/e/1FAIpQ/viewform", null],
    ["https://jobs.northwind.co.uk/roles/42", "northwind"],
    ["https://www.linkedin.com/jobs/view/3900000001/", null],
    ["https://www.bamboohr.com/careers", null],
    ["not a url", null],
    [null, null],
  ])("%s names %s", (url, company) => {
    expect(companyFromJobUrl(url)).toBe(company);
  });
});
