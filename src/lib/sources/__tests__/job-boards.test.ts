// Tests for the signed-in job board sources (PANT-1963): Indeed,
// ZipRecruiter, Dice, Glassdoor, Built In and Wellfound. Every fixture is
// invented and anonymised: no real employer, listing or person.
// withBrowserSession is mocked, so no browser launches and no network is
// touched.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SourceConfig } from "../../types.js";
import { boardListingId } from "../../store/listing-identity.js";

const withBrowserSessionMock = vi.fn();
vi.mock("../../auth/browser-session.js", () => ({
  withBrowserSession: (...args: unknown[]) => withBrowserSessionMock(...args),
}));

import {
  boardSearchUrls,
  builtinSignedInReader,
  diceReader,
  glassdoorReader,
  indeedReader,
  MONSTER_SPEC,
  monsterReader,
  wellfoundReader,
  zipRecruiterReader,
} from "../job-boards.js";
import { builtinSignedInSource, diceSource, glassdoorSource, indeedSource, monsterSource, zipRecruiterSource } from "../job-board-sources.js";
import { wellfoundSource } from "../wellfound.js";
import { getSource } from "../source.js";

const fixturesDir = fileURLToPath(new URL("./fixtures", import.meta.url));
const fixture = (name: string) => fs.readFileSync(path.join(fixturesDir, name), "utf8");

afterEach(() => withBrowserSessionMock.mockReset());

