// PANT-3982: local openings with how-to-apply actions. Fixtures are invented
// (fixtures.ts); no test touches the network.
import { describe, expect, it } from "vitest";
import { explainGate } from "../../matching/gate.js";
import { PartialSourceFetchError } from "../../sources/source.js";
import { createLocalOpeningsSource, localOpeningsPages } from "../../sources/local-openings.js";
import type { Gig, HowToApplyAction, Needs, Profile, SourceConfig } from "../../types.js";
import { LOCAL_OPENING_ADAPTERS } from "../adapters.js";
import { buildHowToApply, looksLikeRole, mapSearchUrl, parseHowToApply } from "../how-to-apply.js";
import { parseLocalJobPage, type LocalLead } from "../job-posting.js";
import { robotsAllows } from "../robots.js";
import {
  ALLOW_ALL, CLINIC_ROBOTS, CLINIC_URL, DINER_HTML, DINER_URL, fakeWeb, HARDWARE_HTML, HARDWARE_URL, HOME,
  REMOTE_HTML, REMOTE_URL, TUTORING_HTML, TUTORING_URL,
} from "./fixtures.js";

const NOW = new Date("2026-12-29T12:00:00Z");
const opts = { adapter: "employer-page", terms: "fixture terms", now: NOW };
const kinds = (actions: HowToApplyAction[] | undefined) => (actions ?? []).map((a) => a.kind);

const profile = { name: "Test", roles: [], skills: [], timezone: "America/New_York", homeBase: HOME } as unknown as Profile;
const needs: Needs = {
  engagementProfiles: [{ id: "pt", label: "Part-time", types: ["contract", "fractional", "part-time" as never], minRate: 15, highRate: 40, maxHours: 40, maxHoursAtHighRate: 40, rateUnit: "hour" }],
  freshStageOnly: false,
  remoteOnly: false,
  radiusMiles: 25,
};
const sourceConfig = (pages: unknown): SourceConfig => ({ id: "local-openings", enabled: true, settings: { pages } });

