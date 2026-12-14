// fetchSourceListings(): which pages the attached browser reads, and what one unreadable page costs.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Gig, Profile, SourceConfig } from "../../types.js";
import type { Source } from "../source.js";

const withBrowserSessionMock = vi.fn();
vi.mock("../../auth/browser-session.js", async (original) => ({
  ...(await original<typeof import("../../auth/browser-session.js")>()),
  withBrowserSession: (...args: unknown[]) => withBrowserSessionMock(...args),
}));

import { fetchSourceListings } from "../browser-snapshot.js";
import { VerificationChallengeError } from "../verification-challenge.js";

const profile: Profile = { name: "t", roles: [], skills: [], timezone: "UTC" };
const MATCHES = "https://www.example.com/jobs/matches";
const SEARCH = "https://www.example.com/search?keywords=cto";
const gig = (externalId: string) => ({ externalId }) as Gig;

function source(incremental: boolean) {
  const fetch = vi.fn(async () => [gig("fallback")]);
  return {
    fetch,
    incremental,
    browserPreferred: true,
    pageExtractor: {
      pageUrls: [MATCHES],
      allowedOrigins: ["example.com"],
      script: "x",
      normalize: (ids: unknown[]) => (ids as string[]).map(gig),
    },
  } as unknown as Source & { fetch: typeof fetch };
}

const cfg = (settings: Record<string, unknown> = {}): SourceConfig => ({ id: "board", enabled: true, settings: { cdpUrl: "http://127.0.0.1:9222", ...settings } });
const pages = (byUrl: Record<string, string[] | Error>) =>
  withBrowserSessionMock.mockImplementation(async ({ url }: { url: string }) => {
    const result = byUrl[url];
    if (!result || result instanceof Error) throw result ?? new Error(`unexpected ${url}`);
    return result;
  });
const ids = (gigs: Gig[]) => gigs.map((g) => g.externalId);

beforeEach(() => {
  withBrowserSessionMock.mockReset();
});

describe("fetchSourceListings through an attached browser", () => {
  it("reads the owner's searchUrls as well as the source's pages, once per listing", async () => {
    pages({ [MATCHES]: ["a", "b"], [SEARCH]: ["b", "c"] });
    const s = source(true);
    expect(ids(await fetchSourceListings(s, cfg({ searchUrls: [SEARCH, MATCHES] }), profile))).toEqual(["a", "b", "c"]);
    expect(withBrowserSessionMock).toHaveBeenCalledTimes(2);
    expect(s.fetch).not.toHaveBeenCalled();
  });

  it("never opens a searchUrls entry outside the source's own hosts", async () => {
    pages({ [MATCHES]: ["a"] });
    await fetchSourceListings(source(true), cfg({ searchUrls: ["https://evil.test/", "http://www.example.com/plain"] }), profile);
    expect(withBrowserSessionMock.mock.calls.map(([o]) => o.url)).toEqual([MATCHES]);
  });

  it("keeps the other pages when one is unreadable on an incremental source", async () => {
    pages({ [MATCHES]: new Error("signed out"), [SEARCH]: ["c"] });
    expect(ids(await fetchSourceListings(source(true), cfg({ searchUrls: SEARCH }), profile))).toEqual(["c"]);
  });

  it("falls back rather than returning a partial list on a source whose absences mean delisted", async () => {
    pages({ [MATCHES]: ["a"], [SEARCH]: new Error("broken") });
    expect(ids(await fetchSourceListings(source(false), cfg({ searchUrls: SEARCH }), profile))).toEqual(["fallback"]);
  });

  it("reports the browser's challenge when nothing could be read", async () => {
    const challenge = new VerificationChallengeError("board", MATCHES);
    pages({ [MATCHES]: challenge });
    const s = source(true);
    s.fetch.mockRejectedValue(new Error("needs a session"));
    await expect(fetchSourceListings(s, cfg({ searchUrls: SEARCH }), profile)).rejects.toBe(challenge);
    expect(withBrowserSessionMock).toHaveBeenCalledTimes(1); // the challenge is the board's, not the page's
  });
});
