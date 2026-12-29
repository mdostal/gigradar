import { enrichLaddersReposts, enrichLinkedInDescriptions, MAX_DESCRIPTION_DETAILS } from "./linkedin-repost.js";
import { withBrowserSession } from "../auth/browser-session.js";
import type { Gig } from "../types.js";
import { registerSource, type Source } from "./source.js";

const LINKEDIN = "https://www.linkedin.com";
const JOB_LINKS = 'main a[href*="/jobs/view/"]';

export const linkedinFeedSource: Source = {
  id: "linkedin-feed",
  label: "LinkedIn signed-in jobs",
  auth: "browser-session",
  applicationFormat: "form-fields",
  incremental: true,
  readsClosedGigPages: true,
  async fetch(cfg): Promise<Gig[]> {
    const search = new URL("/jobs/search/", LINKEDIN);
    search.searchParams.set("keywords", String(cfg.settings?.searchKeywords ?? "fractional"));
    search.searchParams.set("f_AL", "true");

    const recommendations = new URL("/jobs/", LINKEDIN);
    return withBrowserSession(
      {
        // The existing LinkedIn session is stored under the platform name.
        sourceId: "linkedin",
        sessionBackend: "portunus",
        allowedOrigins: ["linkedin.com"],
        url: recommendations.href,
        attended: false,
        isAuthenticated: async (page) =>
          new URL(page.url()).origin === LINKEDIN &&
          await page.locator('nav a[href*="/mynetwork"]').first()
            .waitFor({ timeout: 5000 }).then(() => true, () => false),
      },
      async (page) => {
        const gigs = new Map<string, Gig>();
        const feeds = [
          { url: recommendations, kind: "recommendations" },
          { url: search, kind: "easy-apply" },
          { url: new URL("/notifications/?filter=jobs", LINKEDIN), kind: "alerts" },
        ];
        for (const [index, feed] of feeds.entries()) {
          if (index > 0) await page.goto(feed.url.href, { waitUntil: "domcontentloaded", timeout: 8000 });
          if (new URL(page.url()).origin !== LINKEDIN || !new URL(page.url()).pathname.startsWith(feed.url.pathname)) {
            throw new Error(`linkedin-feed: unexpected redirect from ${feed.kind}`);
          }
          const links = page.locator(JOB_LINKS);
          await links.first().waitFor({ timeout: 4000 }).catch(() => {});
          const rows = await links.evaluateAll((anchors) => anchors.map((anchor) => ({
            href: (anchor as HTMLAnchorElement).href,
            title: (anchor as HTMLElement).innerText.trim().split("\n")[0]?.trim(),
            company: anchor.closest("li")?.querySelector(".artdeco-entity-lockup__subtitle, .job-card-container__primary-description")?.textContent?.trim(),
          })));
          for (const row of rows) {
            const url = URL.parse(row.href);
            const externalId = url?.pathname.match(/^\/jobs\/view\/(?:[^/]+-)?(\d+)\/?$/)?.[1];
            if (url?.origin !== LINKEDIN || !externalId || !row.title || gigs.has(externalId)) continue;
            gigs.set(externalId, {
              sourceId: cfg.id, externalId, title: row.title, company: row.company,
              url: `${LINKEDIN}/jobs/view/${externalId}/`,
              raw: { feed: feed.kind },
            });
          }
        }
        if (gigs.size === 0) throw new Error("linkedin-feed: no recognizable job cards across the signed-in feeds");
        // PANT-1960: Ladders reposts are enriched from LinkedIn's public
        // posting page (linkedin-repost.ts), the same as the guest source.
        const reposts = await enrichLaddersReposts([...gigs.values()], (gig) => gig.externalId);
        // PANT-2813: the feeds' cards carry no description; read it from
        // the same public posting page, so a resume can be tailored to it.
        const details = Number(cfg.settings?.descriptionDetails ?? MAX_DESCRIPTION_DETAILS);
        return enrichLinkedInDescriptions(reposts, (gig) => gig.externalId, Number.isFinite(details) ? details : MAX_DESCRIPTION_DETAILS);
      },
    );
  },
};

registerSource(linkedinFeedSource);
