import type { Page } from "playwright";
import { pageExtractor, type PageExtractor } from "../sources/page-extractor.js";
import type { TrackerThread } from "./tracker.js";

interface ThreadSelectors {
  inbox: string;
  thread: string;
  link: string;
  counterpart: string;
  message: string;
  sender: string;
  excerpt: string;
}

/** One reader for inbox previews and rendered conversations. Only explicit
 * sender evidence and machine-readable dates can produce a reply state. */
export function boardThreadExtractor(selectors: ThreadSelectors): PageExtractor<TrackerThread> {
  return pageExtractor((doc, fields): TrackerThread[] => {
    const inbox = new URL(fields.inbox);
    const localUrl = (href: string | null | undefined): URL | undefined => {
      if (!href) return;
      try {
        const url = new URL(href, inbox);
        if (url.origin === inbox.origin && !url.username && !url.password) return url;
      } catch {
        return;
      }
    };
    const read = (el: Element, selector: string): string =>
      (el.querySelector(selector)?.textContent ?? "").replace(/\s+/g, " ").trim();
    const threads = new Map<string, TrackerThread>();
    for (const container of doc.querySelectorAll(fields.thread)) {
      const link = container.matches(fields.link) ? container : container.querySelector(fields.link);
      const address = localUrl(link?.getAttribute("href"));
      if (!address || !address.pathname.startsWith(inbox.pathname.replace(/\/$/, "") + "/")) continue;
      const id = address.pathname.replace(/\/$/, "");
      const counterpart = read(container, fields.counterpart);
      if (!counterpart) continue;

      let latest: Element | undefined;
      let lastMessageAt = "";
      const messages = container.querySelectorAll(fields.message);
      for (const message of messages.length ? messages : [container]) {
        const date = message.querySelector("time[datetime]")?.getAttribute("datetime") ?? "";
        if (!/^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/i.test(date)) continue;
        const timestamp = Date.parse(date);
        if (!Number.isFinite(timestamp)) continue;
        const iso = new Date(timestamp).toISOString();
        if (iso < lastMessageAt) continue;
        latest = message;
        lastMessageAt = iso;
      }
      if (!latest) continue;
      const marker = latest.getAttribute("data-direction");
      const sender = read(latest, fields.sender).replace(/:\s*$/, "");
      const direction = marker === "inbound" || marker === "outbound" ? marker
        : /^(?:you|me)$/i.test(sender) ? "outbound"
        : sender.toLowerCase() === counterpart.toLowerCase() ? "inbound"
        : undefined;
      if (!direction) continue;

      const company = read(container, '[data-company], a[href^="/company/"], a[href^="/company-redirect/"]');
      const profile = localUrl(container.querySelector('a[href^="/in/"], a[href^="/u/"]')?.getAttribute("href"));
      const job = localUrl(container.querySelector('a[href^="/jobs/view/"], a[href^="/jobs/"]:not([href^="/jobs/messages"]):not([href^="/jobs/applications"])')?.getAttribute("href"));
      const application = localUrl(container.querySelector('a[href^="/jobs/applications/"]')?.getAttribute("href"));
      const title = read(container, "[data-job-title]");
      const excerpt = read(latest, fields.excerpt).slice(0, 280);
      if ((threads.get(id)?.lastMessageAt ?? "") > lastMessageAt) continue;
      threads.set(id, {
        id, url: inbox.origin + id, counterpart, lastMessageAt, direction,
        ...(company && { company }),
        ...(profile && { counterpartHandle: profile.pathname.replace(/\/$/, "") }),
        ...(job && { jobUrl: job.origin + job.pathname }),
        ...(application && { applicationUrl: application.origin + application.pathname }),
        ...(title && { title }),
        ...(excerpt && { excerpt }),
      });
    }
    return [...threads.values()];
  }, selectors);
}

/** One paint of the inbox. Older threads behind pagination or an inner
 * scroller are not loaded. That behaviour was not verified on a signed-in
 * Wellfound or LinkedIn inbox (PANT-2081). */
export async function readThreadPreviews(page: Page, extractor: PageExtractor<TrackerThread>): Promise<TrackerThread[]> {
  await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
  return page.evaluate<TrackerThread[]>(extractor.script);
}
