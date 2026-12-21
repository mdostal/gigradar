import { z } from "zod";
import { pageExtractor } from "../sources/page-extractor.js";

export const WatchPageKind = z.enum(["navigation", "program", "notifications", "changelog"]);
export type WatchPageKind = z.infer<typeof WatchPageKind>;

export const WatchPageUrl = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password;
}, "Use an HTTP(S) URL without credentials");

export const WatchItem = z.object({
  kind: z.enum(["section", "program", "notification", "announcement"]),
  title: z.string().trim().min(1).max(300),
  url: WatchPageUrl.optional(),
  dates: z.string().max(2000).optional(),
  terms: z.string().max(4000).optional(),
  state: z.string().max(2000).optional(),
}).strict();

export type WatchItem = z.infer<typeof WatchItem>;

/** Standalone DOM reader. The same function runs in a browser and on saved HTML. */
function readWatchPage(doc: Document, kind: WatchPageKind, url: string): WatchItem[] {
  // Keep helpers as methods. tsx's keepNames transform wraps assigned
  // functions in a module-level helper unavailable in the browser.
  const read = {
    text(element: Element | null | undefined, limit: number) {
      return element?.textContent?.replace(/\s+/g, " ").trim().slice(0, limit) || undefined;
    },
    address(value: string | null | undefined) {
      if (!value || value.startsWith("#")) return undefined;
      try {
        const resolved = new URL(value, url);
        if (!["http:", "https:"].includes(resolved.protocol) || resolved.username || resolved.password) return undefined;
        // Page captures never need tracking or sign-in parameters.
        resolved.search = "";
        resolved.hash = "";
        return resolved.href;
      } catch {
        return undefined;
      }
    },
    details(element: Element, label: RegExp, limit: number) {
      return [...element.querySelectorAll("dt")]
        .filter((term) => label.test(read.text(term, 300) ?? "") && term.nextElementSibling?.matches("dd"))
        .map((term) => read.text(term.nextElementSibling, limit))
        .filter(Boolean).join(" · ").slice(0, limit) || undefined;
    },
  };

  const rows: WatchItem[] = [];
  for (const link of doc.querySelectorAll('nav a[href], [role="navigation"] a[href]')) {
    const title = read.text(link, 300) ?? link.getAttribute("aria-label")?.trim().slice(0, 300);
    const href = read.address(link.getAttribute("href"));
    if (title && href) rows.push({ kind: "section", title, url: href });
  }

  if (kind === "navigation") return rows;
  const main = doc.querySelector('main, [role="main"]') ?? doc.body;
  const goSettings = /^https:\/\/app\.gofractional\.com\/(community|partnerships|settings\/notifications)\/?$/.test(url);
  if (goSettings) {
    for (const control of main.querySelectorAll('input[type="checkbox"], [role="switch"]')) {
      const label = [...main.querySelectorAll("label[for]")].find((el) => control.id && el.getAttribute("for") === control.id);
      const title = control.getAttribute("aria-label") || read.text(label ?? control.closest("label"), 300)
        || control.getAttribute("name");
      const state = control.getAttribute("aria-checked") ?? (control.matches("input")
        ? String((control as HTMLInputElement).checked ?? control.hasAttribute("checked")) : undefined);
      if (title && state) rows.push({ kind: kind === "notifications" ? "notification" : "program", title, state });
    }
  }
  const explicit = main.querySelectorAll("[data-watch-item]");
  const cards = main.querySelectorAll(goSettings
    ? 'article, section, [role="article"], li, [role="listitem"], [data-testid*="card"]'
    : 'article, [role="article"], ul > li, ol > li, [role="listitem"]');
  const elements = explicit.length ? [...explicit] : [...cards].filter((card) =>
    !card.closest('nav, [role="navigation"]') && ![...cards].some((other) => other !== card && other.contains(card)));
  for (const element of elements.length ? elements : kind === "program" ? [main] : []) {
    const heading = element.querySelector("h1, h2, h3, h4, [role=heading]");
    const link = heading?.querySelector("a[href]") ?? element.querySelector("a[href]");
    const title = read.text(heading ?? link ?? element, 300);
    if (!title) continue;
    const times = [...element.querySelectorAll("time")]
      .map((time) => time.getAttribute("datetime") || read.text(time, 300)).filter(Boolean).join(" · ").slice(0, 2000);
    rows.push({
      kind: kind === "program" ? "program" : kind === "notifications" ? "notification" : "announcement",
      title,
      url: goSettings ? undefined : read.address(link?.getAttribute("href")),
      dates: read.text(element.querySelector("[data-watch-dates]"), 2000)
        ?? read.details(element, /date|deadline|opens|closes|schedule|upcoming/i, 2000) ?? (times || undefined),
      terms: read.text(element.querySelector("[data-watch-terms]"), 4000)
        ?? read.details(element, /terms|eligibility|price|cost|benefits/i, 4000)
        ?? read.text(goSettings ? element : element.querySelector("p"), 4000),
      state: kind === "program" || goSettings ? read.text(element.querySelector("[data-watch-state]"), 2000)
        ?? read.details(element, /status|membership|waitlist|intro|points|badges|access/i, 2000)
        ?? (goSettings ? read.text(element.querySelector('[role="status"], [data-state]') ?? element, 2000) : undefined) : undefined,
    });
  }
  return rows;
}

export function watchPageExtractor(kind: WatchPageKind, url: string) {
  return pageExtractor(readWatchPage, kind, WatchPageUrl.parse(url));
}
