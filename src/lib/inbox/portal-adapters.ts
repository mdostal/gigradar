import type { Page } from "playwright";
import { getPlatform } from "../accounts/platforms.js";
import { domainMatchesAllowlist, filterStorageStateToAllowlist, launchScopedChromium } from "../auth/browser-session.js";
import { acquireRealChrome, releaseRealChrome } from "../auth/real-chrome.js";
import { platformAllowlist } from "../sources/origins.js";
import {
  getPlatformInboxAdapter, registerPlatformInboxAdapter, type InboxHandoff,
  type PlatformInboxAdapter, type PlatformInboxContext, type PlatformInboxResult,
} from "./platform-adapter.js";
import { appendPreviews, portalRows, readPreview, rowSelector, type Portal, type Surface } from "./portal-dom.js";

const nextRead = new Map<string, number>();

export class InboxRateLimit extends Error {
  constructor(readonly retryAt: number) {
    super("Inbox read deferred until " + new Date(retryAt).toISOString());
  }
}

// Reserve synchronously before opening a browser, including for failed reads.
// Never return a throttled attempt as a successful empty inbox.
function reserve(id: string) {
  const now = Date.now();
  const retryAt = nextRead.get(id) ?? 0;
  if (retryAt > now) throw new InboxRateLimit(retryAt);
  nextRead.set(id, inboxRetryAt(id, now));
}

export function inboxRetryAt(id: string, now: number) {
  const minutes = id === "linkedin" ? 360 : 15;
  return now + Math.round(minutes * 60_000 * (1 + Math.random() * 0.2));
}

function allowed(url: URL, hosts: string[]) {
  return url.protocol === "https:" && !url.username && !url.password && domainMatchesAllowlist(url.hostname, hosts);
}

function empty(authState: PlatformInboxResult["authState"]): PlatformInboxResult {
  return { authState, threads: [], invites: [] };
}

async function handoff(ctx: PlatformInboxContext, platformId: string, url: string,
  reason: InboxHandoff["reason"], result = empty("ok")) {
  result.handoff = { platformId, url, reason, browser: platformId === "linkedin" ? "real-chrome" : "t3-preview" };
  await ctx.onHandoff?.(result.handoff);
  return result;
}

function routes(id: Portal) {
  const platform = getPlatform(id)!;
  const pages: { url: string; surface: Surface }[] = [];
  if (id === "btg" || id === "catalant") {
    for (const p of platform.openProjectPages ?? []) pages.push({ url: p.url, surface: "matches" });
    for (const p of platform.applicationPages ?? []) pages.push({ url: p.url, surface: "applications" });
  }
  for (const p of platform.inboxPages ?? []) pages.push({ url: p.url, surface: "messages" });
  return pages;
}

function redirectState(current: URL, hosts: string[]) {
    if (/\/(checkpoint|challenge|captcha|mfa|verify)\b/i.test(current.pathname)) return "challenge";
    if (!allowed(current, hosts) || /\/(login|log-in|signin|sign-in|authwall|uas\/login)\b/i.test(current.pathname)) return "expired";
}

// Only hand off a catalogue URL. Never follow an arbitrary link from a message.
async function genericDestination(page: Page, id: string, fallback: string) {
  const links = await page.evaluate(() => Array.from(document.querySelectorAll("nav a[href]"))
    .filter(a => /^(my inbox|inbox|messages)$/i.test(a.textContent?.trim() ?? ""))
    .map(a => (a as HTMLAnchorElement).pathname));
  return getPlatform(id)?.inboxPages?.find(p => links.includes(new URL(p.url).pathname))?.url ?? fallback;
}

async function scan(id: Portal, ctx: PlatformInboxContext, page: Page, hosts: string[], navigate: boolean) {
  const result = empty("ok");
  const pages = routes(id);
  let drift: string | undefined;
  for (const { url, surface } of pages) {
    if (!allowed(new URL(url), hosts)) throw new Error("Inbox address outside platform allowlist");
    // A caller-owned tab is a single snapshot. Never move it or close it.
    if (navigate) {
      if (url !== pages[0]?.url) await new Promise(resolve => setTimeout(resolve, 1500 + Math.random() * 1500));
      const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      const status = response?.status();
      if (status === 401) return empty("expired");
      if (status === 403 || status === 429) return empty("challenge");
    }
    const initial = redirectState(new URL(page.url()), hosts);
    if (initial) return empty(initial);
    const selector = rowSelector(id);
    await page.locator(selector + ', input[type=password], .inbox-empty, #challenge-form').first()
      .waitFor({ state: "attached", timeout: 5000 }).catch(() => {});
    const actual = new URL(page.url());
    const redirected = redirectState(actual, hosts);
    if (redirected) return empty(redirected);
    const snapshot = await page.evaluate(readPreview, selector);
    if (snapshot.authState !== "ok") return empty(snapshot.authState);
    const target = pages.find(p => p.url.replace(/\/$/, "") === (actual.origin + actual.pathname).replace(/\/$/, ""));
    if (!target || (navigate && target.surface !== surface) ||
        !appendPreviews(result, id, ctx.accountId ?? id, actual, target.surface, snapshot)) {
      drift ??= await genericDestination(page, id, target?.url ?? url);
    }
    if (!navigate) break;
  }
  return drift ? handoff(ctx, id, drift, "layout", result) : result;
}

function adapter(id: Portal): PlatformInboxAdapter {
  return {
    platformId: id,
    async fetchInbox(ctx) {
      const hosts = platformAllowlist(id) ?? [];
      if (ctx.page && id === "linkedin") {
        // An arbitrary Page cannot prove which browser tier created it.
        return handoff(ctx, id, routes(id)[0]!.url, "real-chrome-required");
      }
      reserve(id);
      if (ctx.page) return scan(id, ctx, ctx.page, hosts, false);
      const state = filterStorageStateToAllowlist(ctx.storageState, hosts);
      if (!state.cookies.length && !state.origins.length) return empty("expired");
      const session = id === "linkedin" ? await acquireRealChrome() : await launchScopedChromium(true, "portal inbox");
      try {
        const context = await session.browser.newContext({ storageState: state });
        try {
          return await scan(id, ctx, await context.newPage(), hosts, true);
        } finally {
          await context.close();
        }
      } finally {
        if ("handle" in session) await releaseRealChrome(session.browser, session.handle);
        else await session.close();
      }
    },
  };
}

export function registerPortalInboxAdapters() {
  for (const id of Object.keys(portalRows) as Portal[]) {
    if (!getPlatformInboxAdapter(id)) registerPlatformInboxAdapter(adapter(id));
  }
}

/** Entry point for sweeps. Unknown layouts only yield a visible-browser request. */
export async function fetchPortalInbox(id: string, ctx: PlatformInboxContext): Promise<PlatformInboxResult> {
  registerPortalInboxAdapters();
  const reader = getPlatformInboxAdapter(id);
  if (reader) return reader.fetchInbox(ctx);
  const platform = getPlatform(id);
  if (!platform) throw new Error("Unknown inbox platform");
  let url = platform.inboxPages?.[0]?.url ?? platform.home;
  if (ctx.page && allowed(new URL(ctx.page.url()), platformAllowlist(id) ?? [])) {
    url = await genericDestination(ctx.page, id, url);
  }
  return handoff(ctx, id, url, "unsupported");
}
