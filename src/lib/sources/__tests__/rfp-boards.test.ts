import { afterEach, describe, expect, it, vi } from "vitest";
import type { Profile, SourceConfig } from "../../types.js";
import {
  hnBuildersSource,
  parseHnAlgoliaResponse,
  parseRedditListing,
  parseSamGovResponse,
  parseStateRfpFeed,
  redditForHireSource,
  SAM_GOV_SETUP_HINT,
  samGovRfpsSource,
  stateRfpBoardsSource,
} from "../rfp-boards.js";

const TEST_PROFILE: Profile = {
  name: "Test Builder",
  roles: ["Fractional CTO", "AI Architect"],
  skills: ["TypeScript", "Python", "LLMs"],
  timezone: "America/Chicago",
};

const HN_ALGOLIA_FIXTURE = JSON.stringify({
  hits: [
    {
      objectID: "421001",
      story_title: "Ask HN: Freelancer? Seeking freelancer? (November 2026)",
      comment_text:
        "<p>SEEKING FREELANCER | Acme Robotics | Fractional CTO &amp; AI Automation Architect | Remote | $200-$275/hr</p>" +
        "<p>We need help building an autonomous drone inspection pipeline. Email founders@acmerobotics.example or see https://acmerobotics.example/rfp</p>",
      author: "acme_founder",
      created_at: "2026-11-05T15:00:00.000Z",
      points: 12,
    },
    {
      objectID: "421002",
      story_title: "Ask HN: Freelancer? Seeking freelancer? (November 2026)",
      comment_text:
        "<p>SEEKING WORK | Senior React Developer | Remote | Available for contract work</p>",
      author: "jobseeker_dev",
      created_at: "2026-11-05T16:00:00.000Z",
    },
    {
      objectID: "421003",
      title: "Ask HN: Looking for a fractional CTO to architect our B2B AI agent RFP",
      story_text:
        "We have a $45k budget for a 3-month remote architecture engagement. Apply at https://buildco.example/cto",
      author: "buildco_ceo",
      created_at_i: 1762360000,
    },
  ],
});

const REDDIT_FIXTURE = JSON.stringify({
  data: {
    children: [
      {
        data: {
          id: "rpost1",
          title: "[Hiring] Looking for a Fractional CTO / AI Systems Architect ($180/hr, Remote)",
          selftext: "Need help building our multi-agent workflow engine in TypeScript. Apply at https://startup.example/apply",
          author: "saas_founder",
          permalink: "/r/forhire/comments/rpost1/hiring_fractional_cto/",
          subreddit: "forhire",
          link_flair_text: "Hiring",
          created_utc: 1762350000,
          score: 18,
          num_comments: 6,
        },
      },
      {
        data: {
          id: "rpost2",
          title: "[For Hire] Full Stack Developer available for $50/hr",
          selftext: "Hire me for your next project!",
          author: "self_promo_dev",
          permalink: "/r/forhire/comments/rpost2/for_hire_dev/",
          subreddit: "forhire",
          link_flair_text: "For Hire",
          created_utc: 1762351000,
        },
      },
      {
        data: {
          id: "rpost3",
          title: "[Hiring] Need help building a quick WordPress fix ($150 budget)",
          selftext: "Flat budget is $150 total for the entire site.",
          author: "lowball_buyer",
          permalink: "/r/forhire/comments/rpost3/low_budget/",
          subreddit: "forhire",
          link_flair_text: "Hiring",
          created_utc: 1762352000,
        },
      },
      {
        data: {
          id: "rpost4",
          title: "Need help building an AI compliance RFP platform - $12,000 budget",
          selftext: "Looking for an experienced architect to scope and build our MVP remotely.",
          author: "enterprise_founder",
          permalink: "/r/startups/comments/rpost4/ai_compliance/",
          subreddit: "startups",
          link_flair_text: "Discussion",
          created_utc: 1762353000,
        },
      },
    ],
  },
});

const SAM_GOV_FIXTURE = JSON.stringify({
  totalRecords: 2,
  opportunitiesData: [
    {
      noticeId: "sam-opp-998877",
      title: "Autonomous Drone Fleet AI Software Modernization",
      solicitationNumber: "FA8650-27-R-0042",
      fullParentPathName: "DEPT OF DEFENSE.DEPT OF THE AIR FORCE.AFRL",
      postedDate: "2026-11-01",
      type: "Sources Sought",
      typeOfSetAside: "SBA",
      typeOfSetAsideDescription: "Total Small Business Set-Aside (FAR 19.5)",
      responseDeadLine: "2026-12-20T17:00:00-05:00",
      naicsCode: "541715",
      active: "Yes",
      uiLink: "https://sam.gov/opp/sam-opp-998877/view",
      description: "Seeking small-business contractors for remote AI autonomy R&D software.",
    },
    {
      noticeId: "sam-opp-inactive",
      title: "Archived Legacy Solicitation",
      active: "No",
      uiLink: "https://sam.gov/opp/sam-opp-inactive/view",
    },
  ],
});

