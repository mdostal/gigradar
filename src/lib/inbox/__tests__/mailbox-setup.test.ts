// Guided mailbox setup (#294): the source rows it builds, the one-read
// verification, and what the dashboard says about unread mail. The IMAP
// server is a scripted local one; every address and password is invented.
import { afterEach, describe, expect, it } from "vitest";
import { sentFromAddress } from "../../apply/sent-from.js";
import { SourceConfigSchema } from "../../config/schema.js";
import { isMailLink, mailThreadUrl } from "../../store/inbox-followups.js";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { recordApplication } from "../../store/applications.js";
import { ensureGig } from "../../store/gigs.js";
import { recordInboxMessages } from "../../store/inbox-followups.js";
import { listMailMoves } from "../../store/mail-moves.js";
import type { SourceConfig } from "../../types.js";
import type { OAuthProvider, OAuthTokenSet as TokenSet } from "../../auth/oauth2.js";
import { CALENDAR_READONLY_SCOPE, GMAIL_COMPOSE_SCOPE, GMAIL_MODIFY_SCOPE, GMAIL_READONLY_SCOPE, GMAIL_SEND_SCOPE } from "../../auth/oauth-providers/gmail.js";
import { gmailGrantOverview, imapPasswordVar, mailboxIdFrom, mailboxSourceFrom, undoMailboxMove, verifyMailbox } from "../mailbox-setup.js";
import { fileReceipts } from "../receipt-filing.js";
import { mailCoverage, mailCoverageNotices } from "../mailboxes.js";
import { startFakeImap, type FakeImap } from "./imap-test-server.js";

const temp = useTempDb("mailbox-setup");
const USER = "owner@mail.example.test";
const PASSWORD = "invented-app-password";
let server: FakeImap | undefined;
afterEach(async () => { await server?.close(); server = undefined; });

describe("mailboxSourceFrom", () => {
  it("builds a Gmail row that shares the one OAuth client by env reference", () => {
    expect(mailboxSourceFrom({ kind: "gmail", id: "personal-gmail" })).toEqual({
      id: "personal-gmail", enabled: true, kind: "gmail-digest",
      settings: { gmailClientId: "env:GMAIL_OAUTH_CLIENT_ID", gmailClientSecret: "env:GMAIL_OAUTH_CLIENT_SECRET" },
    });
  });

  it("builds an IMAP row whose password is an env reference the schema accepts", () => {
    const row = mailboxSourceFrom({ kind: "imap", id: "work-mail", host: " mail.example.test ", user: USER });
    expect(row).toEqual({
      id: "work-mail", enabled: true, kind: "imap-mailbox",
      settings: { imapHost: "mail.example.test", imapPort: 993, imapUser: USER, imapPassword: "env:IMAP_PASSWORD_WORK_MAIL" },
    });
    expect(SourceConfigSchema.safeParse(row).success).toBe(true);
    expect(imapPasswordVar("work-mail")).toBe("IMAP_PASSWORD_WORK_MAIL");
  });

  it("refuses a bad name, host, user or port with a message for the owner", () => {
    expect(() => mailboxSourceFrom({ kind: "gmail", id: "My Mail" })).toThrow(/short name/);
    expect(() => mailboxSourceFrom({ kind: "imap", id: "a", host: "imap example", user: USER })).toThrow(/host name/);
    expect(() => mailboxSourceFrom({ kind: "imap", id: "a", host: "mail.example.test", user: " " })).toThrow(/username/);
    expect(() => mailboxSourceFrom({ kind: "imap", id: "a", host: "mail.example.test", user: USER, port: 0 })).toThrow(/port/);
    expect(mailboxIdFrom("  My Work Mail! ")).toBe("my-work-mail");
  });
});

