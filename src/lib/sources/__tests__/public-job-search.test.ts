import { afterEach, expect, it, vi } from "vitest";
import { BoardMcpClient, BoardReadOnlyViolationError } from "../../board-mcp/client.js";
import { oauthProviderForPlatform } from "../../board-mcp/oauth.js";
import type { Profile } from "../../types.js";
import { fetchSourceListings } from "../browser-snapshot.js";
import { parseHimalayasFeed } from "../free-boards.js";

afterEach(() => vi.unstubAllGlobals());

const diceUrl = "https://www.dice.com/job-detail/66493c44-69ad-470a-bb9c-e91ba177aac7";
const himUrl = "https://himalayas.app/companies/example/jobs/writer";
const dice = {
  structuredContent: {
    metadata: { totalPages: 2 },
    data: [{ id: "different", title: "Engineer", companyName: "Example", detailsPageUrl: diceUrl + "?utm_source=mcp" }],
  },
  content: [],
};
const text = (value: string) => ({ content: [{ type: "text", text: value }] });
const him = text(`Found 2 jobs matching 'python' (showing page 1)
🚀 **Writer**
🏢 Example
🔗 **Apply on Himalayas:** ${himUrl}?utm_source=mcp
🏢 **Company Page:** https://himalayas.app/companies/example`);

function server(...pages: unknown[]) {
  const calls: unknown[] = [];
  const http = vi.fn(async (url: URL, init: RequestInit) => {
    if (init.method === "GET") return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(String(init.body));
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: {
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" },
    } });
    calls.push(params);
    return Response.json({ jsonrpc: "2.0", id, result: pages.shift() });
  });
  vi.stubGlobal("fetch", http);
  return { calls, http };
}

function scan(id: string, filters: object, enabled = true) {
  const fallback = vi.fn(async () => []);
  const result = fetchSourceListings({ fetch: fallback }, {
    id, enabled, settings: { apiKey: "private", publicMcp: { keyword: "python", pages: 3, ...filters } },
  }, {} as Profile);
  return { fallback, result };
}

it("maps Dice filters and pages, dropping duplicates and using the listing ID", async () => {
  const { calls } = server(dice, dice);
  const filters = { jobs_per_page: 1, location: "Denver", workplace_types: ["Remote"], easy_apply: false };
  const { result, fallback } = scan("dice", filters);
  expect(await result).toMatchObject([{ url: diceUrl, externalId: diceUrl.split("/").pop() }]);
  expect(calls).toEqual([1, 2].map(page_number => ({ name: "search_jobs", arguments: { keyword: "python", ...filters, page_number } })));
  expect(fallback).not.toHaveBeenCalled();
});

it("maps Himalayas text to the same identity as the feed and stops on empty pages", async () => {
  const { calls } = server(him, text("No jobs found matching 'python'."));
  const filters = { country: "Canada", salary_min: 50000, type: "Contractor" };
  const { result, fallback } = scan("himalayas", filters);
  const [feed] = parseHimalayasFeed(JSON.stringify({ jobs: [{ title: "Writer", guid: himUrl }] }));
  expect(await result).toMatchObject([{ url: himUrl, externalId: feed!.externalId, company: "Example", remote: true, visibleBrowserOnly: true }]);
  expect(calls).toEqual([1, 2].map(page => ({ name: "search_jobs", arguments: { ...filters, keyword: "python", page } })));
  expect(fallback).not.toHaveBeenCalled();
});

it.each(["dice", "himalayas"])("keeps %s anonymous and rejects non-search tools before connecting", async platformId => {
  const { http, calls } = server(text("empty"));
  const client = new BoardMcpClient({ platformId, accessToken: "private" });
  expect(oauthProviderForPlatform(client.platform)).toBeUndefined();
  expect(() => new BoardMcpClient({ platformId, endpoint: "https://example.org" })).toThrow();
  for (const name of ["get_profile", "apply_to_job", "post_job", "search_talent", "search_candidates", "get_jobs"]) {
    await expect(client.callReadTool(name)).rejects.toThrow(BoardReadOnlyViolationError);
    await expect(client.callWriteTool(name, {}, { approved: true, approvedAt: "now", approvedBy: "owner" })).rejects.toThrow();
  }
  expect(http).not.toHaveBeenCalled();
  await client.callReadTool("search_jobs", { keyword: "python", token: "private", cookie: "private" });
  await client.close();
  expect(calls).toEqual([{ name: "search_jobs", arguments: { keyword: "python" } }]);
  for (const [url, init] of http.mock.calls) {
    expect(String(url)).toBe(platformId === "dice" ? "https://candidate.mcp.dice.com/mcp" : "https://mcp.himalayas.app/mcp");
    expect(init).toMatchObject({ credentials: "omit", redirect: "error" });
    expect(new Headers(init.headers).has("authorization")).toBe(false);
    expect(new Headers(init.headers).has("cookie")).toBe(false);
  }
});

it.each(["dice", "himalayas"])("skips disabled %s and falls back on unsupported calls", async id => {
  const { http } = server({ isError: true, ...text("unsupported") });
  const disabled = scan(id, {}, false);
  expect(await disabled.result).toEqual([]);
  expect(disabled.fallback).not.toHaveBeenCalled();
  expect(http).not.toHaveBeenCalled();
  const enabled = scan(id, {});
  await enabled.result;
  expect(enabled.fallback).toHaveBeenCalledOnce();
});

it("keeps earlier pages on a later failure", async () => {
  server(dice, text("changed format"));
  await expect(scan("dice", {}).result).rejects.toMatchObject({ gigs: [{ url: diceUrl }] });
});
