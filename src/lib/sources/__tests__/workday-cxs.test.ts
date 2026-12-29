// Workday career sites read from their public JSON endpoint (#463). The
// payload shape is the live endpoint's; the employer and jobs are invented.
import { afterEach, describe, expect, it, vi } from "vitest";
import { atsJobFromUrl } from "../../apply/job-url.js";
import { PartialSourceFetchError } from "../source.js";
import { VerificationChallengeError } from "../verification-challenge.js";
import { fetchWorkdayOpenings, workdayBoardFromUrl } from "../workday-cxs.js";

const NOW = Date.parse("2026-12-17T12:00:00Z");
const BOARD = workdayBoardFromUrl("https://acme.wd5.myworkdayjobs.com/Careers")!;

afterEach(() => vi.restoreAllMocks());

const posting = (n: number, extra: Record<string, unknown> = {}) => ({
  title: `Role ${n}`, externalPath: `/job/Main-Campus/Role-${n}_JR${n}`, timeType: "Full time",
  locationsText: "Main Campus", postedOn: "Posted 3 Days Ago", bulletFields: [`JR${n}`], ...extra,
});

/** Serves `postings` the way Workday does, 20 at a time. */
function serve(postings: unknown[], { totalOnEveryPage = true } = {}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const { offset, limit } = JSON.parse(String(init!.body)) as { offset: number; limit: number };
    return Response.json({
      total: offset === 0 || totalOnEveryPage ? postings.length : 0,
      jobPostings: postings.slice(offset, offset + limit), facets: [], userAuthenticated: false,
    });
  });
}

describe("workdayBoardFromUrl()", () => {
  it.each([
    ["https://acme.wd5.myworkdayjobs.com/Careers", "Careers"],
    ["https://acme.wd5.myworkdayjobs.com/en-US/Careers", "Careers"],
    ["https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Main-Campus/Role_JR1", "Careers"],
    ["https://acme.wd5.myworkdayjobs.com/wday/cxs/acme/Careers/jobs", "Careers"],
  ])("reads the tenant and site of %s", (url, site) => {
    expect(workdayBoardFromUrl(url)).toMatchObject({ origin: "https://acme.wd5.myworkdayjobs.com", tenant: "acme", site });
  });

  it.each([
    "https://wd5.myworkdaysite.com/recruiting/acme/Careers",
    "https://wd5.myworkdaysite.com/en-US/recruiting/acme/Careers/job/Main-Campus/Role_JR1",
    "https://wd5.myworkdaysite.com/wday/cxs/acme/Careers/jobs",
  ])("reads the shared-host form %s and links openings under /recruiting (PANT-3060)", (url) => {
    expect(workdayBoardFromUrl(url)).toMatchObject({
      origin: "https://wd5.myworkdaysite.com", tenant: "acme", site: "Careers",
      pageBase: "https://wd5.myworkdaysite.com/recruiting/acme/Careers",
    });
  });

  it("keeps the search and filters the address carries, and drops tracking", () => {
    const id = "a".repeat(32);
    expect(workdayBoardFromUrl(`https://acme.wd5.myworkdayjobs.com/Careers?q=adjunct&timeType=${id}&utm_source=mail`))
      .toMatchObject({ searchText: "adjunct", appliedFacets: { timeType: [id] } });
  });

  it.each([
    "https://acme.wd5.myworkdayjobs.com/",
    "https://acme.wd5.myworkdayjobs.com/en-US",
    "http://acme.wd5.myworkdayjobs.com/Careers",
    "https://acme.wd5.myworkdayjobs.com.evil.example/Careers",
    "https://boards.greenhouse.io/acme",
    "https://wd5.myworkdaysite.com/recruiting/acme",
    "https://wd5.myworkdaysite.com.evil.example/recruiting/acme/Careers",
    "not a url",
  ])("is undefined for %s", (url) => expect(workdayBoardFromUrl(url)).toBeUndefined());
});