describe("buildHowToApply: an action only with its evidence", () => {
  it("apply online needs an http(s) URL and prefers the stated apply link", () => {
    expect(buildHowToApply({})).toEqual([]);
    expect(buildHowToApply({ listingUrl: "javascript:alert(1)" })).toEqual([]);
    expect(buildHowToApply({ listingUrl: "https://a.example/job", applyUrl: "https://ats.example/form" }))
      .toEqual([{ kind: "apply-online", url: "https://ats.example/form" }]);
  });

  it("a contact needs the page it was published on, and a valid email or phone", () => {
    expect(buildHowToApply({ contacts: [{ email: "jobs@a.example", publishedOn: "" }] })).toEqual([]);
    expect(buildHowToApply({ contacts: [{ email: "not-an-email", publishedOn: "https://a.example/" }] })).toEqual([]);
    expect(buildHowToApply({
      contacts: [
        { email: "mailto:jobs@a.example", role: "Hiring manager", publishedOn: "https://a.example/jobs" },
        { email: "JOBS@a.example", publishedOn: "https://a.example/jobs" },
        { telephone: "+1 555 010 0100", publishedOn: "https://a.example/jobs" },
      ],
    })).toEqual([
      { kind: "contact", channel: "email", value: "jobs@a.example", role: "Hiring manager", publishedOn: "https://a.example/jobs" },
      { kind: "contact", channel: "phone", value: "+1 555 010 0100", publishedOn: "https://a.example/jobs" },
    ]);
  });

  it("a contact role that reads as a person's name is dropped", () => {
    const [action] = buildHowToApply({ contacts: [{ email: "x@a.example", role: "Jordan Placeholder", publishedOn: "https://a.example/" }] });
    expect(action).toEqual({ kind: "contact", channel: "email", value: "x@a.example", publishedOn: "https://a.example/" });
  });

  it("walk in needs a street address, an invitation or a walk-in kind of workplace, and is never remote", () => {
    const base = { address: "14 Mill Street, Brookmere, ZZ", listingText: "Walk-ins welcome" };
    expect(kinds(buildHowToApply({ ...base, address: null }))).toEqual([]);
    expect(kinds(buildHowToApply({ ...base, address: "Brookmere, ZZ 00012" }))).toEqual([]);
    expect(kinds(buildHowToApply({ ...base, remote: true }))).toEqual([]);
    expect(kinds(buildHowToApply({ address: base.address, category: "clinic" }))).toEqual([]);
    expect(kinds(buildHowToApply({ address: base.address, category: "retail" }))).toEqual(["walk-in"]);
    expect(kinds(buildHowToApply(base))).toEqual(["walk-in"]);
  });

  it("walk in carries a map link, a role to ask for, and an off-peak window marked as an estimate with its basis", () => {
    const [walkIn] = buildHowToApply({
      address: "14 Mill Street, Brookmere, ZZ", category: "hospitality", openingHours: "Mo-Su 07:00-21:00",
    });
    expect(walkIn).toEqual({
      kind: "walk-in",
      address: "14 Mill Street, Brookmere, ZZ",
      mapUrl: mapSearchUrl("14 Mill Street, Brookmere, ZZ"),
      askFor: "the general manager",
      why: "hospitality usually take walk-in applications",
      offPeak: {
        window: "Tue–Thu, 2–4 pm",
        estimate: true,
        basis: "Estimate: between the lunch and dinner rush at most restaurants and cafés; the employer lists its hours as Mo-Su 07:00-21:00. Not measured for this business.",
      },
    });
  });

  it("asks for a role, never an invented name: an owner-set name falls back to the role", () => {
    const at = (askFor: string | null, category?: "retail") =>
      buildHowToApply({ address: "2 Elm Road, Larkfield", listingText: "apply in person", askFor, category }).find((a) => a.kind === "walk-in");
    expect(at("the shift lead")).toMatchObject({ askFor: "the shift lead" });
    expect(at("Morgan Placeholder", "retail")).toMatchObject({ askFor: "the store manager" });
    expect(at(null)).toMatchObject({ askFor: "the hiring manager" });
    expect(at(null)).not.toHaveProperty("offPeak");
    expect(looksLikeRole("Morgan Placeholder")).toBe(false);
  });

  it("stored actions read back without any entry that lost its evidence", () => {
    const stored = JSON.stringify([
      { kind: "apply-online", url: "https://a.example/job" },
      { kind: "apply-online", url: "ftp://a.example/job" },
      { kind: "contact", channel: "email", value: "x@a.example" },
      { kind: "walk-in", address: "2 Elm Road", mapUrl: "https://www.openstreetmap.org/search?query=2", askFor: "the owner", why: "listed" },
      { kind: "walk-in", address: "2 Elm Road", askFor: "the owner" },
    ]);
    expect(kinds(parseHowToApply(stored))).toEqual(["apply-online", "walk-in"]);
    expect(parseHowToApply("not json")).toEqual([]);
  });
});

describe("parseLocalJobPage", () => {
  it("turns postings with a page of their own into gigs with real listing URLs and the terms read", () => {
    const { openings, leads } = parseLocalJobPage(DINER_HTML, DINER_URL, { ...opts, category: "hospitality" });
    expect(openings.map((g) => [g.title, g.url])).toEqual([
      ["Line Cook", "https://careers.tallowbrook-diner.example/jobs/line-cook"],
      ["Server", "https://careers.tallowbrook-diner.example/jobs/server"],
    ]);
    const cook = openings[0]!;
    expect(cook).toMatchObject({
      sourceId: "local-openings",
      company: "Tallowbrook Diner",
      location: "Brookmere, ZZ",
      geo: { lat: 40.145, lng: -83 },
      rate: { min: 18, max: 21, unit: "hour" },
      remote: false,
      raw: { adapter: "employer-page", terms: "fixture terms", pageUrl: DINER_URL, category: "hospitality" },
    });
    expect(kinds(cook.howToApply)).toEqual(["apply-online", "contact", "contact", "walk-in"]);
    expect(cook.howToApply?.find((a) => a.kind === "walk-in")).toMatchObject({ why: "the listing invites applying in person", askFor: "the general manager" });
    expect(cook.howToApply?.filter((a) => a.kind === "contact")).toEqual([
      { kind: "contact", channel: "email", value: "hiring@tallowbrook-diner.example", role: "Hiring manager", publishedOn: DINER_URL },
      { kind: "contact", channel: "phone", value: "+1 555 010 0199", publishedOn: DINER_URL },
    ]);
    const server = openings[1]!;
    expect(server.applyUrl).toBe("https://apply.tallowbrook-diner.example/server");
    expect(server.howToApply?.[0]).toEqual({ kind: "apply-online", url: "https://apply.tallowbrook-diner.example/server" });

    expect(leads).toEqual([expect.objectContaining({ title: "Dishwasher", pageUrl: DINER_URL, company: "Tallowbrook Diner", address: "14 Mill Street, Brookmere, ZZ, 00012" })]);
    expect(leads[0]!.reason).toMatch(/no page of its own/);
  });

  it("uses the page itself as the listing when it states exactly one posting, and adds no walk-in for remote work", () => {
    const { openings, leads } = parseLocalJobPage(REMOTE_HTML, REMOTE_URL, { ...opts, category: "small-business" });
    expect(leads).toEqual([]);
    expect(openings).toHaveLength(1);
    expect(openings[0]).toMatchObject({ url: REMOTE_URL, remote: true, location: "Remote" });
    expect(kinds(openings[0]!.howToApply)).toEqual(["apply-online", "contact"]);
  });

  it("gives no contact action when the page publishes none", () => {
    const { openings } = parseLocalJobPage(HARDWARE_HTML, HARDWARE_URL, { ...opts, category: "retail" });
    expect(kinds(openings[0]!.howToApply)).toEqual(["apply-online", "walk-in"]);
  });

  it("finds nothing on a page with no posting data", () => {
    expect(parseLocalJobPage(TUTORING_HTML, TUTORING_URL, opts)).toEqual({ openings: [], leads: [] });
  });
});

