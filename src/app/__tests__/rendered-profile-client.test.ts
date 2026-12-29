// Search profiles (#660): the tab adds the profile its page was rendered
// for to its own requests, and to nothing else. Ids are invented fixtures.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORIGIN = "http://127.0.0.1:3000";
let sent: Array<{ url: string; header: string | null; action: string | null }>;

beforeEach(() => {
  vi.resetModules();
  sent = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(init?.headers);
    sent.push({ url, header: headers.get("x-gigradar-profile"), action: headers.get("next-action") });
    return new Response("{}");
  });
  vi.stubGlobal("window", { fetch, location: { href: `${ORIGIN}/inbox`, origin: ORIGIN } });
});

afterEach(() => vi.unstubAllGlobals());

async function client() {
  const mod = await import("../rendered-profile-client");
  // Read at call time: the wrapper installs itself on the first set.
  return { ...mod, fetch: (input: RequestInfo | URL, init?: RequestInit) => (window as unknown as { fetch: typeof fetch }).fetch(input, init) };
}

describe("rendered profile header", () => {
  it("is added to same-origin requests, including Request objects, and keeps their headers", async () => {
    const { setRenderedProfile, fetch } = await client();
    setRenderedProfile("kim-fixture");

    await fetch("/api/calendar-placeholders", { method: "POST" });
    await fetch(new Request(`${ORIGIN}/inbox`, { headers: { "next-action": "fixture-action" } }));

    expect(sent.map((s) => s.header)).toEqual(["kim-fixture", "kim-fixture"]);
    expect(sent[1]!.action).toBe("fixture-action");
  });

  it("is never sent to another origin, nor when no page has set a profile", async () => {
    const { setRenderedProfile, fetch } = await client();
    await fetch("/api/calendar-placeholders");
    setRenderedProfile("kim-fixture");
    await fetch("https://example.invalid/collect");
    setRenderedProfile(null);
    await fetch("/api/calendar-placeholders");

    expect(sent.map((s) => s.header)).toEqual([null, null, null]);
  });

  it("tells subscribers when the page's profile changes, once per change", async () => {
    const { setRenderedProfile, getRenderedProfile, subscribeRenderedProfile } = await client();
    const listener = vi.fn();
    const unsubscribe = subscribeRenderedProfile(listener);
    setRenderedProfile("kim-fixture");
    setRenderedProfile("kim-fixture");
    unsubscribe();
    setRenderedProfile("owner");

    expect(listener).toHaveBeenCalledTimes(1);
    expect(getRenderedProfile()).toBe("owner");
  });
});
