// Shared by the browser script and the saved-HTML parser. The function must
// remain self-contained because the browser evaluates its source directly.
function readProfile(document: Document, pageUrl: string, rules: ProfileSelectors) {
  const views = ["public", "preview", "client"] as const;
  // Object methods stay standalone when tsx preserves function names.
  const reader = {
    clean(text: string | null | undefined) {
      return text?.replace(/\s+/g, " ").trim() || undefined;
    },
    value(node: Element) {
      const liveValue = "value" in node && typeof node.value === "string" ? node.value : undefined;
      return reader.clean(liveValue ?? node.getAttribute("content") ?? node.getAttribute("value") ?? node.textContent);
    },
    values(root: ParentNode, field: string, fallback = "") {
      const selector = rules[field] ?? fallback;
      const marked = Array.from(root.querySelectorAll(`[data-profile-field="${field}"]`));
      const platformNodes = marked.length || !selector ? marked : Array.from(root.querySelectorAll(selector));
      // Profile edit pages can expose the same fields as form controls.
      const nodes = platformNodes.length ? platformNodes : Array.from(
        root.querySelectorAll(`input[name="${field}"], textarea[name="${field}"]`),
      );
      return Array.from(new Set(nodes.map(reader.value).filter((text): text is string => Boolean(text))));
    },
    employment(root: ParentNode) {
      return Array.from(root.querySelectorAll('[data-profile-employment], [itemprop="hasOccupation"]')).flatMap((row) => {
        const employer = reader.values(row, "employer", '[itemprop="hiringOrganization"] [itemprop="name"]')[0];
        if (!employer) return [];
        const title = reader.values(row, "title", '[itemprop="jobTitle"], :scope > [itemprop="name"]')[0];
        const start = reader.values(row, "start", '[itemprop="startDate"]')[0];
        const end = reader.values(row, "end", '[itemprop="endDate"]')[0];
        const date = (value: string | undefined) => {
          if (!value || !/^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?$/.test(value)) return undefined;
          if (value.length < 10) return value;
          const parsed = new Date(value);
          return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().startsWith(value) ? value : undefined;
        };
        return [{
          employer, title,
          start: date(start),
          end: end && /^(present|current)$/i.test(end) ? null : date(end),
        }];
      });
    },
    read(root: ParentNode) {
      const linkSelector = '[data-profile-field="links"] a[href], a[data-profile-field="links"][href], a[itemprop="sameAs"][href], a[itemprop="url"][href]';
      const links = Array.from(root.querySelectorAll(linkSelector)).flatMap((node) => {
        const href = node.getAttribute("href")?.trim();
        if (!href) return [];
        try {
          const url = new URL(href, pageUrl);
          return /^https?:$/.test(url.protocol) && !url.username && !url.password ? [url.href] : [];
        } catch {
          return [];
        }
      });
      const testimonials = reader.values(root, "testimonialCount", '[itemprop="reviewCount"]')[0];
      const employment = reader.employment(root);
      return {
        ...(employment.length ? { employment } : {}),
        headline: reader.values(root, "headline", '[itemprop="headline"]')[0],
        location: reader.values(root, "location", '[itemprop="addressLocality"]')[0],
        summary: reader.values(root, "summary", '[itemprop="description"]')[0],
        titles: reader.values(root, "titles", '[itemprop="jobTitle"]'),
        skills: reader.values(root, "skills", '[itemprop="knowsAbout"]'),
        rate: reader.values(root, "rate", '[itemprop="priceRange"]')[0],
        availability: reader.values(root, "availability", '[itemprop="availability"]')[0],
        links: Array.from(new Set(links)),
        testimonialCount: testimonials && /^\d+$/.test(testimonials) ? Number(testimonials) : undefined,
        completenessHints: reader.values(root, "completenessHints"),
      };
    },
  };

  const markedViews = views.flatMap((view) => {
    const root = document.querySelector(`[data-profile-view="${view}"]`);
    return root ? [{ view, ...reader.read(root) }] : [];
  });
  return { url: pageUrl, views: markedViews.length ? markedViews : [reader.read(document)] };
}

export type ProfileSelectors = Readonly<Record<string, string>>;

export function profileExtractorScript(selectors: ProfileSelectors): string {
  return `JSON.stringify((${readProfile.toString()})(document, location.href, ${JSON.stringify(selectors)}))`;
}

export { readProfile };

export const PROFILE_SELECTORS = {
  linkedin: {
    headline: "main .text-body-medium.break-words, [itemprop=headline]",
    location: "main .text-body-small.inline.t-black--light.break-words, [itemprop=addressLocality]",
    summary: "section:has(#about) .inline-show-more-text, [itemprop=description]",
    titles: "section:has(#experience) li .t-bold span[aria-hidden=true], [itemprop=jobTitle]",
    skills: "section:has(#skills) li .t-bold span[aria-hidden=true], [itemprop=knowsAbout]",
  },
  wellfound: {
    headline: '[data-test="ProfileHeadline"], [itemprop=headline]',
    summary: '[data-test="ProfileBio"], [itemprop=description]',
  },
  gofractional: {
    headline: '[data-testid="profile-headline"], [itemprop=headline]',
    rate: '[data-testid="hourly-rate"], [itemprop=priceRange]',
    availability: '[data-testid="availability"], [itemprop=availability]',
  },
  ateam: {
    headline: '[data-testing-id="profile-title"], [itemprop=headline]',
    skills: '[data-testing-id="profile-skill"], [itemprop=knowsAbout]',
  },
  builtin: {
    headline: '[itemprop="headline"], [aria-label="Professional headline"]',
  },
  braintrust: {
    headline: '[data-testid="talent-headline"], [itemprop=headline]',
    rate: '[data-testid="talent-hourly-rate"], [itemprop=priceRange]',
  },
} satisfies Readonly<Record<string, ProfileSelectors>>;

export function selectorsForProfile(platform: string): ProfileSelectors {
  if (platform === "website") return WEBSITE_SELECTORS;
  return Object.hasOwn(PROFILE_SELECTORS, platform)
    ? PROFILE_SELECTORS[platform as keyof typeof PROFILE_SELECTORS]
    : {};
}

export const WEBSITE_SELECTORS: ProfileSelectors = {
  headline: '[itemprop="headline"], main h1, meta[property="og:title"], title',
  summary: '[itemprop="description"], meta[name="description"]',
};
