import { parseHTML } from "linkedom";
import type { Page } from "playwright";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getPlatform } from "../../accounts/platforms.js";
import { acquireRealChrome, releaseRealChrome } from "../../auth/real-chrome.js";
import { fetchPortalInbox, InboxRateLimit } from "../portal-adapters.js";
import { getPlatformInboxAdapter, resetPlatformInboxAdaptersForTests } from "../platform-adapter.js";

vi.mock("../../auth/real-chrome.js", () => ({ acquireRealChrome: vi.fn(), releaseRealChrome: vi.fn() }));

let clock = Date.now();
beforeEach(() => {
  clock += 86_400_000;
  vi.setSystemTime(clock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  resetPlatformInboxAdaptersForTests();
});

function fixture(url: string, html: string) {
  const { document } = parseHTML('<html><body>' + html + '</body></html>');
  vi.stubGlobal("document", document);
  return {
    url: () => url,
    locator: () => ({ first: () => ({ waitFor: async () => {} }) }),
    evaluate: async (fn: (s: string) => unknown, selector: string) => fn(selector),
  } as unknown as Page;
}

function row(css: string, text = "Executive search for a CTO", path = "/thread/22") {
  return `<article ${css === "match-card" ? "data-invite-id=5" : ""} class="${css} unread"><a href="${path}?token=private">
    <span class="sender">Sam Example</span><h3>${text}</h3>
    <time datetime="2026-01-01T12:00:00Z"></time></a></article>`;
}

async function read(id: string, html: string, url = getPlatform(id)!.inboxPages![0]!.url) {
  const page = fixture(url, html);
  if (id !== "linkedin") return fetchPortalInbox(id, { page, accountId: "test" });
  const close = vi.fn();
  const newContext = vi.fn().mockResolvedValue({ close, newPage: async () => ({ ...page, goto: vi.fn() }) });
  vi.mocked(acquireRealChrome).mockResolvedValue({ browser: { newContext }, handle: {} } as unknown as Awaited<ReturnType<typeof acquireRealChrome>>);
  const result = await fetchPortalInbox(id, { storageState: { cookies: [], origins: [
    { origin: "https://www.linkedin.com", localStorage: [] }, { origin: "https://other.invalid", localStorage: [] },
  ] } });
  expect(newContext.mock.calls[0]![0].storageState.origins).toHaveLength(1);
  expect(close).toHaveBeenCalledOnce();
  expect(releaseRealChrome).toHaveBeenCalledOnce();
  return result;
}

const portals = [
  ["btg", "message-row"], ["catalant", "inbox-item"], ["linkedin", "msg-conversation-listitem"],
  ["braintrust", "proposal-card"], ["gofractional", "message-preview"], ["operators", "inbox-thread"],
  ["micro1", "interview-request"], ["contra", "proposal"], ["wellfound", "message-thread"],
] as const;

it.each(portals)("registers %s and reads invented list previews and invitations", async (id, css) => {
  const result = await read(id, row(css) + row("match-card", "Fractional match invite", "/invite/5"));
  expect(getPlatformInboxAdapter(id)).toBeDefined();
  expect(getPlatform(id)?.inboxVerification?.status).toBe("unverified");
  expect(result.handoff).toBeUndefined();
  expect(result.threads).toMatchObject([{ source: id, unread: true, sender: "Sam Example",
    category: id === "micro1" ? "interview-scheduling" : "direct-message" }]);
  expect(result.invites).toMatchObject([{ externalInviteId: "/invite/5" }]);
  expect(JSON.stringify(result)).not.toContain("private");
});
it.each(portals)("detects expired %s sessions", async id => {
  expect((await read(id, '<input type="password">')).authState).toBe("expired");
});
it.each(portals)("detects %s challenges", async id => {
  expect((await read(id, '<form id="challenge-form"></form>')).authState).toBe("challenge");
});
it.each([
  ["btg", "project-card", "openProjectPages", "board-listing"],
  ["btg", "application-row", "applicationPages", "status-update"],
  ["catalant", "opportunity-card", "openProjectPages", "board-listing"],
] as const)("maps %s %s", async (id, css, key, category) => {
  const result = await read(id, row(css), getPlatform(id)![key]![0]!.url);
  expect(result.threads[0]?.category).toBe(category);
});
it("drops recruiter promotions, spam and low-signal DMs", async () => {
  const result = await read("linkedin", ["Recruiter role", "Sponsored recruiting webinar", "Spam hiring", "Hello"]
    .map((text, i) => row("msg-conversation-listitem", text, "/thread/" + i)).join(""));
  expect(result.threads.map(t => t.subject)).toEqual(["Recruiter role"]);
});
it("never inspects an arbitrary LinkedIn page", async () => {
  const result = await fetchPortalInbox("linkedin", { page: {} as Page });
  expect(result.handoff?.browser).toBe("real-chrome");
  expect(acquireRealChrome).not.toHaveBeenCalled();
});
it("hands drift and unsupported portals to the owner without inventing rows", async () => {
  const onHandoff = vi.fn();
  const page = fixture("https://contra.com/inbox", row("proposal", "Hello", "https://other.invalid/x"));
  expect((await fetchPortalInbox("contra", { page, onHandoff })).threads).toEqual([]);
  await fetchPortalInbox("shiny", { page: fixture(getPlatform("shiny")!.home, "<nav></nav>"), onHandoff });
  expect(onHandoff.mock.calls.map(([request]) => request.reason)).toEqual(["layout", "unsupported"]);
});
it("reserves independent cooldowns with jitter before asynchronous work", async () => {
  const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
  try {
    await read("linkedin", row("msg-conversation-listitem"));
    await expect(read("linkedin", "")).rejects.toMatchObject({ retryAt: clock + 396 * 60_000 });
    await read("contra", '<div class="inbox-empty"></div>');
    await expect(read("contra", "")).rejects.toBeInstanceOf(InboxRateLimit);
  } finally {
    random.mockRestore();
  }
});

it("checks the final address again after SPA hydration", async () => {
  const page = fixture("https://contra.com/inbox", row("proposal"));
  page.url = vi.fn().mockReturnValueOnce("https://contra.com/inbox").mockReturnValue("https://contra.com/login");
  expect(await fetchPortalInbox("contra", { page })).toEqual({ authState: "expired", threads: [], invites: [] });
});