describe("fetchWorkdayOpenings()", () => {
  it("posts the search to the endpoint and maps an opening to a gig with its own page", async () => {
    const fetchMock = serve([posting(1)]);
    const gigs = await fetchWorkdayOpenings("college", BOARD, NOW);
    expect(gigs).toEqual([{
      sourceId: "college", externalId: "JR1", title: "Role 1", url: "https://acme.wd5.myworkdayjobs.com/Careers/job/Main-Campus/Role-1_JR1",
      description: "Full time · Main Campus", location: "Main Campus", employmentType: "full-time", postedAt: "2026-12-14",
    }]);
    // The apply side reads the same requisition from that address.
    expect(atsJobFromUrl(gigs[0]!.url)).toMatchObject({ ats: "workday", jobId: "JR1" });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://acme.wd5.myworkdayjobs.com/wday/cxs/acme/Careers/jobs");
    expect(init).toMatchObject({ method: "POST" });
    expect(JSON.parse(String(init!.body))).toEqual({ appliedFacets: {}, limit: 20, offset: 0, searchText: "" });
  });

  it("reads every page, also when only the first page gives the total", async () => {
    const postings = Array.from({ length: 49 }, (_, i) => posting(i));
    for (const totalOnEveryPage of [true, false]) {
      const fetchMock = serve(postings, { totalOnEveryPage });
      expect(await fetchWorkdayOpenings("college", BOARD, NOW)).toHaveLength(49);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      fetchMock.mockRestore();
    }
  });

  it("states only what the listing says", async () => {
    serve([
      posting(1, { timeType: "Part time", postedOn: "Posted 30+ Days Ago" }),
      posting(2, { locationsText: "Remote - USA", postedOn: "Posted Yesterday", timeType: undefined }),
      posting(3, { title: null }),
    ]);
    const gigs = await fetchWorkdayOpenings("college", BOARD, NOW);
    expect(gigs).toHaveLength(2);
    expect(gigs[0]).not.toHaveProperty("employmentType");
    expect(gigs[0]).not.toHaveProperty("postedAt");
    expect(gigs[1]).toMatchObject({ remote: true, postedAt: "2026-12-16" });
  });

  it("is an empty list for a site with no openings", async () => {
    serve([]);
    await expect(fetchWorkdayOpenings("college", BOARD, NOW)).resolves.toEqual([]);
  });

  it("throws, rather than reporting no openings, on an error or an unexpected answer", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("nope", { status: 404 }));
    await expect(fetchWorkdayOpenings("college", BOARD, NOW)).rejects.toThrow("HTTP 404");
    // A web page in place of the list needs a browser (#563).
    fetchMock.mockResolvedValueOnce(new Response("<html></html>"));
    await expect(fetchWorkdayOpenings("college", BOARD, NOW)).rejects.toBeInstanceOf(VerificationChallengeError);
    fetchMock.mockResolvedValueOnce(Response.json({ openings: [] }));
    await expect(fetchWorkdayOpenings("college", BOARD, NOW)).rejects.toThrow("did not answer with a list of openings");
    fetchMock.mockResolvedValueOnce(Response.json({ total: 1, jobPostings: [{ bulletFields: ["JR1"] }] }));
    await expect(fetchWorkdayOpenings("college", BOARD, NOW)).rejects.toThrow("none of the 1 openings");
  });

  it("keeps the pages it read, as a partial result, when a later one fails", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ total: 30, jobPostings: Array.from({ length: 20 }, (_, i) => posting(i)) }))
      .mockResolvedValueOnce(new Response("", { status: 503 }));
    const error = await fetchWorkdayOpenings("college", BOARD, NOW).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PartialSourceFetchError);
    expect((error as PartialSourceFetchError).gigs).toHaveLength(20);
    expect((error as Error).message).toMatch(/read 20 of 30 openings.*HTTP 503/);
  });

  it("stops at 1000 openings and says so", async () => {
    const fetchMock = serve(Array.from({ length: 1100 }, (_, i) => posting(i)));
    await expect(fetchWorkdayOpenings("college", BOARD, NOW)).rejects.toThrow(/first 1000 of 1100 openings/);
    expect(fetchMock).toHaveBeenCalledTimes(50);
  });
});
