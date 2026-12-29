// Shared by the browser script and the saved-HTML parser. The function must
// remain self-contained because the browser evaluates its source directly.
function readProfile(document: Document, pageUrl: string, rules: ProfileSelectors) {
  const views = ["public", "preview", "client", "editor", "pro"] as const;
  const months: Record<string, string> = {
    jan: "01", january: "01",
    feb: "02", february: "02",
    mar: "03", march: "03",
    apr: "04", april: "04",
    may: "05",
    jun: "06", june: "06",
    jul: "07", july: "07",
    aug: "08", august: "08",
    sep: "09", sept: "09", september: "09",
    oct: "10", october: "10",
    nov: "11", november: "11",
    dec: "12", december: "12",
  };
  // Object methods stay standalone when tsx/esbuild preserves function names.
  const reader = {
    clean(text: string | null | undefined) {
      return text?.replace(/\s+/g, " ").trim() || undefined;
    },
    value(node: Element) {
      const tag = node.tagName.toUpperCase();
      if (tag === "SELECT") {
        const selected = node.querySelector("option[selected]") ?? node.querySelector("option");
        const liveValue = "value" in node && typeof node.value === "string" ? node.value : undefined;
        return reader.clean(selected?.textContent ?? liveValue);
      }
      const liveValue = "value" in node && typeof node.value === "string" ? node.value : undefined;
      return reader.clean(liveValue ?? node.getAttribute("content") ?? node.getAttribute("value") ?? node.textContent);
    },
    safeQuery(root: ParentNode, selector: string): Element[] {
      if (!selector) return [];
      try {
        return Array.from(root.querySelectorAll(selector));
      } catch {
        return [];
      }
    },
    values(root: ParentNode, field: string, fallback = "") {
      const selector = rules[field] ?? fallback;
      const marked = reader.safeQuery(root, `[data-profile-field="${field}"]`);
      const platformNodes = marked.length || !selector ? marked : reader.safeQuery(root, selector);
      // Profile edit pages can expose the same fields as form controls.
      const nodes = platformNodes.length ? platformNodes : reader.safeQuery(
        root,
        `input[name="${field}"], textarea[name="${field}"], select[name="${field}"]`,
      );
      return Array.from(new Set(nodes.map(reader.value).filter((text): text is string => Boolean(text))));
    },
    byLabel(root: ParentNode, pattern: RegExp): string[] {
      const found: string[] = [];
      for (const label of reader.safeQuery(root, "label")) {
        const labelText = reader.clean(label.textContent);
        if (!labelText || !pattern.test(labelText)) continue;
        const forId = label.getAttribute("for");
        if (forId) {
          const target = "getElementById" in document ? document.getElementById(forId) : root.querySelector(`#${forId}`);
          const val = target ? reader.value(target) : undefined;
          if (val) { found.push(val); continue; }
        }
        const nested = label.querySelector("input, textarea, select");
        if (nested) {
          const val = reader.value(nested);
          if (val) { found.push(val); continue; }
        }
        const next = label.nextElementSibling;
        if (next) {
          const val = reader.value(next);
          if (val && val !== labelText) { found.push(val); continue; }
        }
      }
      for (const el of reader.safeQuery(root, "input[aria-label], textarea[aria-label], select[aria-label]")) {
        const aria = reader.clean(el.getAttribute("aria-label"));
        if (!aria || !pattern.test(aria)) continue;
        const val = reader.value(el);
        if (val) found.push(val);
      }
      for (const dt of reader.safeQuery(root, "dt")) {
        const dtText = reader.clean(dt.textContent);
        if (!dtText || !pattern.test(dtText)) continue;
        const dd = dt.nextElementSibling;
        if (dd && dd.tagName.toUpperCase() === "DD") {
          const val = reader.value(dd);
          if (val) found.push(val);
        }
      }
      return Array.from(new Set(found));
    },
    sectionByHeading(root: ParentNode, pattern: RegExp): Element | undefined {
      for (const heading of reader.safeQuery(root, 'h1, h2, h3, h4, [role="heading"]')) {
        const text = reader.clean(heading.textContent);
        if (!text || !pattern.test(text)) continue;
        const section = heading.closest("section, article");
        if (section) return section;
        if (heading.parentElement) return heading.parentElement;
      }
      return undefined;
    },
    sectionText(root: ParentNode, pattern: RegExp): string | undefined {
      const section = reader.sectionByHeading(root, pattern);
      if (!section) return undefined;
      const bodyNodes = reader.safeQuery(section, "p, [data-testing-id], div")
        .filter((el) => !el.matches('h1, h2, h3, h4, [role="heading"]') && el.children.length === 0);
      const texts = bodyNodes.map(reader.value).filter((t): t is string => Boolean(t && !pattern.test(t)));
      return texts.length ? Array.from(new Set(texts)).join(" ") : undefined;
    },
    sectionItems(root: ParentNode, pattern: RegExp): string[] {
      const section = reader.sectionByHeading(root, pattern);
      if (!section) return [];
      const items = reader.safeQuery(section, 'li, [role="listitem"], [data-testing-id*="skill" i], [data-testid*="skill" i], [data-test*="skill" i]');
      return Array.from(new Set(
        items.map(reader.value).filter((t): t is string => Boolean(t && !pattern.test(t))),
      ));
    },
    date(value: string | undefined): string | undefined {
      if (!value) return undefined;
      const trimmed = value.trim();
      if (/^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?$/.test(trimmed)) {
        if (trimmed.length < 10) return trimmed;
        const parsed = new Date(trimmed);
        return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().startsWith(trimmed) ? trimmed : undefined;
      }
      const monthYear = trimmed.match(/^([A-Za-z]{3,9})\.?\s+(\d{4})$/);
      if (monthYear) {
        const mm = months[(monthYear[1] ?? "").toLowerCase()];
        if (mm && monthYear[2]) return `${monthYear[2]}-${mm}`;
      }
      const yearOnly = trimmed.match(/^(\d{4})$/);
      if (yearOnly) return yearOnly[1];
      return undefined;
    },
    parseDateRange(raw: string | undefined): { start?: string; end?: string | null } | undefined {
      if (!raw) return undefined;
      const cleaned = raw.split("·")[0]?.trim() ?? "";
      const match = cleaned.match(
        /((?:[A-Za-z]{3,9}\.?\s+)?\d{4}(?:-\d{2}(?:-\d{2})?)?)\s*(?:-|–|—|to)\s*(present|current|now|(?:[A-Za-z]{3,9}\.?\s+)?\d{4}(?:-\d{2}(?:-\d{2})?)?)/i,
      );
      if (!match) return undefined;
      const start = reader.date(match[1]);
      if (!start) return undefined;
      const endRaw = (match[2] ?? "").trim();
      const end = /^(present|current|now)$/i.test(endRaw) ? null : reader.date(endRaw);
      return { start, end };
    },
    employmentFromRow(row: Element) {
      const explicitEmployer = reader.values(row, "employer", '[itemprop="hiringOrganization"] [itemprop="name"]')[0];
      const explicitTitle = reader.values(row, "title", '[itemprop="jobTitle"], :scope > [itemprop="name"]')[0];
      const explicitStart = reader.values(row, "start", '[itemprop="startDate"]')[0];
      const explicitEnd = reader.values(row, "end", '[itemprop="endDate"]')[0];
      if (explicitEmployer) {
        return {
          employer: explicitEmployer,
          title: explicitTitle,
          start: reader.date(explicitStart),
          end: explicitEnd && /^(present|current|now)$/i.test(explicitEnd) ? null : reader.date(explicitEnd),
        };
      }

      const titleSel = rules.employmentTitle || 'h3, h4, strong, [data-testing-id="profile-project-card-title-text"]';
      const employerSel = rules.employmentEmployer || "";
      const dateSel = rules.employmentDates || "time";

      let title = reader.safeQuery(row, titleSel).map(reader.value).find(Boolean);
      let employer = employerSel ? reader.safeQuery(row, employerSel).map(reader.value).find(Boolean) : undefined;
      let dateRange: { start?: string; end?: string | null } | undefined;

      for (const node of reader.safeQuery(row, dateSel)) {
        dateRange = reader.parseDateRange(reader.value(node));
        if (dateRange) break;
      }

      // Collect leaf text lines inside the row to fill in missing employer/title/dates.
      const lines: string[] = [];
      for (const el of reader.safeQuery(row, "h3, h4, p, span, div, time")) {
        if (el.children.length > 0) continue;
        const t = reader.value(el);
        if (t && !lines.includes(t)) lines.push(t);
      }
      if (!dateRange) {
        for (const line of lines) {
          const parsed = reader.parseDateRange(line);
          if (parsed) { dateRange = parsed; break; }
        }
      }
      const nonDateLines = lines.filter((line) => !reader.parseDateRange(line));
      if (!title && nonDateLines.length > 0) title = nonDateLines[0];
      if (!employer) {
        const candidate = nonDateLines.find((line) => line !== title);
        if (candidate) employer = candidate.split("·")[0]?.trim() || candidate;
      }
      if (!employer) return undefined;
      return {
        employer,
        title,
        start: dateRange?.start,
        end: dateRange?.end,
      };
    },
    employment(root: ParentNode) {
      const explicitRows = reader.safeQuery(root, '[data-profile-employment], [itemprop="hasOccupation"]');
      const configuredRows = !explicitRows.length && rules.employmentItem
        ? reader.safeQuery(root, rules.employmentItem)
        : [];
      let rows = explicitRows.length ? explicitRows : configuredRows;
      if (!rows.length) {
        const expSection = reader.sectionByHeading(root, /^(work\s+)?experience$|^work\s+history$|^projects$|^employment$/i);
        if (expSection) {
          rows = reader.safeQuery(expSection, 'li, article, [role="listitem"]');
        }
      }
      const results: { employer: string; title?: string; start?: string; end?: string | null }[] = [];
      for (const row of rows) {
        const item = reader.employmentFromRow(row);
        if (item) results.push(item);
      }
      return results;
    },
    read(root: ParentNode) {
      const linkSelector = '[data-profile-field="links"] a[href], a[data-profile-field="links"][href], a[itemprop="sameAs"][href], a[itemprop="url"][href]';
      const links = reader.safeQuery(root, linkSelector).flatMap((node) => {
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

      const headline = reader.values(root, "headline", '[itemprop="headline"]')[0]
        ?? reader.byLabel(root, /^(professional\s+)?(headline|title|primary\s+role|role)$/i)[0]
        ?? reader.sectionText(root, /^(headline|title)$/i);
      const location = reader.values(root, "location", '[itemprop="addressLocality"]')[0]
        ?? reader.byLabel(root, /^(location|city|where\s+are\s+you\s+based|based\s+in)/i)[0]
        ?? reader.sectionText(root, /^location$/i);
      const summary = reader.values(root, "summary", '[itemprop="description"]')[0]
        ?? reader.byLabel(root, /^(about|bio|summary|about\s+you)$/i)[0]
        ?? reader.sectionText(root, /^(about|summary|bio|about\s+you)$/i);
      const rawTitles = reader.values(root, "titles", '[itemprop="jobTitle"]');
      const titles = rawTitles.length
        ? rawTitles
        : Array.from(new Set(employment.map((e) => e.title).filter((t): t is string => Boolean(t))));
      const rawSkills = reader.values(root, "skills", '[itemprop="knowsAbout"]');
      const skills = rawSkills.length ? rawSkills : reader.sectionItems(root, /^skills$/i);
      const rate = reader.values(root, "rate", '[itemprop="priceRange"]')[0]
        ?? reader.byLabel(root, /^(hourly\s+rate|rate|desired\s+salary|compensation|day\s+rate)/i)[0]
        ?? reader.sectionText(root, /^(hourly\s+rate|rate|compensation)$/i);
      const availability = reader.values(root, "availability", '[itemprop="availability"]')[0]
        ?? reader.byLabel(root, /^(availability|weekly\s+hours|hours\s+per\s+week|job\s+search\s+status|open\s+to\s+work)/i)[0]
        ?? reader.sectionText(root, /^(availability|open\s+to\s+work|job\s+search\s+status)$/i);

      return {
        ...(employment.length ? { employment } : {}),
        headline,
        location,
        summary,
        titles,
        skills,
        rate,
        availability,
        links: Array.from(new Set(links)),
        testimonialCount: testimonials && /^\d+$/.test(testimonials) ? Number(testimonials) : undefined,
        completenessHints: reader.values(root, "completenessHints"),
      };
    },
  };

  const appPath = pageUrl.match(/^https?:\/\/app\.gofractional\.com(\/[^?#]*)/i)?.[1]?.replace(/\/$/, "");
  if (appPath === "/settings/work") {
    // Never apply generic text, rate or link selectors on the private settings page.
    const hours = document.querySelector<HTMLInputElement>('input[name="hoursPerWeekAvailable"], input#hoursPerWeekAvailable');
    const value = hours?.value.trim();
    const toggle = [...document.querySelectorAll('input[type="checkbox"], [role="switch"]')].find((node) =>
      /full[ _-]*time/i.test([node.id, node.getAttribute("name"), node.getAttribute("aria-label"),
        node.closest("label")?.textContent, ...[...document.querySelectorAll("label[for]")]
          .filter((label) => node.id && label.getAttribute("for") === node.id).map((label) => label.textContent)].join(" ")));
    const enabled = toggle?.getAttribute("aria-checked") ?? (toggle?.matches("input")
      ? String((toggle as HTMLInputElement).checked ?? toggle.hasAttribute("checked")) : undefined);
    const availability = [
      value && /^\d+(?:\.\d+)?$/.test(value) ? value + " hrs/week" : undefined,
      enabled === "true" ? "full-time on" : enabled === "false" ? "full-time off" : undefined,
    ].filter(Boolean).join(", ");
    return { url: pageUrl, views: [{ view: "editor" as const, availability: availability || undefined }] };
  }
  const markedViews = views.flatMap((view) => {
    const root = document.querySelector(`[data-profile-view="${view}"]`);
    return root ? [{ view, ...reader.read(root) }] : [];
  });
  if (appPath && !markedViews.length) {
    const client = document.querySelector('[data-testid="client-preview"], [aria-label="View as client"]:not(button):not(a)');
    const editor = document.querySelector('form:has(input[name="headline"]), form:has(textarea[name="bio"])');
    const card = document.querySelector('[data-testid="pro-card"], [aria-label="Pro card"]');
    if (appPath === "/pro") return { url: pageUrl, views: [{ view: "pro" as const, ...reader.read(card ?? document) }] };
    if (client || /\/client$/.test(appPath) || /[?&]view=client\b/i.test(pageUrl)) {
      return { url: pageUrl, views: [
        ...(client && editor ? [{ view: "editor" as const, ...reader.read(editor) }] : []),
        { view: "client" as const, ...reader.read(client ?? document) },
      ] };
    }
    if (/^\/profile(?:\/experience)?$/.test(appPath)) {
      return { url: pageUrl, views: [{ view: "editor" as const, ...reader.read(document) }] };
    }
  }
  return { url: pageUrl, views: markedViews.length ? markedViews : [reader.read(document)] };
}

export type ProfileSelectors = Readonly<Record<string, string>>;

export function profileExtractorScript(selectors: ProfileSelectors): string {
  return `JSON.stringify((${readProfile.toString()})(document, location.href, ${JSON.stringify(selectors)}))`;
}

export { readProfile };

/** ISO date (YYYY-MM-DD) each platform's profile layout was last checked on a signed-in page. */
export const PROFILE_LAYOUT_CHECKED_AT: Readonly<Record<string, string>> = {
  linkedin: "2026-12-14",
  wellfound: "2026-12-14",
  gofractional: "2026-12-14",
  ateam: "2026-12-14",
  braintrust: "2026-12-14",
};

// Selectors prefer visible headings, labels, ARIA attributes, and stable ids /
// data-testing-id attributes over generated class names.
export const PROFILE_SELECTORS = {
  linkedin: {
    headline: 'main [data-field="headline"], main h1 + div, main h1 + p, [aria-label="Headline"], [itemprop="headline"]',
    location: 'main [data-field="location"], [aria-label="Location"], [itemprop="addressLocality"]',
    summary: 'section:has(#about) p, #about ~ div p, [itemprop="description"]',
    titles: 'section:has(#experience) li h3, #experience ~ div li h3, [itemprop="jobTitle"]',
    skills: 'section:has(#skills) li, #skills ~ div li, [itemprop="knowsAbout"]',
    availability: '[aria-label*="Open to work" i], [data-field="availability"], [itemprop="availability"]',
    employmentItem: 'section:has(#experience) li, #experience ~ div li, [data-profile-employment], [itemprop="hasOccupation"]',
    employmentTitle: "h3, h4, strong",
  },
  wellfound: {
    headline: 'input[name="headline"], textarea[name="headline"], [aria-label="Headline"], [data-test="ProfileHeadline"], [itemprop="headline"]',
    location: 'input[name="location"], [aria-label="Location"], [data-test="ProfileLocation"], [itemprop="addressLocality"]',
    summary: 'textarea[name="bio"], textarea[name="summary"], [aria-label="Bio"], [data-test="ProfileBio"], [itemprop="description"]',
    rate: 'input[name="salary"], input[name="rate"], [aria-label*="salary" i], [aria-label*="rate" i], [itemprop="priceRange"]',
    availability: 'select[name="job_search_status"], [aria-label*="job search" i], [aria-label*="availability" i], [itemprop="availability"]',
    skills: '[data-test="SkillTag"], [itemprop="knowsAbout"]',
  },
  gofractional: {
    headline: 'input[name="headline"], input[name="title"], [aria-label="Headline"], [data-testid="profile-headline"], [itemprop="headline"], [itemprop="jobTitle"], [data-testid="card-headline"]',
    location: 'input[name="location"], [aria-label="Location"], [itemprop="addressLocality"]',
    summary: 'textarea[name="bio"], textarea[name="summary"], [aria-label="About"], [itemprop="description"]',
    rate: 'input[name="hourlyRate"], input[name="rate"], [aria-label*="rate" i], [data-testid="hourly-rate"], [itemprop="priceRange"]',
    availability: 'input[name="availability"], select[name="availability"], [aria-label*="availability" i], [data-testid="availability"], [itemprop="availability"]',
    skills: '[data-testid="skill-tag"], [itemprop="knowsAbout"]',
  },
  ateam: {
    // Verified live 2026-12-14: A.Team exposes data-testing-id attributes on rendered profiles.
    headline: '[data-testing-id="profile-title"], [data-testing-id="profile-headline"], [data-testing-id="profile-full-name"] + p, [data-testing-id="profile-full-name"] + div, [itemprop="headline"]',
    location: '[data-testing-id="profile-location"], [itemprop="addressLocality"]',
    summary: '[data-testing-id="profile-about-you-text"], [itemprop="description"]',
    skills: '[data-testing-id="skill-tag"], [data-testing-id="profile-skill"], [itemprop="knowsAbout"]',
    availability: '[data-testing-id="profile-availability-hours-text"], [itemprop="availability"]',
    rate: '[data-testing-id="profile-rate-text"], [itemprop="priceRange"]',
    employmentItem: '[data-testing-id="profile-project-card"], [data-profile-employment], [itemprop="hasOccupation"]',
    employmentTitle: '[data-testing-id="profile-project-card-title-text"], h3, h4',
  },
  builtin: {
    headline: '[itemprop="headline"], [aria-label="Professional headline"]',
  },
  braintrust: {
    headline: 'input[name="headline"], [aria-label="Headline"], [data-testid="talent-headline"], [itemprop="headline"]',
    location: 'input[name="location"], [aria-label="Location"], [itemprop="addressLocality"]',
    summary: 'textarea[name="bio"], textarea[name="about"], [aria-label="About"], [itemprop="description"]',
    rate: 'input[name="hourly_rate"], input[name="rate"], [aria-label*="hourly rate" i], [data-testid="talent-hourly-rate"], [itemprop="priceRange"]',
    availability: 'input[name="availability"], select[name="availability"], [aria-label*="availability" i], [itemprop="availability"]',
    skills: '[data-testid="skill-chip"], [itemprop="knowsAbout"]',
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
