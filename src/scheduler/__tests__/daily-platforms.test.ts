import { listNotificationEvents } from "../../lib/notify/events.js";
import { expect, it, vi } from "vitest";
import { platformBrief } from "../../lib/daily/platform-brief.js";
import { fetchPortalInbox, InboxRateLimit } from "../../lib/inbox/portal-adapters.js";
import type { PlatformInboxResult } from "../../lib/inbox/platform-adapter.js";
import { getDailyReport } from "../../lib/status/daily-report.js";
import { useTempDb } from "../../lib/store/__tests__/apply-store-helpers.js";
import { recordSessionHealth, sessionAlerts } from "../../lib/store/session-health.js";
import { listUnifiedInbox } from "../../lib/store/unified-inbox.js";
import type { Config, SourceConfig } from "../../lib/types.js";
import { runDailyApplicationDue } from "../application-due.js";
import { runDailyInboxes } from "../daily-mail.js";

vi.mock("../../lib/auth/session-keepalive.js", () => ({
  storedSource: async (_: string, source?: SourceConfig) => source?.enabled ? source : undefined,
}));
vi.mock("../../lib/auth/session-readiness.js", () => ({
  inspectSession: async () => ({ readiness: "connected", vaultExpiry: null, cookieExpiry: null }),
}));
vi.mock("../../lib/auth/session-store.js", () => ({
  openSessionBackend: () => ({ read: async () => ({ cookies: [], origins: [] }) }),
}));
vi.mock("../../lib/inbox/portal-adapters.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../lib/inbox/portal-adapters.js")>(),
  fetchPortalInbox: vi.fn(),
}));

const temp = useTempDb("platform-daily");
const now = "2026-12-04T09:00:00Z";
function options(...ids: string[]) {
  const config = { sources: ids.map(id => ({ id, enabled: true })) } as Config;
  return { db: temp.db(), config, timezone: "UTC", now };
}

function result(source: string): PlatformInboxResult {
  return { authState: "ok", nextCursor: "page2", invites: [], threads: [{
    source, accountId: source, externalThreadId: "1", sender: "Alex", unread: true,
    deepLink: "https://example.test/messages/1",
    category: source === "btg" ? "interview-scheduling" : "direct-message",
    urgency: source === "btg" ? "normal" : "high",
    messages: [{ externalMessageId: "m", sentAt: now, direction: "inbound", sender: "Alex" }],
  }] };
}

it("isolates failures, skips invalid sessions and shares the ranked brief with the morning alert", async () => {
  const opts = options("btg", "contra", "catalant", "linkedin", "micro1", "wellfound");
  recordSessionHealth("linkedin", "local", "challenge", opts);
  recordSessionHealth("micro1", "local", "expired", opts);
  const fetch = vi.mocked(fetchPortalInbox).mockReset().mockImplementation(async id => {
    if (id === "catalant") throw new Error("private browser error");
    if (id === "wellfound") return { authState: "challenge", threads: [], invites: [] };
    return result(id);
  });
  await runDailyInboxes(opts);
  await runDailyInboxes(opts);
  expect(fetch.mock.calls.map(([id]) => id).sort()).toEqual(["btg", "catalant", "contra", "wellfound"]);
  expect(sessionAlerts(opts).map(a => a.sourceId)).toEqual(["linkedin", "micro1", "wellfound"]);
  const brief = platformBrief(new Date(now), "UTC", opts);
  expect(brief.actions.map(a => a.source)).toEqual(["btg", "contra"]);
  expect(brief.runs).toMatchObject([
    { platform: "btg", newMessages: 1, threads: 1, authState: "ok" },
    { platform: "catalant", outcome: "failed" },
    { platform: "contra", newMessages: 1 },
    { platform: "linkedin", authState: "challenge" },
    { platform: "micro1", authState: "expired" },
    { platform: "wellfound", authState: "challenge" },
  ]);
  expect(getDailyReport(undefined, { db: opts.db, raw: {}, now: new Date(now) }).platformInboxes).toEqual(brief.runs);
  await runDailyApplicationDue({}, Date.parse(now), opts);
  expect(listNotificationEvents(opts).find((e) => e.kind === "follow-up")).toMatchObject({
    title: expect.stringMatching(/something to do on .+, .+/), page: "/inbox",
  });
  await runDailyInboxes({ ...opts, now: "2026-12-05T09:00:00Z" });
  expect(listUnifiedInbox({}, opts)).toHaveLength(2);
  expect(fetch).toHaveBeenCalledWith("btg", expect.objectContaining({ cursor: "page2" }));
}, 15000);

it("resumes a throttled portal and respects its persisted cooldown across local midnight", async () => {
  const opts = options("linkedin");
  const retry = Date.parse("2026-12-04T23:55:00Z");
  const fetch = vi.mocked(fetchPortalInbox).mockReset().mockRejectedValueOnce(new InboxRateLimit(retry))
    .mockResolvedValue(result("linkedin"));
  expect(await runDailyInboxes(opts)).toBe(retry);
  await runDailyInboxes({ ...opts, now: new Date(retry).toISOString() });
  const resume = await runDailyInboxes({ ...opts, now: "2026-12-05T00:00:00Z" });
  expect(resume).toBeGreaterThanOrEqual(retry + 360 * 60_000);
  expect(resume).toBeLessThan(retry + 433 * 60_000);
  expect(fetch).toHaveBeenCalledTimes(2);
});
