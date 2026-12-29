// The unified inbox store (PANT-3193): idempotent sweeps, triage across
// sweeps, the mail projection, notification dedupe and secret handling.
// Every platform, person, address, id and secret here is invented.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { StorageState } from "../../auth/browser-session.js";
import { registerPlatform, resetPlatformRegistryForTests } from "../../accounts/platforms.js";
import type { InboxMessage } from "../../inbox/classify.js";
import type { PlatformInboxResult } from "../../inbox/platform-adapter.js";
import type { UnifiedInboxThread } from "../../types.js";
import { recordInboxMessages } from "../inbox-followups.js";
import {
  getPlatformInboxCursor, linkNotificationEmails, listUnifiedInbox, projectMailOutcomes, recordPlatformInboxSweep,
  sanitizeDeepLink, setUnifiedInboxTriage,
} from "../unified-inbox.js";
import { useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("unified-inbox");
const P = "exampleboard";
const ACCOUNT = "owner-handle";
const MAILBOX = "owner@example.test";

beforeAll(() => {
  registerPlatform({
    id: P, label: "Example Board", home: "https://app.exampleboard.test/", sourceIds: [], trackerIds: [],
    profilePages: [], programPages: [], notificationPages: [],
  });
});
afterAll(() => resetPlatformRegistryForTests());

function thread(id: string, messages: Array<[string, string, "inbound" | "outbound"]>, over: Partial<UnifiedInboxThread> = {}): UnifiedInboxThread {
  return {
    source: P, accountId: ACCOUNT, externalThreadId: id, sender: "Jordan Sample", subject: "Fractional CFO engagement",
    category: "direct-message", urgency: "normal", unread: true, deepLink: `https://app.exampleboard.test/messages/${id}`,
    messages: messages.map(([mid, sentAt, direction]) => ({
      externalMessageId: mid, sender: direction === "inbound" ? "Jordan Sample" : "me", sentAt, direction, excerpt: `message ${mid}`,
    })),
    ...over,
  };
}

const result = (threads: UnifiedInboxThread[], over: Partial<PlatformInboxResult> = {}): PlatformInboxResult => ({
  threads, invites: [], authState: "ok", ...over,
});

const sweep = (r: PlatformInboxResult, now = "2026-11-05T00:00:00.000Z", storageState?: StorageState) =>
  recordPlatformInboxSweep({ platformId: P, accountId: ACCOUNT, result: r, now, storageState }, { db: temp.db() });

const count = (table: string) => (temp.db().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const only = () => {
  const list = listUnifiedInbox({ now: "2026-11-05T00:00:00.000Z" }, { db: temp.db() });
  expect(list).toHaveLength(1);
  return list[0]!;
};

describe("platform sweeps", () => {
  it("is idempotent on (platform, thread id, message id)", () => {
    const r = result([thread("conv-1", [["m1", "2026-11-03T14:00:00Z", "inbound"], ["m2", "2026-11-03T15:00:00Z", "outbound"]])]);
    expect(sweep(r)).toEqual({ threads: 1, newThreads: 1, newMessages: 2, reopened: 0 });
    expect(sweep(r)).toEqual({ threads: 1, newThreads: 0, newMessages: 0, reopened: 0 });
    expect(sweep(r)).toEqual({ threads: 1, newThreads: 0, newMessages: 0, reopened: 0 });
    expect([count("unified_inbox_threads"), count("unified_inbox_messages")]).toEqual([1, 2]);
    expect(only().messages.map((m) => m.externalMessageId)).toEqual(["m1", "m2"]);
  });

  it("keeps the same thread id on another account apart", () => {
    sweep(result([thread("conv-1", [["m1", "2026-11-03T14:00:00Z", "inbound"]])]));
    recordPlatformInboxSweep({
      platformId: P, accountId: "second-handle", result: result([thread("conv-1", [["m1", "2026-11-03T14:00:00Z", "inbound"]])]),
    }, { db: temp.db() });
    expect(count("unified_inbox_threads")).toBe(2);
  });

  it("starts an inbound direct message in needs-action and a thread I answered last in waiting", () => {
    sweep(result([
      thread("conv-1", [["m1", "2026-11-03T14:00:00Z", "inbound"]]),
      thread("conv-2", [["m1", "2026-11-03T14:00:00Z", "inbound"], ["m2", "2026-11-03T15:00:00Z", "outbound"]]),
      thread("conv-3", [["m1", "2026-11-03T14:00:00Z", "inbound"]], { category: "fyi" }),
    ]));
    const byId = Object.fromEntries(listUnifiedInbox({}, { db: temp.db() }).map((t) => [t.externalThreadId, t.triage]));
    expect(byId).toEqual({ "conv-1": "needs-action", "conv-2": "waiting", "conv-3": "waiting" });
  });

  it("keeps the owner's triage across re-sweeps", () => {
    const r = result([thread("conv-1", [["m1", "2026-11-03T14:00:00Z", "inbound"]])]);
    sweep(r);
    const id = only().id;
    expect(setUnifiedInboxTriage(id, "waiting", {}, { db: temp.db() })).toBe(true);
    sweep(r);
    expect(only().triage).toBe("waiting");
    setUnifiedInboxTriage(id, "snoozed", { snoozedUntil: "2026-11-20T00:00:00Z" }, { db: temp.db() });
    sweep(r);
    expect(only()).toMatchObject({ triage: "snoozed", snoozedUntil: "2026-11-20T00:00:00.000Z" });
  });

  it("reopens a done thread only when a newer inbound message arrives", () => {
    sweep(result([thread("conv-1", [["m1", "2026-11-03T14:00:00Z", "inbound"]])]));
    const id = only().id;
    setUnifiedInboxTriage(id, "done", {}, { db: temp.db() });

    // The same messages again: still done.
    expect(sweep(result([thread("conv-1", [["m1", "2026-11-03T14:00:00Z", "inbound"]])])).reopened).toBe(0);
    expect(only().triage).toBe("done");
    // My own newer reply: still done.
    expect(sweep(result([thread("conv-1", [["m2", "2026-11-04T09:00:00Z", "outbound"]])])).reopened).toBe(0);
    expect(only().triage).toBe("done");
    // A page that only shows an older message (paging): still done.
    expect(sweep(result([thread("conv-1", [["m0", "2026-11-01T09:00:00Z", "inbound"]])])).reopened).toBe(0);
    expect(only().triage).toBe("done");
    // A newer message from them: back in the queue.
    expect(sweep(result([thread("conv-1", [["m3", "2026-11-04T12:00:00Z", "inbound"]])])).reopened).toBe(1);
    expect(only().triage).toBe("needs-action");
  });

  it("reads an expired snooze as needs-action", () => {
    sweep(result([thread("conv-1", [["m1", "2026-11-03T14:00:00Z", "inbound"]])]));
    const id = only().id;
    setUnifiedInboxTriage(id, "snoozed", { snoozedUntil: "2026-11-10T00:00:00Z" }, { db: temp.db() });
    expect(listUnifiedInbox({ now: "2026-11-09T00:00:00Z" }, { db: temp.db() })[0]!.triage).toBe("snoozed");
    expect(listUnifiedInbox({ now: "2026-11-11T00:00:00Z" }, { db: temp.db() })[0]!.triage).toBe("needs-action");
    expect(listUnifiedInbox({ now: "2026-11-11T00:00:00Z", triage: ["snoozed"] }, { db: temp.db() })).toEqual([]);
    expect(() => setUnifiedInboxTriage(id, "snoozed", {}, { db: temp.db() })).toThrow(/snoozedUntil/);
    expect(setUnifiedInboxTriage(9999, "done", {}, { db: temp.db() })).toBe(false);
  });

  it("stores invites as project-invite threads, idempotently", () => {
    const r = result([], {
      invites: [{
        externalInviteId: "p-9001", title: "Pricing strategy review", company: "Acme Example", receivedAt: "2026-11-04T09:00:00Z",
        respondBy: "2026-11-08", deepLink: "https://app.exampleboard.test/projects/p-9001",
      }],
    });
    sweep(r);
    sweep(r);
    expect(only()).toMatchObject({
      externalThreadId: "invite:p-9001", category: "project-invite", urgency: "high", triage: "needs-action",
      subject: "Pricing strategy review (Acme Example)", sender: "Acme Example",
    });
  });

  it("sorts by urgency, then newest first", () => {
    sweep(result([
      thread("old-high", [["m", "2026-11-01T00:00:00Z", "inbound"]], { urgency: "high" }),
      thread("new-normal", [["m", "2026-11-04T00:00:00Z", "inbound"]]),
      thread("newer-normal", [["m", "2026-11-04T05:00:00Z", "inbound"]]),
    ]));
    expect(listUnifiedInbox({}, { db: temp.db() }).map((t) => t.externalThreadId)).toEqual(["old-high", "newer-normal", "new-normal"]);
  });

  it("keeps the cursor from an ok read and holds it through an expired or challenged session", () => {
    sweep(result([], { nextCursor: "page-2" }), "2026-11-05T00:00:00.000Z");
    expect(getPlatformInboxCursor(P, ACCOUNT, { db: temp.db() })).toEqual({ cursor: "page-2", authState: "ok", sweptAt: "2026-11-05T00:00:00.000Z" });
    sweep(result([], { authState: "expired", nextCursor: "ignored" }), "2026-11-06T00:00:00.000Z");
    expect(getPlatformInboxCursor(P, ACCOUNT, { db: temp.db() })).toEqual({ cursor: "page-2", authState: "expired", sweptAt: "2026-11-06T00:00:00.000Z" });
    sweep(result([], { authState: "challenge" }), "2026-11-07T00:00:00.000Z");
    expect(getPlatformInboxCursor(P, ACCOUNT, { db: temp.db() })).toMatchObject({ cursor: "page-2", authState: "challenge" });
    expect(getPlatformInboxCursor(P, "nobody", { db: temp.db() })).toBeUndefined();
  });

  it("refuses 'email' as a platform and a thread from another source", () => {
    expect(() => recordPlatformInboxSweep({ platformId: "email", accountId: ACCOUNT, result: result([]) }, { db: temp.db() })).toThrow(/not a platform/);
    expect(() => sweep(result([thread("conv-1", [["m1", "2026-11-03T14:00:00Z", "inbound"]], { source: "otherboard" })]))).toThrow(/otherboard/);
    expect(count("unified_inbox_threads")).toBe(0);
  });
});

describe("secrets", () => {
  const COOKIE = "c00kie-value-7f3a9e21";
  const STORAGE = "local-storage-token-55d1";
  const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvd25lciJ9.c2lnbmF0dXJlLXZhbHVl";
  const state: StorageState = {
    cookies: [{ name: "sid", value: COOKIE, domain: "app.exampleboard.test", path: "/" } as StorageState["cookies"][number]],
    origins: [{ origin: "https://app.exampleboard.test", localStorage: [{ name: "auth", value: STORAGE }] }],
  };

  it("never writes or returns a cookie, token or storage value", () => {
    sweep(result([{
      ...thread("conv-1", [["m1", "2026-11-03T14:00:00Z", "inbound"]]),
      gigKey: COOKIE, applicationId: STORAGE, personId: JWT,
      subject: `Re: your session ${JWT}`,
      deepLink: `https://app.exampleboard.test/messages/conv-1?token=abc123secret&tab=chat&x=${COOKIE}#access_token=${JWT}`,
      messages: [{
        externalMessageId: "m1", sender: "Jordan Sample", sentAt: "2026-11-03T14:00:00Z", direction: "inbound",
        excerpt: `copy of the page with ${STORAGE} in it`, deepLink: `https://user:pw@app.exampleboard.test/m/1?session=${COOKIE}`,
      }],
    }], { nextCursor: `cursor-${COOKIE}` }), "2026-11-05T00:00:00.000Z", state);

    const dump = JSON.stringify(["unified_inbox_threads", "unified_inbox_messages", "platform_inbox_cursors"].map(
      (table) => temp.db().prepare(`SELECT * FROM ${table}`).all(),
    ));
    const listed = JSON.stringify(listUnifiedInbox({}, { db: temp.db() }));
    for (const text of [dump, listed]) {
      for (const secret of [COOKIE, STORAGE, JWT, "abc123secret", "user:pw"]) expect(text).not.toContain(secret);
    }
    const t = only();
    expect(t.deepLink).toBe("https://app.exampleboard.test/messages/conv-1?tab=chat");
    expect(t.messages[0]!.deepLink).toBe("https://app.exampleboard.test/m/1");
    expect(getPlatformInboxCursor(P, ACCOUNT, { db: temp.db() })?.cursor).toBeUndefined();
  });

  it("refuses a thread id that carries a session value", () => {
    expect(() => sweep(result([thread(`conv-${COOKIE}`, [["m1", "2026-11-03T14:00:00Z", "inbound"]])]), undefined, state)).toThrow(/session value/);
    expect(count("unified_inbox_threads")).toBe(0);
  });

  it("drops links that are not http(s)", () => {
    expect(sanitizeDeepLink("javascript:alert(1)")).toBeUndefined();
    expect(sanitizeDeepLink("mail:owner@example.test/imap-42")).toBe("mail:owner@example.test/imap-42");
    expect(sanitizeDeepLink("mail:owner@example.test/imap-42", ["imap-42"])).toBeUndefined();
  });

  it("keeps ordinary parameters and drops credential-bearing ones", () => {
    expect(sanitizeDeepLink("https://mail.google.com/mail/u/?authuser=owner%40example.test#all/abc123"))
      .toBe("https://mail.google.com/mail/u/?authuser=owner%40example.test#all/abc123");
    expect(sanitizeDeepLink("https://x.example.test/p?page=2&access_token=a&authToken=b&x-auth=c&api_key=d&code=e&id=7"))
      .toBe("https://x.example.test/p?page=2&id=7");
  });
});

describe("mail outcomes", () => {
  const mail = (id: string, body: string, fields: Partial<InboxMessage> = {}): InboxMessage => ({
    id, threadId: `thread-${id}`, receivedAt: Date.parse("2026-11-03T14:05:00Z"),
    sender: "Example Labs Careers <talent@labs.example.test>", subject: "Widget Engineer at Example Labs", body, ...fields,
  });

  it("projects the sweep's outcomes as email threads and leaves inbox_followups as the sweep wrote it", () => {
    const db = temp.db();
    recordInboxMessages(MAILBOX, [
      mail("interview", "Thank you for applying for Widget Engineer at Example Labs. We would like to invite you to interview."),
      mail("rejection", "Thank you for applying for Widget Engineer at Example Labs. Unfortunately we will not be moving forward."),
    ], { db });
    const followups = db.prepare("SELECT * FROM inbox_followups ORDER BY message_id").all();
    const list = listUnifiedInbox({}, { db });
    expect(list.every((t) => t.source === "email" && t.accountId === MAILBOX)).toBe(true);
    const byId = Object.fromEntries(list.map((t) => [t.externalThreadId, t]));
    expect(byId["thread-interview"]).toMatchObject({ category: "interview-scheduling", urgency: "high", triage: "needs-action" });
    expect(byId["thread-rejection"]).toMatchObject({ category: "status-update", triage: "waiting" });

    // Projecting again changes nothing, here or in the sweep's own table.
    expect(projectMailOutcomes({}, { db })).toMatchObject({ newThreads: 0, newMessages: 0 });
    expect(db.prepare("SELECT * FROM inbox_followups ORDER BY message_id").all()).toEqual(followups);
  });

  it("does not project pitches, sent mail or unclassified mail", () => {
    const db = temp.db();
    const insert = db.prepare(`INSERT INTO inbox_followups (mailbox, message_id, thread_id, subject, received_at, kind, mail_outcome)
      VALUES (?, ?, ?, 'x', 0, ?, ?)`);
    insert.run(MAILBOX, "a", "t-a", "pitch-or-scam", null);
    insert.run(MAILBOX, "b", "t-b", "sent", "interview");
    insert.run(MAILBOX, "c", "t-c", "confirmation", null);
    projectMailOutcomes({}, { db });
    expect(count("unified_inbox_threads")).toBe(0);
  });
});

describe("notification dedupe in the store", () => {
  const notification: InboxMessage = {
    id: "n1", threadId: "thread-n1", receivedAt: Date.parse("2026-11-03T14:02:00Z"),
    sender: "Example Board <notifications@mail.exampleboard.test>", subject: "Jordan Sample sent you a message",
    body: "Jordan Sample sent you a message. View it: https://app.exampleboard.test/messages/conv-1?utm_source=email&token=zzz-secret-123",
  };
  const seedEmail = () => {
    const db = temp.db();
    db.prepare(`INSERT INTO inbox_followups (mailbox, message_id, thread_id, subject, received_at, kind, sender, sender_domain)
      VALUES (?, 'n1', 'thread-n1', ?, ?, 'waiting-on-me', ?, 'mail.exampleboard.test')`)
      .run(MAILBOX, notification.subject, notification.receivedAt, notification.sender);
    projectMailOutcomes({ mailbox: MAILBOX, messages: [notification] }, { db });
  };
  const platformThread = () => sweep(result([thread("conv-1", [["m1", "2026-11-03T14:00:00Z", "inbound"]])]));

  it("links the email to the portal thread when the email arrives first", () => {
    seedEmail();
    expect(listUnifiedInbox({}, { db: temp.db() }).map((t) => t.source)).toEqual(["email"]);
    platformThread();
    const t = only();
    expect(t.source).toBe(P);
    expect(t.notifications).toEqual([expect.objectContaining({ externalThreadId: "thread-n1", match: "deep-link" })]);
    expect(JSON.stringify(temp.db().prepare("SELECT * FROM unified_inbox_messages").all())).not.toContain("zzz-secret-123");
  });

  it("links the email when the portal thread was stored first", () => {
    platformThread();
    seedEmail();
    expect(only().notifications).toHaveLength(1);
    expect(linkNotificationEmails({ db: temp.db() })).toBe(0);
  });

  it("matches on sender and subject when the email has no link", () => {
    platformThread();
    const db = temp.db();
    db.prepare(`INSERT INTO inbox_followups (mailbox, message_id, thread_id, subject, received_at, kind, sender, sender_domain)
      VALUES (?, 'n2', 'thread-n2', 'Jordan Sample sent you a message', ?, 'waiting-on-me', NULL, 'mail.exampleboard.test')`)
      .run(MAILBOX, Date.parse("2026-11-03T18:00:00Z"));
    projectMailOutcomes({}, { db });
    expect(only().notifications).toEqual([expect.objectContaining({ match: "subject-sender" })]);
  });

  it("leaves an unrelated email as its own item", () => {
    platformThread();
    const db = temp.db();
    db.prepare(`INSERT INTO inbox_followups (mailbox, message_id, thread_id, subject, received_at, kind, sender, sender_domain)
      VALUES (?, 'n3', 'thread-n3', 'Quick question', ?, 'waiting-on-me', 'Pat Example <pat@other.example.test>', 'other.example.test')`)
      .run(MAILBOX, Date.parse("2026-11-03T14:30:00Z"));
    projectMailOutcomes({}, { db });
    expect(listUnifiedInbox({}, { db }).map((t) => t.source).sort()).toEqual(["email", P]);
  });
});

describe("schema", () => {
  it("creates the three tables", () => {
    const names = (temp.db().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining(["unified_inbox_threads", "unified_inbox_messages", "platform_inbox_cursors"]));
  });
});

describe("gig merges", () => {
  it("moves a thread's gig key to the kept gig and back on undo", async () => {
    const { ensureGig } = await import("../gigs.js");
    const { mergeGigs, undoGigMerge } = await import("../gig-merges.js");
    const db = temp.db();
    const keep = ensureGig({ sourceId: "board", externalId: "a", url: "https://jobs.example.test/a", title: "Interim CFO", company: "Example Labs" }, { db }).key;
    const duplicate = ensureGig({ sourceId: "mirror", externalId: "b", url: "https://mirror.example.test/b", title: "Fractional controller", company: "Other Example" }, { db }).key;
    sweep(result([thread("conv-1", [["m1", "2026-11-03T14:00:00Z", "inbound"]], { gigKey: duplicate })]));
    const merge = mergeGigs(keep, duplicate, { db });
    expect(only().gigKey).toBe(keep);
    undoGigMerge(merge.id, { db });
    expect(only().gigKey).toBe(duplicate);
  });
});
