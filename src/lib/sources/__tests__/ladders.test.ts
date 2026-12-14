// Tests for src/lib/sources/ladders.ts (PANT-1960). Every fixture is
// invented: no real employer, listing or person. withBrowserSession is
// mocked, so no browser launches and no network is touched.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SourceConfig } from "../../types.js";
import { boardListingId } from "../../store/listing-identity.js";

const withBrowserSessionMock = vi.fn();
vi.mock("../../auth/browser-session.js", () => ({
  withBrowserSession: (...args: unknown[]) => withBrowserSessionMock(...args),
}));

import {
  canonicalLaddersUrl,
  isLaddersAlertEmail,
  laddersJobId,
  laddersSource,
  parseLaddersAlertEmail,
  parseLaddersPage,
  parseLaddersPay,
} from "../ladders.js";
import { getSource } from "../source.js";

const fixturesDir = fileURLToPath(new URL("./fixtures", import.meta.url));
const fixture = (name: string) => fs.readFileSync(path.join(fixturesDir, name), "utf8");

afterEach(() => withBrowserSessionMock.mockReset());

describe("Ladders job ids and URLs", () => {
  it("reads the job id from the job path, a query parameter, or a wrapped click-tracking link", () => {
    expect(laddersJobId("https://www.theladders.com/job/vp-engineering-acme-remote_5550001")).toBe("5550001");
    expect(laddersJobId("https://www.theladders.com/job/vp-engineering-acme-remote_5550001/apply?x=1")).toBe("5550001");
    expect(laddersJobId("https://www.theladders.com/jobs/apply?jobId=5550009")).toBe("5550009");
    expect(laddersJobId("https://click.theladders.com/ls/click?url=https%3A%2F%2Fwww.theladders.com%2Fjob%2Fcto-x_7770001")).toBe("7770001");
    expect(laddersJobId("https://www.linkedin.com/jobs/view/externalApply/123?url=https%3A%2F%2Fwww.theladders.com%2Fjob%2Fcto-x_7770001%3Futm_source%3Dlinkedin")).toBe("7770001");
    expect(laddersJobId("https://www.theladders.com/premium/upgrade")).toBeUndefined();
    expect(laddersJobId("https://example.com/job/thing_5550001")).toBeUndefined();
  });

  it("canonicalises to the job page without query, and the store keys it as ladders:<id>", () => {
    const url = canonicalLaddersUrl("https://www.theladders.com/job/cto-x_7770001/apply?utm_source=email");
    expect(url).toBe("https://www.theladders.com/job/cto-x_7770001");
    expect(boardListingId(url!)).toBe("ladders:7770001");
    expect(boardListingId("https://theladders.com/job/cto-x_7770001?utm_source=linkedin")).toBe("ladders:7770001");
  });

  it("parses Ladders pay ranges and leaves an ambiguous figure unset", () => {
    expect(parseLaddersPay("$220K - $260K")).toEqual({ unit: "year", min: 220_000, max: 260_000 });
    expect(parseLaddersPay("$200K+")).toEqual({ unit: "year", min: 200_000 });
    expect(parseLaddersPay("Est. $150 /hr")).toEqual({ unit: "hour", min: 150 });
    expect(parseLaddersPay("$150,000 to $175,000 per year")).toEqual({ unit: "year", min: 150_000, max: 175_000 });
    expect(parseLaddersPay("$500")).toBeUndefined();
    expect(parseLaddersPay("Competitive")).toBeUndefined();
  });
});

describe("Ladders matches page", () => {
  it("turns a saved matches page with invented listings into gigs, closed state included, upsells ignored", () => {
    const gigs = parseLaddersPage(fixture("ladders-matches.html"));
    expect(gigs.map((g) => ({ ...g, raw: undefined }))).toEqual([
      {
        sourceId: "ladders", externalId: "5550001", title: "VP of Engineering",
        url: "https://www.theladders.com/job/vp-engineering-acme-widgets-remote_5550001",
        company: "Acme Widgets Co", rate: { unit: "year", min: 220_000, max: 260_000 }, remote: true, raw: undefined,
      },
      {
        sourceId: "ladders", externalId: "5550002", title: "Fractional CTO",
        url: "https://www.theladders.com/job/fractional-cto-northwind-labs-new-york-ny_5550002",
        company: "Northwind Labs", rate: { unit: "hour", min: 150 }, remote: false, raw: undefined,
      },
      {
        sourceId: "ladders", externalId: "5550003", title: "Head of Data",
        url: "https://www.theladders.com/job/head-of-data-globex-chicago-il_5550003",
        company: "Globex Analytics", closed: true, raw: undefined,
      },
    ]);
  });

  it("reads the live card markup: company without the logo or the row around it, a long-dash range, the remote badge", () => {
    const gigs = parseLaddersPage(fixture("ladders-recommended-live.html"));
    expect(gigs.map(({ raw: _raw, ...g }) => g)).toEqual([
      {
        sourceId: "ladders", externalId: "90000001", title: "Chief Technology Officer", company: "Acme Widgets",
        url: "https://www.theladders.com/job/cto-acme-widgets-virtual-travel_90000001",
        rate: { unit: "year", min: 260_000, max: 300_000 }, remote: true,
      },
      {
        sourceId: "ladders", externalId: "90000002", title: "VP Engineering", company: "Globex",
        url: "https://www.theladders.com/job/vp-engineering-globex-denver-co_90000002",
        rate: { unit: "year", min: 250_000 }, remote: false,
      },
    ]);
  });

  it("is registered as a browser-preferred incremental source with a page extractor", () => {
    expect(getSource("ladders")).toBe(laddersSource);
    expect(laddersSource.browserPreferred).toBe(true);
    expect(laddersSource.incremental).toBe(true);
    expect(laddersSource.pageExtractor?.allowedOrigins).toEqual(["theladders.com"]);
    expect(laddersSource.pageExtractor?.pageUrls.every((u) => u.startsWith("https://www.theladders.com/"))).toBe(true);
  });
});

