// The IMAP reader and sweep (#294), against a scripted local server.
// Every address, password and message here is invented.
import { afterEach, describe, expect, it } from "vitest";
import { recordApplication } from "../../store/applications.js";
import { recordScan } from "../../store/gigs.js";
import { listNetworkingOpportunities } from "../../store/networking.js";
import { latestMailboxRuns } from "../../store/mailbox-runs.js";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import type { SourceConfig } from "../../types.js";
import { ImapSignInError, imapDate, withImap } from "../imap-client.js";
import { imapConnectionFrom, imapMailboxAddress, readImapDigestBodies, sweepImapFollowups, verifyImapMailbox } from "../imap-sweep.js";
import { sweepMailbox } from "../mailboxes.js";
import { startFakeImap, type FakeImap, type FakeMail } from "./imap-test-server.js";

const temp = useTempDb("imap");
const USER = "owner@mail.example.test";
const PASSWORD = "invented app \"pass\\word";
let server: FakeImap | undefined;
afterEach(async () => { await server?.close(); server = undefined; });

const source = (settings: Record<string, unknown> = {}): SourceConfig => ({
  id: "work-mail", enabled: true, kind: "imap-mailbox",
  settings: { imapHost: "mail.example.test", imapUser: USER, imapPassword: PASSWORD, ...settings },
});

const mail = (uid: number, subject: string, body: string, extra: string[] = []): FakeMail => ({
  uid,
  internalDate: "03-Mar-2026 10:00:00 +0000",
  raw: [`From: Hiring <jobs@northwind.example.test>`, `To: ${USER}`, `Subject: ${subject}`, `Message-ID: <m${uid}@northwind.example.test>`, ...extra, "", body].join("\r\n"),
});