describe("job board card readers (saved pages, no network)", () => {
  it("Indeed: data-jk cards with pay, remote flag, Indeed Apply and an unwrapped Greenhouse link; nav and upsell links skipped", () => {
    const gigs = indeedReader.parsePage(fixture("job-board-indeed.html"));
    expect(gigs).toHaveLength(2);
    expect(gigs[0]).toMatchObject({
      sourceId: "indeed",
      externalId: "a1b2c3d4e5f60718",
      title: "Fractional CTO",
      company: "Acme Widgets Co",
      url: "https://www.indeed.com/viewjob?jk=a1b2c3d4e5f60718",
      rate: { unit: "hour", min: 150, max: 190 },
      remote: true,
      raw: { board: "indeed", jobId: "a1b2c3d4e5f60718", oneClick: true },
    });
    expect(gigs[0]!.applyUrl).toBeUndefined();
    expect(gigs[1]).toMatchObject({
      externalId: "0f1e2d3c4b5a6978",
      title: "VP of Engineering",
      company: "Northwind Labs",
      rate: { unit: "year", min: 220_000, max: 260_000 },
      remote: false,
      applyUrl: "https://boards.greenhouse.io/northwindlabs/jobs/4400123",
      raw: { oneClick: false, atsId: "greenhouse:4400123" },
    });
    expect(boardListingId(gigs[0]!.url)).toBe("indeed:a1b2c3d4e5f60718");
  });

  it("ZipRecruiter: jid and /k/l/ cards, 1-Click Apply and a Lever link", () => {
    const gigs = zipRecruiterReader.parsePage(fixture("job-board-ziprecruiter.html"));
    expect(gigs.map((g) => g.externalId)).toEqual(["AbCd1234EfGh", "AAZZ998877yy"]);
    expect(gigs[0]).toMatchObject({ title: "Head of Data", company: "Globex Analytics", remote: true, rate: { unit: "year", min: 180_000, max: 210_000 }, raw: { oneClick: true } });
    expect(gigs[1]).toMatchObject({
      title: "Interim CIO",
      company: "Umbrella Health",
      url: "https://www.ziprecruiter.com/k/l/AAZZ998877yy",
      applyUrl: "https://jobs.lever.co/umbrella-health/0d9c8b7a-6f5e-4d3c-2b1a-0f9e8d7c6b5a",
    });
    expect(gigs[1]!.remote).toBeUndefined();
  });

  it("Dice: both job-detail URL shapes canonicalise to one id; data-apply-url gives the Ashby link", () => {
    const gigs = diceReader.parsePage(fixture("job-board-dice.html"));
    expect(gigs).toHaveLength(2);
    expect(gigs[0]).toMatchObject({ title: "Fractional CTO", company: "Acme Widgets Co", remote: true, rate: { unit: "hour", min: 140, max: 170 }, raw: { oneClick: true } });
    expect(gigs[1]).toMatchObject({
      externalId: "9a8b7c6d-5e4f-4a3b-2c1d-0e9f8a7b6c5d",
      url: "https://www.dice.com/job-detail/9a8b7c6d-5e4f-4a3b-2c1d-0e9f8a7b6c5d",
      title: "Staff Platform Engineer",
      company: "Initech Systems",
      remote: false,
      applyUrl: "https://jobs.ashbyhq.com/initech/11112222-3333-4444-5555-666677778888",
    });
  });

  it("Monster (PANT-3981): /job-openings/<slug>--<uuid> cards, hourly pay, Quick Apply and a Greenhouse link", () => {
    const gigs = monsterReader.parsePage(fixture("job-board-monster.html"));
    expect(gigs).toHaveLength(2);
    expect(gigs[0]).toMatchObject({
      sourceId: "monster",
      externalId: "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f",
      title: "Store Associate",
      company: "Bramblewood Goods",
      url: "https://www.monster.com/job-openings/store-associate-larkfield--3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f",
      rate: { unit: "hour", min: 17, max: 19 },
      remote: false,
      raw: { board: "monster", oneClick: true },
    });
    expect(boardListingId(gigs[0]!.url)).toBe("monster:3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f");
    expect(gigs[1]).toMatchObject({
      externalId: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
      url: "https://www.monster.com/job-openings/remote-support-specialist--0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
      title: "Remote Support Specialist",
      company: "Quillton Software",
      remote: true,
      applyUrl: "https://boards.greenhouse.io/quilltonsoftware/jobs/5500123",
      raw: { oneClick: false },
    });
  });

  it("Monster: only ?q= search pages, the shape its robots.txt allows", () => {
    const search = "https://www.monster.com/jobs/search?q=store&where=Larkfield";
    const searchUrls = [search, search + "&page=2", search + "&rd=5", "https://www.monster.com/profile/saved-jobs"];
    const cfg = { id: "monster", enabled: true, settings: { searchUrls } };
    expect(boardSearchUrls(cfg, MONSTER_SPEC.domain, MONSTER_SPEC.allowSearchUrl)).toEqual([search]);
    for (const url of monsterSource.pageExtractor!.pageUrls) {
      const parsed = new URL(url);
      expect(parsed.pathname).toBe("/jobs/search");
      expect(parsed.search.startsWith("?q=")).toBe(true);
      expect(parsed.search).not.toMatch(/[?&](?:page|recency|rd|et)=/);
    }
  });

  it("Glassdoor: jl and jobListingId cards; an expired card is closed", () => {
    const gigs = glassdoorReader.parsePage(fixture("job-board-glassdoor.html"));
    expect(gigs.map((g) => g.externalId)).toEqual(["1009000111", "1009000222"]);
    expect(gigs[0]).toMatchObject({ title: "VP of Engineering", company: "Northwind Labs", remote: true, rate: { unit: "year", min: 230_000, max: 270_000 } });
    expect(gigs[0]!.closed).toBeUndefined();
    expect(gigs[1]).toMatchObject({ title: "Chief Financial Officer", company: "Vandelay Industries", closed: true });
  });

  it("Built In (signed in): shares the public source's numeric id and builtin:<id> key, with a Workable link", () => {
    const gigs = builtinSignedInReader.parsePage(fixture("job-board-builtin.html"));
    expect(gigs).toHaveLength(2);
    expect(gigs[0]).toMatchObject({ sourceId: "builtin-signed-in", externalId: "3300111", title: "SVP, Product", company: "Hooli Dynamics", remote: true, rate: { unit: "year", min: 250_000, max: 300_000 } });
    expect(boardListingId(gigs[0]!.url)).toBe("builtin:3300111");
    expect(gigs[1]).toMatchObject({ externalId: "3300222", title: "Chief of Staff", company: "Stark Ventures", applyUrl: "https://apply.workable.com/stark-ventures/j/AB12CD34EF/" });
  });

  it("Wellfound: keeps the {id}-{slug} externalId, takes the title from the anchor and the employer from the company link", () => {
    const gigs = wellfoundReader.parsePage(fixture("job-board-wellfound.html"));
    expect(gigs.map((g) => g.externalId)).toEqual(["4400001-founding-cto", "4400002-head-of-ai"]);
    expect(gigs[0]).toMatchObject({ sourceId: "wellfound", title: "Founding CTO", company: "Acme Widgets Co", url: "https://wellfound.com/jobs/4400001-founding-cto", remote: true, rate: { unit: "year", min: 160_000, max: 200_000 } });
    expect(gigs[1]).toMatchObject({ title: "Head of AI", company: "Globex Analytics" });
  });
});