const NEBRASKA_RFP_HTML = `<!doctype html>
<html>
  <body>
    <h1>Nebraska DAS State Purchasing Bureau — Current Bid Opportunities</h1>
    <table>
      <thead>
        <tr>
          <th>RFP Number</th>
          <th>Project Title</th>
          <th>Agency</th>
          <th>Issue Date</th>
          <th>Closing Date</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>RFP 6942 Z1</td>
          <td><a href="/materiel/bids/6942-z1.html">Enterprise AI Data Platform Modernization</a></td>
          <td>Nebraska Office of the CIO</td>
          <td>11/01/2026</td>
          <td>12/18/2026 2:00 PM CDT</td>
        </tr>
        <tr>
          <td>ITB 6950 OF</td>
          <td><a href="https://das.nebraska.gov/materiel/bids/6950-of.html">Highway Salt Bulk Delivery</a></td>
          <td>Nebraska DOT</td>
          <td>11/02/2026</td>
          <td>12/22/2026</td>
        </tr>
      </tbody>
    </table>
  </body>
</html>`;

const OMAHA_RFP_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Omaha / Douglas County RFPs</title>
    <item>
      <title>RFP-2026-88 Municipal Cloud &amp; Cybersecurity Assessment</title>
      <link>https://procurement.cityofomaha.org/bids/rfp-2026-88</link>
      <pubDate>Tue, 03 Nov 2026 14:00:00 GMT</pubDate>
      <description>Douglas County seeks qualified software and cybersecurity consultants. Due Date: January 15, 2027.</description>
    </item>
  </channel>