describe("robotsAllows", () => {
  it("follows the most specific group and the longest matching rule", () => {
    const txt = "User-agent: *\nDisallow: /\n\nUser-agent: gigradar\nDisallow: /private\nAllow: /private/jobs$\n";
    expect(robotsAllows(txt, "https://a.example/careers")).toBe(true);
    expect(robotsAllows(txt, "https://a.example/private/x")).toBe(false);
    expect(robotsAllows(txt, "https://a.example/private/jobs")).toBe(true);
    expect(robotsAllows("User-agent: *\nDisallow: /", "https://a.example/careers")).toBe(false);
    expect(robotsAllows("User-agent: *\nDisallow: /*.php", "https://a.example/jobs.php")).toBe(false);
    expect(robotsAllows("", "https://a.example/anything")).toBe(true);
  });
});

describe("adapters", () => {
  it("each adapter records the terms it read", () => {
    expect(LOCAL_OPENING_ADAPTERS.length).toBeGreaterThan(0);
    for (const adapter of LOCAL_OPENING_ADAPTERS) {
      expect(adapter.terms.checkedOn, adapter.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(adapter.terms.summary.length, adapter.id).toBeGreaterThan(40);
      expect(adapter.terms.basis.length, adapter.id).toBeGreaterThan(10);
    }
  });

  it("reads no map or review directory", () => {
    const text = JSON.stringify(LOCAL_OPENING_ADAPTERS).toLowerCase();
    expect(text).not.toMatch(/maps\.google|yelp\.com/);
  });
});

describe("localOpeningsPages", () => {
  it("reads the page list as an array, a JSON string or one page per line", () => {
    expect(localOpeningsPages(sourceConfig([{ url: DINER_URL, category: "hospitality", askFor: "the shift lead" }, "ftp://x.example/", { url: "nope" }])))
      .toEqual([{ url: DINER_URL, category: "hospitality", askFor: "the shift lead" }]);
    expect(localOpeningsPages(sourceConfig(JSON.stringify([HARDWARE_URL])))).toEqual([{ url: HARDWARE_URL }]);
    expect(localOpeningsPages(sourceConfig(`${DINER_URL} | hospitality\n\n${HARDWARE_URL} | not-a-category | the store manager`)))
      .toEqual([{ url: DINER_URL, category: "hospitality" }, { url: HARDWARE_URL, askFor: "the store manager" }]);
    expect(localOpeningsPages({ id: "local-openings", enabled: true })).toEqual([]);
  });
});

describe("local-openings source (fixture run)", () => {
  const web = () => fakeWeb({
    "https://careers.tallowbrook-diner.example/robots.txt": ALLOW_ALL,
    [DINER_URL]: { status: 200, body: DINER_HTML },
    "https://jobs.quillton-hardware.example/robots.txt": { status: 404, body: "" },
    [HARDWARE_URL]: { status: 200, body: HARDWARE_HTML },
    "https://www.marrowgate-tutoring.example/robots.txt": ALLOW_ALL,
    [TUTORING_URL]: { status: 200, body: TUTORING_HTML },
    "https://staff.fernhill-clinic.example/robots.txt": { status: 200, body: CLINIC_ROBOTS },
  });
  const pages = [
    { url: DINER_URL, category: "hospitality" },
    { url: HARDWARE_URL, category: "retail" },
    { url: TUTORING_URL, category: "school" },
    { url: CLINIC_URL, category: "clinic" },
  ];

  async function run() {
    const w = web();
    const recorded: LocalLead[] = [];
    const source = createLocalOpeningsSource({ fetch: w.fetch, recordLeads: (l) => { recorded.push(...l); } });
    const gigs = await source.fetch(sourceConfig(pages), profile);
    return { gigs, recorded, requested: w.requested };
  }

  it("returns local gigs with real listing URLs and distance reasons", async () => {
    const { gigs } = await run();
    expect(gigs.map((g) => g.url)).toEqual([
      "https://careers.tallowbrook-diner.example/jobs/line-cook",
      "https://careers.tallowbrook-diner.example/jobs/server",
      "https://jobs.quillton-hardware.example/careers/cashier",
    ]);
    const distance = (g: Gig) => explainGate(g, needs, profile).rules.find((r) => r.id === "distance");
    expect(distance(gigs[0]!)).toMatchObject({ outcome: "pass", reason: "10 mi from Larkfield (Brookmere, ZZ), limit 25 mi" });
    expect(distance(gigs[2]!)).toMatchObject({ outcome: "fail", reason: "35 mi from Larkfield (Quillton, ZZ) — beyond your 25 mi radius" });
  });

  it("records on each gig the terms check its adapter made", async () => {
    const { gigs } = await run();
    expect((gigs[0]!.raw as { terms: string }).terms).toMatch(/^https:\/\/careers\.tallowbrook-diner\.example\/robots\.txt allows \/jobs for gigradar \(read \d{4}-\d{2}-\d{2}\)$/);
    expect((gigs[2]!.raw as { terms: string }).terms).toMatch(/robots\.txt answered 404 \(no rules\)/);
  });

  it("sends leads without a listing page to the check-this list, not the gigs", async () => {
    const { gigs, recorded, requested } = await run();
    expect(recorded.map((l) => [l.title, l.pageUrl])).toEqual([
      ["Dishwasher", DINER_URL],
      ["Careers page at www.marrowgate-tutoring.example", TUTORING_URL],
      ["Careers page at staff.fernhill-clinic.example", CLINIC_URL],
    ]);
    expect(recorded[2]!.reason).toMatch(/robots\.txt .* does not let gigradar read this page/);
    expect(gigs.some((g) => recorded.some((l) => l.title === g.title))).toBe(false);
    // A page robots.txt closes is never requested.
    expect(requested).not.toContain(CLINIC_URL);
  });

  it("throws when no page is configured, and when every page fails", async () => {
    const source = createLocalOpeningsSource({ fetch: fakeWeb({}).fetch, recordLeads: () => {} });
    await expect(source.fetch(sourceConfig([]), profile)).rejects.toThrow(/no employer pages/);
    const down = createLocalOpeningsSource({
      fetch: fakeWeb({ "https://careers.tallowbrook-diner.example/robots.txt": { status: 503, body: "" } }).fetch,
      recordLeads: () => {},
    });
    await expect(down.fetch(sourceConfig([DINER_URL]), profile)).rejects.toThrow(/read no page/);
  });

  it("reports a partial read with the gigs it did get", async () => {
    const source = createLocalOpeningsSource({
      fetch: fakeWeb({
        "https://careers.tallowbrook-diner.example/robots.txt": ALLOW_ALL,
        [DINER_URL]: { status: 200, body: DINER_HTML },
        "https://jobs.quillton-hardware.example/robots.txt": ALLOW_ALL,
        [HARDWARE_URL]: { status: 500, body: "" },
      }).fetch,
      recordLeads: () => {},
    });
    const err = await source.fetch(sourceConfig([DINER_URL, HARDWARE_URL]), profile).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PartialSourceFetchError);
    expect((err as PartialSourceFetchError).gigs.map((g) => g.title)).toEqual(["Line Cook", "Server"]);
  });
});