describe("job board source registration", () => {
  it.each([
    [indeedSource, "indeed.com"],
    [zipRecruiterSource, "ziprecruiter.com"],
    [diceSource, "dice.com"],
    [glassdoorSource, "glassdoor.com"],
    [monsterSource, "monster.com"],
    [builtinSignedInSource, "builtin.com"],
  ])("%s is a registered, incremental, browser-preferred browser-session source scoped to its board", (source, domain) => {
    expect(getSource(source.id)).toBe(source);
    expect(source).toMatchObject({ auth: "browser-session", incremental: true, browserPreferred: true });
    expect(source.pageExtractor?.allowedOrigins).toEqual([domain]);
    expect(source.pageExtractor?.pageUrls.length).toBeGreaterThan(0);
    for (const url of source.pageExtractor!.pageUrls) expect(new URL(url).hostname.endsWith(domain)).toBe(true);
  });

  it("every board's page script stands alone under the tsx runtime (no keepNames helper inside)", () => {
    for (const source of [indeedSource, zipRecruiterSource, diceSource, glassdoorSource, monsterSource, builtinSignedInSource, wellfoundSource]) {
      const script = source.pageExtractor!.script;
      expect(script, source.id).not.toMatch(/__name|__vite|import\(|require\(/);
      // The one wrap esbuild always adds is for the outer `const rows`; any more is a named helper inside.
      const helperCalls = transformSync(`const rows = ${script};`, { keepNames: true }).code.split("__name(").length - 1;
      expect(helperCalls, `${source.id}: a function declared by name inside the extractor`).toBeLessThanOrEqual(1);
    }
  });

  it("Wellfound reads /jobs through the page extractor and stays a full (non-incremental) scan", () => {
    expect(wellfoundSource.browserPreferred).toBe(true);
    expect(wellfoundSource.incremental).toBeFalsy();
    expect(wellfoundSource.pageExtractor?.pageUrls).toEqual(["https://wellfound.com/jobs"]);
    expect(wellfoundSource.pageExtractor?.allowedOrigins).toEqual(["wellfound.com"]);
  });

  it("search URLs come from owner config, https and the board's own host only", () => {
    const cfg = { id: "indeed", enabled: true, settings: { searchUrls: ["https://www.indeed.com/jobs?q=cto", "http://www.indeed.com/jobs?q=x", "https://evil.example/indeed.com", "https://user:pw@www.indeed.com/jobs"] } } as SourceConfig;
    expect(boardSearchUrls(cfg, "indeed.com")).toEqual(["https://www.indeed.com/jobs?q=cto"]);
    expect(boardSearchUrls({ id: "indeed", enabled: true } as SourceConfig, "indeed.com")).toEqual([]);
  });
});

describe("job board source fetch", () => {
  const cfg = { id: "indeed", enabled: true, settings: { sessionStatePath: "/sessions/indeed.json", searchUrls: ["https://www.indeed.com/jobs?q=fractional"] } } as SourceConfig;

  it("reads every page, owner searches included, through an indeed.com-scoped session", async () => {
    const cards = [{ href: "https://www.indeed.com/viewjob?jk=a1b2c3d4e5f60718", title: "Fractional CTO", company: "Acme", pay: "$150 an hour", location: "Remote", atsUrl: null, oneClick: true, closed: false }];
    const page = {
      url: vi.fn().mockReturnValue("https://www.indeed.com/"),
      goto: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn().mockResolvedValueOnce(cards).mockResolvedValue([]),
    };
    withBrowserSessionMock.mockImplementation(async (opts: { allowedOrigins: string[]; attended: boolean }, fn: (p: unknown) => Promise<unknown>) => {
      expect(opts.allowedOrigins).toEqual(["indeed.com"]);
      expect(opts.attended).toBe(false);
      return fn(page);
    });
    const gigs = await indeedSource.fetch(cfg, {} as never);
    expect(gigs).toHaveLength(1);
    expect(gigs[0]).toMatchObject({ externalId: "a1b2c3d4e5f60718", remote: true, rate: { unit: "hour", min: 150 } });
    expect(page.goto).toHaveBeenCalledTimes(2);
    expect(page.goto).toHaveBeenLastCalledWith("https://www.indeed.com/jobs?q=fractional", expect.anything());
  });

  it("refuses a redirect off the board", async () => {
    const page = { url: () => "https://accounts.example.com/login", goto: vi.fn(), evaluate: vi.fn().mockResolvedValue([]) };
    withBrowserSessionMock.mockImplementation(async (_o: unknown, fn: (p: unknown) => Promise<unknown>) => fn(page));
    await expect(indeedSource.fetch(cfg, {} as never)).rejects.toThrow(/unexpected redirect/);
  });

  it("throws on zero cards instead of returning a silent empty scan", async () => {
    const page = { url: () => "https://www.indeed.com/", goto: vi.fn(), evaluate: vi.fn().mockResolvedValue([]) };
    withBrowserSessionMock.mockImplementation(async (_o: unknown, fn: (p: unknown) => Promise<unknown>) => fn(page));
    await expect(indeedSource.fetch(cfg, {} as never)).rejects.toThrow(/found 0 job cards/);
  });

  it("refuses to run with no session configured", async () => {
    await expect(diceSource.fetch({ id: "dice", enabled: true } as SourceConfig, {} as never)).rejects.toThrow(/sessionStatePath/);
    expect(withBrowserSessionMock).not.toHaveBeenCalled();
  });
});
