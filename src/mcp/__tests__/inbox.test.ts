import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeDb } from "../../lib/store/db.js";
import { getGig, setStatus } from "../../lib/store/gigs.js";
import { upsertPerson } from "../../lib/store/people.js";
import { inboxThread, threadDestination } from "../../lib/store/inbox-actions.js";
import { recordPlatformInboxSweep } from "../../lib/store/unified-inbox.js";
import { createServer } from "../server.js";

const secret = "invented-session-value";
const deepLink = "https://www.linkedin.com/messaging/thread/123";
const receivedAt = "2026-12-01T00:00:00.000Z";
let client: Client;
beforeEach(async () => {
  vi.stubEnv("GIGRADAR_DB_PATH", ":memory:");
  recordPlatformInboxSweep({
    platformId: "linkedin", accountId: "private-account",
    storageState: { cookies: [], origins: [{ origin: "https://www.linkedin.com", localStorage: [{ name: "session", value: secret }] }] },
    result: { authState: "ok", threads: [], nextCursor: "private-cursor", invites: [
      { externalInviteId: "low", title: secret, receivedAt, urgency: "low", deepLink: "https://linkedin.com.invalid/path" },
      { externalInviteId: "high", title: "Project", sender: "Sam", receivedAt, deepLink: deepLink + "?token=private-token" },
    ] },
  });
  const server = createServer();
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "inbox-test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return async () => { await client.close(); await server.close(); };
});
afterEach(() => { closeDb(); vi.unstubAllEnvs(); });

async function call(name: string, args: Record<string, unknown> = {}, error = false) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as { text: string }[])[0]!.text;
  expect(text).not.toMatch(/invented-session-value|private-|hidden-secret/);
  expect(Boolean(result.isError), text).toBe(error);
  if (!error) return JSON.parse(text);
}

it("pages compact summaries by urgency, with no adapter metadata or credentials", async () => {
  const page = await call("list_unified_inbox");
  expect(page.items[0]).toEqual({ id: 2, source: "linkedin", status: "needs-action", category: "project-invite",
    urgency: "high", sender: "Sam", subject: "Project", unread: true, lastMessageAt: receivedAt });
  const first = await call("list_unified_inbox", { limit: 1 });
  expect(first.total).toBe(2);
  expect((await call("list_unified_inbox", { cursor: first.nextCursor })).items).toEqual(page.items.slice(1));
  for (const filter of [{ source: "email" }, { category: "fyi" }, { status: "done" }]) {
    expect((await call("list_unified_inbox", filter)).total).toBe(0);
  }
  expect((await call("get_inbox_thread", { id: 1 })).messages[0].excerpt).toBe("[redacted]");
});

it("shortlists once, validates links and snoozes atomically", async () => {
  const id = 2;
  const { gigKey } = await call("triage_inbox_item", { id, shortlist: true });
  expect(getGig(gigKey)?.url).toBe(deepLink);
  expect((await call("triage_inbox_item", { id, shortlist: true })).gigKey).toBe(gigKey);
  await call("triage_inbox_item", { id, status: "snoozed" }, true);
  await call("triage_inbox_item", { id, status: "done", personId: 999 }, true);
  expect(inboxThread(id).triage).toBe("needs-action");
  setStatus(gigKey, "applied");
  const personId = upsertPerson({ name: "Sam", company: { name: "Demo" } }).id;
  const snoozedUntil = "2099-01-01T00:00:00.000Z";
  const update = { id, status: "snoozed", snoozedUntil, gigKey, applicationId: gigKey, personId };
  expect(await call("triage_inbox_item", update)).toMatchObject({ ...update, personId: String(personId) });
});

it("keeps a reviewable draft without sending or changing triage and limits destinations", async () => {
  expect(threadDestination(inboxThread(1))).toBeUndefined();
  expect(threadDestination(inboxThread(2))).toBe(deepLink);
  await call("draft_inbox_reply", { id: 2, body: "Bearer hidden-secret" }, true);
  const draft = await call("draft_inbox_reply", { id: 2, body: "Sounds good!" });
  expect(draft).toMatchObject({ status: "awaiting-owner", body: "Sounds good!", reviewPath: expect.stringMatching(/inbox-replies\/2$/), reviewUrl: null });
  expect(await call("get_inbox_thread", { id: 2 })).toMatchObject({ draft, status: "needs-action" });
  expect(inboxThread(2).messages).toHaveLength(1);
});