</rss>`;

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.SAM_GOV_API_KEY;
});

describe("rfp-boards sources (unit + mocked fetch fixtures)", () => {
  it("hn-builders keeps high-intent buyer/freelancer/RFP posts and filters out SEEKING WORK self-promo", async () => {
    const parsed = parseHnAlgoliaResponse(HN_ALGOLIA_FIXTURE);
    expect(parsed).toHaveLength(2);
    expect(parsed.map((g) => g.externalId)).toEqual(["hn-421001", "hn-421003"]);

    const first = parsed[0]!;
    expect(first.sourceId).toBe("hn-builders");
    expect(first.url).toBe("https://news.ycombinator.com/item?id=421001");
    expect(first.applyUrl).toBe("https://acmerobotics.example/rfp");
    expect(first.remote).toBe(true);
    expect(first.rate).toEqual({ unit: "hour", min: 200, max: 275 });
    expect(first.employmentType).toBe("fractional");
    expect((first.raw as Record<string, unknown>).contactEmail).toBe("founders@acmerobotics.example");

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(HN_ALGOLIA_FIXTURE, { status: 200, headers: { "content-type": "application/json" } }),
    );
    const cfg: SourceConfig = { id: "hn-builders", enabled: true, settings: { queries: ["SEEKING FREELANCER"] } };
    const fetched = await hnBuildersSource.fetch(cfg, TEST_PROFILE);
    expect(fetched).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("hn.algolia.com/api/v1/search_by_date");
  });

  it("reddit-forhire keeps buyer/hiring/build requests, drops [For Hire] and sub-$500 budgets, and preserves hourly rates", async () => {
    const parsed = parseRedditListing(REDDIT_FIXTURE, "forhire", { minBudgetUsd: 500 });
    expect(parsed).toHaveLength(2);
    expect(parsed.map((g) => g.externalId)).toEqual(["reddit-rpost1", "reddit-rpost4"]);

    const hourlyPost = parsed[0]!;
    expect(hourlyPost.sourceId).toBe("reddit-forhire");
    expect(hourlyPost.rate).toEqual({ unit: "hour", min: 180 });
    expect(hourlyPost.applyUrl).toBe("https://startup.example/apply");
    expect(hourlyPost.url).toBe("https://www.reddit.com/r/forhire/comments/rpost1/hiring_fractional_cto/");

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(REDDIT_FIXTURE, { status: 200, headers: { "content-type": "application/json" } }),
    );
    const cfg: SourceConfig = { id: "reddit-forhire", enabled: true, settings: { subreddits: ["forhire"] } };
    const fetched = await redditForHireSource.fetch(cfg, TEST_PROFILE);
    expect(fetched).toHaveLength(2);
    const [, init] = fetchMock.mock.calls[0]!;
    expect((init?.headers as Record<string, string>)["user-agent"]).toContain("gigradar");
  });

  it("sam-gov-rfps returns a clean non-crashing empty list with setup hint when SAM_GOV_API_KEY is unset", async () => {
    delete process.env.SAM_GOV_API_KEY;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const cfg: SourceConfig = { id: "sam-gov-rfps", enabled: true };
    const gigs = await samGovRfpsSource.fetch(cfg, TEST_PROFILE);

    expect(gigs).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(SAM_GOV_SETUP_HINT));
  });

  it("sam-gov-rfps queries active NAICS opportunities and maps closesAt, agency, and set-aside metadata", async () => {
    const parsed = parseSamGovResponse(SAM_GOV_FIXTURE);
    expect(parsed).toHaveLength(1);
    const opp = parsed[0]!;
    expect(opp.sourceId).toBe("sam-gov-rfps");
    expect(opp.externalId).toBe("sam-sam-opp-998877");
    expect(opp.company).toContain("AIR FORCE");
    expect(opp.url).toBe("https://sam.gov/opp/sam-opp-998877/view");
    expect(opp.closesAt).toBeDefined();
    expect(opp.postedAt).toBeDefined();
    expect(opp.description).toContain("541715");
    expect(opp.description).toContain("Small Business Set-Aside");

    process.env.SAM_GOV_API_KEY = "test-sam-key";
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(SAM_GOV_FIXTURE, { status: 200, headers: { "content-type": "application/json" } }),
    );
    const cfg: SourceConfig = { id: "sam-gov-rfps", enabled: true, settings: { naicsCodes: ["541715"] } };
    const fetched = await samGovRfpsSource.fetch(cfg, TEST_PROFILE);
    expect(fetched).toHaveLength(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("api.sam.gov/opportunities/v2/search");
    expect(String(fetchMock.mock.calls[0]![0])).toContain("ncode=541715");
  });

  it("state-rfp-boards parses Nebraska DAS HTML table rows and Omaha RSS feeds with deadlines (closesAt)", async () => {
    const nebraskaFeed = {
      id: "nebraska-das",
      agency: "Nebraska DAS State Purchasing Bureau",
      url: "https://das.nebraska.gov/materiel/bid-opportunities.html",
      format: "html" as const,
    };
    const htmlGigs = parseStateRfpFeed(NEBRASKA_RFP_HTML, nebraskaFeed, { keywords: ["AI", "software", "data"] });
    expect(htmlGigs).toHaveLength(1);
    expect(htmlGigs[0]!.sourceId).toBe("state-rfp-boards");
    expect(htmlGigs[0]!.title).toBe("Enterprise AI Data Platform Modernization");
    expect(htmlGigs[0]!.url).toBe("https://das.nebraska.gov/materiel/bids/6942-z1.html");
    expect(htmlGigs[0]!.company).toBe("Nebraska Office of the CIO");
    expect(htmlGigs[0]!.closesAt).toContain("2026-12-18");
    expect(htmlGigs[0]!.postedAt).toContain("2026-11-01");

    const omahaFeed = {
      id: "omaha-douglas",
      agency: "City of Omaha / Douglas County Procurement",
      url: "https://procurement.cityofomaha.org/bids.rss",
      format: "auto" as const,
    };
    const rssGigs = parseStateRfpFeed(OMAHA_RFP_RSS, omahaFeed);
    expect(rssGigs).toHaveLength(1);
    expect(rssGigs[0]!.title).toContain("Municipal Cloud");
    expect(rssGigs[0]!.closesAt).toContain("2027-01-15");

    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(NEBRASKA_RFP_HTML, { status: 200 }))
      .mockResolvedValueOnce(new Response(OMAHA_RFP_RSS, { status: 200 }));

    const cfg: SourceConfig = {
      id: "state-rfp-boards",
      enabled: true,
      settings: {
        feeds: [nebraskaFeed, omahaFeed],
        keywords: ["AI", "Cloud", "Cybersecurity"],
      },
    };
    const fetched = await stateRfpBoardsSource.fetch(cfg, TEST_PROFILE);
    expect(fetched).toHaveLength(2);
    expect(fetched.every((g) => Boolean(g.closesAt))).toBe(true);
  });
});