describe("verifyMailbox", () => {
  const row = mailboxSourceFrom({ kind: "imap", id: "work-mail", host: "mail.example.test", user: USER });
  const readEnv = (name: string) => (name === "IMAP_PASSWORD_WORK_MAIL" ? PASSWORD : undefined);

  it("verifies an IMAP mailbox with one read-only read and records it as connected", async () => {
    const db = temp.db();
    server = await startFakeImap({ user: USER, password: PASSWORD });
    const result = await verifyMailbox(row, { db, connect: server.connect, readEnv });
    expect(result).toMatchObject({ sourceId: "work-mail", outcome: "ok", mailbox: USER });
    expect(server.commands).toEqual(["AUTHENTICATE PLAIN", "<sasl response>", 'EXAMINE "INBOX"', "LOGOUT"]);
    expect(mailCoverage([row], { db }).mailboxes[0]).toMatchObject({ state: "connected", address: USER });
  });

  it("records a refused password as needs-sign-in, without the password anywhere in the result", async () => {
    const db = temp.db();
    server = await startFakeImap({ user: USER, password: "revoked" });
    const result = await verifyMailbox(row, { db, connect: server.connect, readEnv });
    expect(result.outcome).toBe("needs-sign-in");
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
    expect(mailCoverage([row], { db }).mailboxes[0]!.state).toBe("needs-sign-in");
    expect(JSON.stringify(mailCoverage([row], { db }))).not.toContain(PASSWORD);
  });

  it("says so when no app password is set, without contacting the server", async () => {
    const result = await verifyMailbox(row, { db: temp.db(), readEnv: () => undefined, connect: () => { throw new Error("must not connect"); } });
    expect(result.outcome).not.toBe("ok");
    expect(result.error).toMatch(/no app password set/);
  });

  it("verifies a Gmail mailbox by the address its one read returns", async () => {
    const db = temp.db();
    const gmail = mailboxSourceFrom({ kind: "gmail", id: "personal-gmail" });
    const result = await verifyMailbox(gmail, { db, readGmailAddress: async () => "me@example.test" });
    expect(result).toMatchObject({ outcome: "ok", mailbox: "me@example.test" });
    const coverage = mailCoverage([gmail, row], { db });
    expect(coverage.connected).toBe(1);
    expect(coverage.mailboxes.map((m) => m.state)).toEqual(["connected", "not-checked"]);
  });
});

describe("undoMailboxMove", () => {
  // The dashboard holds the raw row only: the app password is an env reference there.
  const raw = (port: number): SourceConfig => ({
    ...mailboxSourceFrom({ kind: "imap", id: "work-mail", host: "127.0.0.1", port, user: USER }),
  });

  async function fileOne(): Promise<{ imap: FakeImap; moveId: number }> {
    const { key } = ensureGig({ sourceId: "board", externalId: "a", title: "Widget Engineer a", company: "Example Labs", url: "https://example.test/jobs/a" }, { db: temp.db() });
    recordApplication({ gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-11-01T00:00:00.000Z" }, { db: temp.db() });
    recordInboxMessages(USER, [{
      id: "imap-7-1", threadId: "thread-1", receivedAt: Date.parse("2026-11-02T00:00:00Z"),
      sender: "Example Labs Careers <no-reply@example.test>", subject: "Your application for Widget Engineer a at Example Labs",
      body: "Thank you for applying. We have received your application for Widget Engineer a at Example Labs. This is an automated message.",
    }], { db: temp.db() });
    const imap = server = await startFakeImap({
      user: USER, password: PASSWORD,
      mails: [{ uid: 1, internalDate: "02-Nov-2026 00:00:00 +0000", raw: "Message-ID: <invented-1@example.test>\r\nSubject: invented\r\n\r\nbody\r\n" }],
    });
    const resolved = { ...raw(imap.port), settings: { ...raw(imap.port).settings, imapPassword: PASSWORD, fileReceipts: true } } as SourceConfig;
    expect(await fileReceipts(resolved, USER, { db: temp.db(), connect: imap.connect })).toMatchObject({ moved: 1 });
    return { imap, moveId: listMailMoves({ db: temp.db() })[0]!.id };
  }

  it("puts a filed receipt back from the raw row, reading the app password only for that connection", async () => {
    const { imap, moveId } = await fileOne();
    expect(imap.folders.INBOX).toHaveLength(0);
    const result = await undoMailboxMove(raw(imap.port), moveId, { db: temp.db(), connect: imap.connect, readEnv: (name) => (name === "IMAP_PASSWORD_WORK_MAIL" ? PASSWORD : undefined) });
    expect(result).toEqual({ ok: true });
    expect(imap.folders.INBOX).toHaveLength(1);
    expect(listMailMoves({ db: temp.db() })[0]).toMatchObject({ state: "undone", messageId: "imap-7-1" });
  });

  it("says so when the app password is missing, and leaves the move as it was", async () => {
    const { imap, moveId } = await fileOne();
    const before = imap.commands.length;
    const result = await undoMailboxMove(raw(imap.port), moveId, { db: temp.db(), connect: imap.connect, readEnv: () => undefined });
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/no app password/) });
    expect(imap.commands).toHaveLength(before);
    expect(listMailMoves({ db: temp.db() })[0]!.state).toBe("moved");
  });

  it("undoes a Gmail move with the grant handed to it", async () => {
    const result = await undoMailboxMove(mailboxSourceFrom({ kind: "gmail", id: "personal-gmail" }), 999, { db: temp.db(), gmailAccess: async () => ({ token: "invented-token", scope: "" }) });
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/not in the log/) });
  });
});