describe("laddersSource.fetch", () => {
  const cfg: SourceConfig = { id: "ladders", enabled: true, settings: { sessionStatePath: "/sessions/ladders.json" } } as SourceConfig;

  it("reads both pages through a theladders.com-scoped session and normalizes the cards", async () => {
    const cards = [{ href: "/job/vp-x_5550001", title: "VP X", company: "Acme", pay: "$200K+", location: "Remote", closed: false }];
    const page = {
      url: vi.fn().mockReturnValue("https://www.theladders.com/jobs/matches"),
      goto: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn().mockResolvedValueOnce(cards).mockResolvedValueOnce([]),
    };
    withBrowserSessionMock.mockImplementation(async (opts: { allowedOrigins: string[] }, fn: (p: unknown) => Promise<unknown>) => {
      expect(opts.allowedOrigins).toEqual(["theladders.com"]);
      return fn(page);
    });
    const gigs = await laddersSource.fetch(cfg, {} as never);
    expect(gigs).toHaveLength(1);
    expect(gigs[0]).toMatchObject({ externalId: "5550001", rate: { unit: "year", min: 200_000 }, remote: true });
    expect(page.goto).toHaveBeenCalledTimes(1);
  });

  it("throws on zero cards instead of returning a silent empty scan", async () => {
    const page = { url: () => "https://www.theladders.com/jobs/matches", goto: vi.fn(), evaluate: vi.fn().mockResolvedValue([]) };
    withBrowserSessionMock.mockImplementation(async (_o: unknown, fn: (p: unknown) => Promise<unknown>) => fn(page));
    await expect(laddersSource.fetch(cfg, {} as never)).rejects.toThrow(/found 0 job cards/);
  });

  it("refuses to run with no session configured", async () => {
    await expect(laddersSource.fetch({ id: "ladders", enabled: true } as SourceConfig, {} as never)).rejects.toThrow(/sessionStatePath/);
  });
});

describe("Ladders alert emails", () => {
  it("parses a new-match alert, unwrapping click-tracking links and skipping upsells", () => {
    const html = fixture("ladders-email-new-match.html");
    expect(isLaddersAlertEmail(html)).toBe(true);
    const gigs = parseLaddersAlertEmail(html, "gmail-digest");
    expect(gigs.map(({ raw: _raw, ...g }) => g)).toEqual([
      {
        sourceId: "gmail-digest", externalId: "https://www.theladders.com/job/director-platform-initech-remote_7770001",
        url: "https://www.theladders.com/job/director-platform-initech-remote_7770001",
        title: "Director of Platform Engineering", company: "Initech Systems",
        rate: { unit: "year", min: 190_000, max: 230_000 }, remote: true,
      },
      {
        sourceId: "gmail-digest", externalId: "https://www.theladders.com/job/interim-cio-umbrella-boston-ma_7770002",
        url: "https://www.theladders.com/job/interim-cio-umbrella-boston-ma_7770002",
        title: "Interim CIO", company: "Umbrella Health", rate: { unit: "hour", min: 175 },
      },
    ]);
    expect(gigs[0]!.raw).toEqual({ ladders: { jobId: "7770001", emailKind: "new-match" } });
  });

  it("gives every listing in a company-is-hiring alert the employer from the heading", () => {
    const gigs = parseLaddersAlertEmail(fixture("ladders-email-company-hiring.html"), "gmail-digest");
    expect(gigs.map((g) => [g.title, g.company, g.rate, g.remote])).toEqual([
      ["SVP, Product", "Hooli Dynamics", { unit: "year", min: 250_000, max: 300_000 }, undefined],
      ["Chief of Staff", "Hooli Dynamics", undefined, true],
    ]);
  });

  it("uses a pay-band digest's band as the floor only where the listing shows no pay, and reads the closed state", () => {
    const gigs = parseLaddersAlertEmail(fixture("ladders-email-pay-band.html"), "gmail-digest");
    expect(gigs.map((g) => [g.title, g.company, g.rate, g.closed])).toEqual([
      ["VP of Sales", "Vandelay Industries", { unit: "year", min: 200_000 }, undefined],
      ["Chief Financial Officer", "Stark Ventures", { unit: "year", min: 280_000, max: 320_000 }, true],
    ]);
  });

  it("is not a Ladders email when no Ladders job link is present", () => {
    expect(isLaddersAlertEmail('<a href="https://www.theladders.com/services/resume-review">30% off</a>')).toBe(false);
  });
});