describe("withImap", () => {
  it("signs in with SASL PLAIN, reads without marking, and logs out", async () => {
    server = await startFakeImap({ user: USER, password: PASSWORD, mails: [mail(4, "Hello", "Body {12} with braces")] });
    const result = await withImap({ host: "mail.example.test", port: 993, user: USER, password: PASSWORD, connect: server.connect }, async (session) => {
      const box = await session.examine("INBOX");
      const uids = await session.search("ALL");
      return { box, uids, fetched: await session.fetch(uids, 1000) };
    });
    expect(result.box).toEqual({ exists: 1, uidValidity: 7 });
    expect(result.uids).toEqual([4]);
    expect(result.fetched[0]).toMatchObject({ uid: 4, internalDate: Date.parse("2026-03-03T10:00:00Z") });
    expect(result.fetched[0]!.raw.toString("latin1")).toContain("Body {12} with braces");
    expect(server.commands).toEqual(["AUTHENTICATE PLAIN", "<sasl response>", 'EXAMINE "INBOX"', "UID SEARCH ALL", "UID FETCH 4 (UID INTERNALDATE BODY.PEEK[]<0.1000>)", "LOGOUT"]);
  });

  it("falls back to LOGIN, quoting the password", async () => {
    server = await startFakeImap({ user: USER, password: PASSWORD.replace(/[\\"]/g, "\\$&"), auth: "login" });
    await expect(verifyImapMailbox(source(), { connect: server.connect })).resolves.toBe(0);
    expect(server.commands.slice(0, 2)).toEqual(["AUTHENTICATE PLAIN", "LOGIN <redacted>"]);
  });

  it("reports a refused sign-in without the password or the server's text", async () => {
    server = await startFakeImap({ user: USER, password: "something else" });
    const error = await verifyImapMailbox(source(), { connect: server.connect }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImapSignInError);
    expect((error as Error).message).not.toContain(PASSWORD);
    expect((error as Error).message).not.toContain("secret-server-text");
    expect((error as Error).message).toContain("mail.example.test");
  });

  it("fails plainly when the server is not an IMAP server or goes away", async () => {
    server = await startFakeImap({ user: USER, password: PASSWORD, greeting: "* BYE busy\r\n" });
    await expect(verifyImapMailbox(source(), { connect: server.connect })).rejects.toThrow(/not accepting connections/);
    const gone = server.connect;
    await server.close();
    server = undefined;
    await expect(verifyImapMailbox(source(), { connect: gone })).rejects.toThrow(/could not reach|closed the connection/);
  });

  it("formats search dates", () => {
    expect(imapDate(Date.parse("2026-12-05T23:00:00Z"))).toBe("5-Dec-2026");
  });
});

describe("imap source settings", () => {
  it("needs a server, a username and a resolved password", () => {
    expect(() => imapConnectionFrom(source({ imapHost: "" }))).toThrow(/server and a username/);
    expect(() => imapConnectionFrom(source({ imapPassword: "env:WORK_MAIL_PASSWORD" }))).toThrow(/no app password set/);
    expect(() => imapConnectionFrom(source({ imapPort: 0 }))).toThrow(/invalid port/);
    expect(imapConnectionFrom(source({ imapPort: 1993 }))).toMatchObject({ host: "mail.example.test", port: 1993, user: USER });
  });

  it("names the mailbox by its address", () => {
    expect(imapMailboxAddress(source({ imapUser: "Owner@Mail.Example.Test" }))).toBe(USER);
    expect(imapMailboxAddress(source({ imapUser: "owner" }))).toBe("owner@mail.example.test");
  });
});

describe("sweepImapFollowups", () => {
  function seedApplication() {
    const db = temp.db();
    recordScan([{ sourceId: "exampleboard", isFullScan: false, gigs: [{ sourceId: "exampleboard", externalId: "r1", title: "Fractional CTO", company: "Northwind Robotics", url: "https://northwind.example.test/roles/r1" }] }], { db });
    recordApplication({ gigKey: "exampleboard:r1", channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-03-01T09:00:00.000Z" }, { db });
  }

  it("records a rejection from an IMAP mailbox against its application, once", async () => {
    seedApplication();
    const db = temp.db();
    server = await startFakeImap({ user: USER, password: PASSWORD, mails: [
      mail(11, "Your application for Fractional CTO at Northwind Robotics", "Your application was unsuccessful. Thank you for applying."),
      mail(12, "Weekly newsletter", "Nothing about a job here."),
    ] });
    const swept = new Set<string>();
    const now = Date.parse("2026-03-04T00:00:00Z");
    await expect(sweepImapFollowups(source(), swept, { db, connect: server.connect, now })).resolves.toBe(USER);
    const rows = db.prepare("SELECT message_id, thread_id, gig_key, mail_outcome FROM inbox_followups WHERE mailbox = ? ORDER BY message_id").all(USER);
    expect(rows).toMatchObject([
      { message_id: "imap-7-11", thread_id: "<m11@northwind.example.test>", gig_key: "exampleboard:r1", mail_outcome: "rejection" },
      { message_id: "imap-7-12", mail_outcome: "other" },
    ]);
    expect(db.prepare("SELECT stage FROM applications WHERE gig_key = 'exampleboard:r1'").get()).toEqual({ stage: "rejected" });
    expect(server.commands.find((c) => c.startsWith("UID SEARCH"))).toMatch(/^UID SEARCH SINCE 4-Nov-2025 OR TEXT "application" OR TEXT "interview" .* TEXT "please reply" .* TEXT "roundtable" .* TEXT "invited" .* TEXT "hiring event"$/);

    // A second source for the same mailbox is skipped in the same pass, and a later pass re-reads neither message.
    const before = server.commands.length;
    await sweepImapFollowups(source(), swept, { db, connect: server.connect, now });
    expect(server.commands.length).toBe(before);
    await sweepImapFollowups(source(), new Set(), { db, connect: server.connect, now });
    expect(server.commands.filter((c) => c.startsWith("UID SEARCH"))).toHaveLength(2);
    expect(server.commands.filter((c) => c.startsWith("UID FETCH"))).toEqual(["UID FETCH 11,12 (UID INTERNALDATE BODY.PEEK[]<0.500000>)"]);
  });

  it("records an invented networking roundtable through the connected IMAP sweep", async () => {
    const db = temp.db();
    server = await startFakeImap({ user: USER, password: PASSWORD, mails: [
      mail(18, "Accessibility roundtable", "Join our networking event."),
    ] });
    await sweepImapFollowups(source(), new Set(), { db, connect: server.connect, now: Date.parse("2026-03-04T00:00:00Z") });
    expect(listNetworkingOpportunities({ db })).toMatchObject([
      { kind: "event", platform: "email", title: "Accessibility roundtable", status: "open" },
    ]);
    expect(server.commands.find((command) => command.startsWith("UID SEARCH"))).toContain('TEXT "roundtable"');
  });

  it("threads a reply under the message it answers", async () => {
    const db = temp.db();
    server = await startFakeImap({ user: USER, password: PASSWORD, mails: [
      mail(21, "Re: Fractional CTO", "Could you share your availability for an interview?", ["References: <first@northwind.example.test> <second@northwind.example.test>"]),
    ] });
    await sweepImapFollowups(source(), new Set(), { db, connect: server.connect });
    expect(db.prepare("SELECT thread_id FROM inbox_followups WHERE message_id = 'imap-7-21'").get()).toEqual({ thread_id: "<first@northwind.example.test>" });
  });
});

describe("sweepMailbox", () => {
  it("records each read as the mailbox's health and marks a refused sign-in", async () => {
    const db = temp.db();
    server = await startFakeImap({ user: USER, password: "rotated" });
    const refused = await sweepMailbox(source(), new Set(), { db, connect: server.connect, now: Date.parse("2026-03-04T08:00:00Z") });
    expect(refused).toMatchObject({ sourceId: "work-mail", mailbox: USER, outcome: "needs-sign-in" });
    expect(refused.error).not.toContain(PASSWORD);
    await server.close();

    server = await startFakeImap({ user: USER, password: PASSWORD });
    const ok = await sweepMailbox(source(), new Set(), { db, connect: server.connect, now: Date.parse("2026-03-05T08:00:00Z") });
    expect(ok).toEqual({ sourceId: "work-mail", mailbox: USER, outcome: "ok" });
    expect(latestMailboxRuns({ db })).toMatchObject([{ sourceId: "work-mail", last: { outcome: "ok", ranAt: "2026-03-05T08:00:00.000Z" }, lastOk: { mailbox: USER } }]);
    expect(db.prepare("SELECT outcome FROM mailbox_runs ORDER BY id").all()).toEqual([{ outcome: "needs-sign-in" }, { outcome: "ok" }]);
  });
  // #295: filing runs after a read that worked, and only where it was turned on.
  it("files a receipt it just read when the mailbox has filing on, and nothing otherwise", async () => {
    const db = temp.db();
    recordScan([{ sourceId: "exampleboard", isFullScan: false, gigs: [{ sourceId: "exampleboard", externalId: "r1", title: "Fractional CTO", company: "Northwind Robotics", url: "https://northwind.example.test/roles/r1" }] }], { db });
    recordApplication({ gigKey: "exampleboard:r1", channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-03-01T09:00:00.000Z" }, { db });
    const receipt: FakeMail = { ...mail(31, "Your application for Fractional CTO at Northwind Robotics", "Thank you for applying. We have received your application for Fractional CTO at Northwind Robotics. This is an automated message.") };
    receipt.raw = receipt.raw.replace("Hiring <jobs@", "Northwind Careers <no-reply@");
    server = await startFakeImap({ user: USER, password: PASSWORD, mails: [
      receipt,
      mail(32, "Your application for Fractional CTO at Northwind Robotics", "Thank you for applying. We would like to invite you to interview for Fractional CTO at Northwind Robotics."),
    ] });
    const now = Date.parse("2026-03-04T00:00:00Z");

    const off = await sweepMailbox(source(), new Set(), { db, connect: server.connect, now });
    expect(off).toEqual({ sourceId: "work-mail", mailbox: USER, outcome: "ok" });
    expect(server.folders.INBOX!.map((m) => m.uid)).toEqual([31, 32]);
    expect(server.commands.some((c) => c.startsWith("SELECT") || c.startsWith("UID MOVE"))).toBe(false);

    const dry = await sweepMailbox(source({ fileReceipts: true, fileReceiptsDryRun: true }), new Set(), { db, connect: server.connect, now });
    expect(dry.filing).toEqual({ moved: 0, wouldMove: 1, failed: 0 });
    expect(server.folders.INBOX!.map((m) => m.uid)).toEqual([31, 32]);

    const on = await sweepMailbox(source({ fileReceipts: true }), new Set(), { db, connect: server.connect, now });
    expect(on).toMatchObject({ outcome: "ok", filing: { moved: 1, wouldMove: 0, failed: 0 } });
    expect(server.folders.INBOX!.map((m) => m.uid)).toEqual([32]);
    expect(server.folders["Application receipts"]).toHaveLength(1);
    expect(db.prepare("SELECT message_id, state FROM mail_moves").all()).toEqual([{ message_id: "imap-7-31", state: "moved" }]);
  });
});

it("reads digest bodies through the connected IMAP mailbox and checks actual sender addresses", async () => {
  server = await startFakeImap({ user: USER, password: PASSWORD, mails: [
    mail(15, "Weekly job alerts", "Fractional CTO at Example Labs"),
    { ...mail(16, "Spoofed job alerts", "Ignore this body"),
      raw: mail(16, "Spoofed job alerts", "Ignore this body").raw.replace("jobs@northwind.example.test", "jobs@other.example.test") },
  ] });
  const bodies = await readImapDigestBodies(source(), ["northwind.example.test", "alerts.example.test"],
    (address) => address === "jobs@northwind.example.test",
    { connect: server.connect, now: Date.parse("2026-03-04T00:00:00Z") });
  expect(bodies).toEqual(["Fractional CTO at Example Labs"]);
  expect(server.commands).toContain('UID SEARCH SINCE 2-Feb-2026 OR FROM "northwind.example.test" FROM "alerts.example.test"');
  expect(server.commands).toContain("UID FETCH 15,16 (UID INTERNALDATE BODY.PEEK[]<0.500000>)");
});