describe("mailCoverageNotices", () => {
  const base = { mailboxes: [], connected: 0, applications: 0, outcomesUnread: false, unreadAddresses: [] };

  it("says nothing when there is nothing unread", () => {
    expect(mailCoverageNotices(base)).toEqual([]);
  });

  it("says outcomes are not being read when applications exist and no mailbox is connected", () => {
    const [notice] = mailCoverageNotices({ ...base, applications: 2, outcomesUnread: true });
    expect(notice).toMatch(/^Outcomes are not being read: you have 2 applications and no mailbox is connected/);
  });

  it("names each address applications went out from that no mailbox reads", () => {
    const notices = mailCoverageNotices({ ...base, applications: 3, connected: 1, unreadAddresses: [{ address: "board@example.test", applications: 1 }] });
    expect(notices).toEqual(["1 application went out from board@example.test, and no connected mailbox receives mail for that address: replies to it are not seen."]);
  });
});

describe("sentFromAddress", () => {
  const config = {
    applyProfile: { email: "me@example.test" },
    sources: [{ id: "boarda", enabled: true, settings: { accountEmail: " board@example.test " } }, { id: "boardb", enabled: true }],
  } as unknown as Parameters<typeof sentFromAddress>[0];

  it("uses the board account's address when the source names one, else the apply profile's", () => {
    expect(sentFromAddress(config, "boarda")).toBe("board@example.test");
    expect(sentFromAddress(config, "boardb")).toBe("me@example.test");
    expect(sentFromAddress(config)).toBe("me@example.test");
    expect(sentFromAddress({ sources: [] } as unknown as Parameters<typeof sentFromAddress>[0], "boardb")).toBeNull();
  });
});

describe("mailThreadUrl", () => {
  it("links a Gmail thread and gives an IMAP thread a reference that is not a link", () => {
    expect(mailThreadUrl("me@example.test", "18c2f0a9b3d4e5f6")).toBe("https://mail.google.com/mail/u/?authuser=me%40example.test#all/18c2f0a9b3d4e5f6");
    const imap = mailThreadUrl(USER, "<m4@northwind.example.test>");
    expect(isMailLink(imap)).toBe(false);
    expect(imap).toBe(`mail:${USER}/<m4@northwind.example.test>`);
    expect(isMailLink(mailThreadUrl(USER, "imap-7-11"))).toBe(false);
    expect(isMailLink(mailThreadUrl("me@example.test", "reply-thread"))).toBe(true);
  });
});

describe("gmailGrantOverview (#490)", () => {
  const token = (scope: string): TokenSet => ({ accessToken: "fake-access", refreshToken: "fake-refresh", expiresAt: 0, scope });
  const store: Record<string, TokenSet> = {
    "gmail:read-only-box": token(GMAIL_READONLY_SCOPE),
    "gmail:full-box": token([GMAIL_READONLY_SCOPE, GMAIL_COMPOSE_SCOPE, CALENDAR_READONLY_SCOPE].join(" ")),
    "gmail-send:full-box": token(GMAIL_SEND_SCOPE),
    "gmail:filing-box": token([GMAIL_READONLY_SCOPE, GMAIL_COMPOSE_SCOPE, CALENDAR_READONLY_SCOPE].join(" ")),
    "gmail:disconnected-box": { ...token(GMAIL_READONLY_SCOPE), refreshToken: "" },
  };
  const load = async (provider: OAuthProvider, sourceId: string) => {
    const set = store[`${provider.id}:${sourceId}`];
    if (!set) throw new Error("no token set");
    return set;
  };
  const gmail = (id: string, settings: Record<string, unknown> = {}): SourceConfig => {
    const row = mailboxSourceFrom({ kind: "gmail", id });
    return { ...row, settings: { ...row.settings, ...settings } };
  };

  it("reports scope names per mailbox, what a re-grant would add, and the separate send grant", async () => {
    const out = await gmailGrantOverview([
      gmail("read-only-box"), gmail("full-box"), gmail("filing-box", { fileReceipts: true }),
      gmail("disconnected-box"), gmail("never-connected"),
      gmail("digest-reader", { digestMailboxId: "other" }),
    ], load as never);
    expect(out["read-only-box"]).toEqual({ granted: [GMAIL_READONLY_SCOPE], missing: [GMAIL_COMPOSE_SCOPE, CALENDAR_READONLY_SCOPE], sendGranted: false });
    expect(out["full-box"]).toEqual({ granted: [GMAIL_READONLY_SCOPE, GMAIL_COMPOSE_SCOPE, CALENDAR_READONLY_SCOPE], missing: [], sendGranted: true });
    expect(out["filing-box"]!.missing).toEqual([GMAIL_MODIFY_SCOPE]);
    expect(out["disconnected-box"]).toEqual({ granted: [], missing: [], sendGranted: false });
    expect(out["never-connected"]).toEqual({ granted: [], missing: [], sendGranted: false });
    expect(out["digest-reader"]).toBeUndefined();
    expect(JSON.stringify(out)).not.toMatch(/fake-/);
  });
});
