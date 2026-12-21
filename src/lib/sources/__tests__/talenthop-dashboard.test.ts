import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { getPlatform } from "../../accounts/platforms.js";
import { talenthopTracker } from "../../trackers/job-boards.js";
import { boardListingId } from "../../store/listing-identity.js";
import { matchesUrlsFor, preferencesUrlsFor } from "../match-board.js";
import { talenthop } from "../talenthop.js";

const host = "https://www.talenthop.com";
const root = host + "/candidates-dashboard";
const page = (body: string) => `<html><body><main>${body}</main></body></html>`;
const dashboard = page(`
  <h1>Matches</h1>
  <article><h2>Data Lead</h2><span>94% match</span>
    <a href="${host}/apply-with-ai/demo-12">Apply</a><button>Apply</button></article>
  <article><a href="/apply-with-ai/example">Design Lead</a>
    <span>Match score: 81%</span></article>`);
const alerts = page(`<fieldset><legend>Workplace</legend>
  <button aria-pressed="true">Remote</button><button aria-pressed="false">On-site</button></fieldset>`);
const resumes = page('<section data-resume>sample.pdf</section>');
const empty = page("<h1>Job tracker</h1><p>No applications yet</p>");

describe("TalentHop candidate dashboard", () => {
  it("keeps account and source defaults together and honors install overrides", () => {
    expect(talenthop.spec.allowedOrigins).toContain("www.talenthop.com");
    expect(matchesUrlsFor(talenthop.spec)).toEqual([root + "/dashboard"]);
    expect(preferencesUrlsFor(talenthop.spec)).toEqual([root + "/job-alerts", root + "/job-settings/resumes"]);
    expect(getPlatform("talenthop")).toMatchObject({
      trackerIds: ["talenthop"], applicationPages: [{ url: root + "/job-tracker" }],
      profilePages: [{ url: root + "/job-alerts" }, { url: root + "/job-settings/resumes" }],
    });
    const settings = { pageUrls: [host + "/custom"], preferencesUrls: [host + "/settings"] };
    const cfg = { id: "talenthop", enabled: true, settings };
    expect(matchesUrlsFor(talenthop.spec, cfg)).toEqual(settings.pageUrls);
    expect(preferencesUrlsFor(talenthop.spec, cfg)).toEqual(settings.preferencesUrls);
  });

  it("reads scores and detail URLs without activating Apply", () => {
    const extractor = talenthop.source.pageExtractor!;
    const { document } = parseHTML(dashboard);
    let clicks = 0;
    document.addEventListener("click", () => clicks++);
    const rows = new Function("document", "return " + extractor.script)(document);
    expect(clicks).toBe(0);
    expect(rows).toEqual(extractor.parse(dashboard));
    const gigs = talenthop.parseMatchesPage(dashboard);
    expect(gigs).toMatchObject([
      { title: "Data Lead", boardMatchScore: 94, url: host + "/apply-with-ai/demo-12" },
      { title: "Design Lead", boardMatchScore: 81, externalId: "example" },
    ]);
    expect(gigs[0]?.applyUrl).toBeUndefined();
    expect(boardListingId(gigs[0]!.url)).toBe("talenthop:demo-12");
    expect(talenthopTracker.jobIdFromUrl!(gigs[0]!.url)).toBe("demo-12");
  });

  it("reads only selected alerts and the resume from separate pages", () => {
    expect(talenthop.parsePreferencesPage(alerts).settings).toEqual([{ field: "Workplace", value: "Remote" }]);
    expect(talenthop.parsePreferencesPage(resumes).resumeFile).toBe("sample.pdf");
  });

  it("accepts explicit tracker emptiness but rejects dashboard matches and hidden empty text", () => {
    expect(talenthopTracker.listUrl).toBe(root + "/job-tracker");
    expect(talenthopTracker.parse!(empty)).toEqual([]);
    expect(() => talenthopTracker.parse!(dashboard)).toThrow(/unavailable/);
    expect(() => talenthopTracker.parse!(page("<p hidden>No applications yet</p>"))).toThrow(/unavailable/);
  });

  it.each([
    ["/matches", page("<h1>404</h1>")],
    ["/profile/preferences", page("<h1>Not found</h1>")],
    ["/dashboard", dashboard.replace("<main>", "<main><h1>Sign in</h1>")],
    ["/job-tracker", empty.replace("<main>", "<main>Please log in to continue")],
  ])("rejects unavailable %s", (_, html) => {
    expect(() => talenthop.parseMatchesPage(html)).toThrow(/unavailable/);
    expect(() => talenthop.parsePreferencesPage(html)).toThrow(/unavailable/);
    expect(() => talenthopTracker.parse!(html)).toThrow(/unavailable/);
  });
});
