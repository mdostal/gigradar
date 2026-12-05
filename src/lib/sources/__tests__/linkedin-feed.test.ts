import { parseHTML } from "linkedom";
import { expect, it, vi } from "vitest";
import { withBrowserSession } from "../../auth/browser-session.js";
import { linkedinFeedSource } from "../linkedin-feed.js";

vi.mock("../../auth/browser-session.js", () => ({ withBrowserSession: vi.fn() }));

it("reads all three Portunus feeds and deduplicates LinkedIn job IDs", async () => {
  const pages = new Map([
    ["/jobs/", '<li><a href="https://www.linkedin.com/jobs/view/fractional-cto-101/">Fractional CTO</a><span class="artdeco-entity-lockup__subtitle">Example Labs</span></li>'],
    ["/jobs/search/", '<a href="https://www.linkedin.com/jobs/view/101/?trk=card">Repeated CTO</a><a href="https://www.linkedin.com/jobs/view/202/">Staff Engineer</a>'],
    ["/notifications/", '<a href="https://www.linkedin.com/jobs/view/303/">Platform Lead</a><a href="https://example.test/jobs/view/404/">External job</a>'],
  ]);
  let current = new URL("https://www.linkedin.com/jobs/");
  const goto = vi.fn(async (url: string) => { current = new URL(url); });
  vi.mocked(withBrowserSession).mockImplementation(async (options, callback) => {
    expect(options).toMatchObject({ sourceId: "linkedin", sessionBackend: "portunus", url: current.href });
    const page = {
      url: () => current.href,
      goto,
      locator: (selector: string) => ({
        first: () => ({ waitFor: async () => {} }),
        evaluateAll: (read: (nodes: Element[]) => unknown) =>
          read([...parseHTML(`<main>${pages.get(current.pathname)}</main>`).document.querySelectorAll(selector)]),
      }),
    };
    return callback(page as unknown as Parameters<typeof callback>[0]);
  });
  const gigs = await linkedinFeedSource.fetch({ id: "linkedin-feed", enabled: true, settings: { searchKeywords: "platform" } },
    { name: "Fixture User", roles: [], skills: [], timezone: "UTC" });
  expect(goto.mock.calls.map(([url]) => new URL(url).search)).toEqual(["?keywords=platform&f_AL=true", "?filter=jobs"]);
  expect(gigs.map(({ externalId, title, company, raw }) => ({ externalId, title, company, raw }))).toEqual([
    { externalId: "101", title: "Fractional CTO", company: "Example Labs", raw: { feed: "recommendations" } },
    { externalId: "202", title: "Staff Engineer", company: undefined, raw: { feed: "easy-apply" } },
    { externalId: "303", title: "Platform Lead", company: undefined, raw: { feed: "alerts" } },
  ]);
});
