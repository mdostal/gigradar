// Filing receipts under a label, and undoing it (#295). Every message,
// mailbox and credential here is invented.
import { afterEach, describe, expect, it, vi } from "vitest";
import { GMAIL_MODIFY_SCOPE } from "../../auth/oauth-providers/gmail.js";
import { recordApplication } from "../../store/applications.js";
import { ensureGig } from "../../store/gigs.js";
import { recordInboxMessages } from "../../store/inbox-followups.js";
import { listMailMoves, listReceiptCandidates } from "../../store/mail-moves.js";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import type { SourceConfig } from "../../types.js";
import { listIssues, resolveIssuesForSource } from "../../notify/issues.js";
import { RECEIPT_FILING_ISSUE_SOURCE, sweepMailbox } from "../mailboxes.js";
import { DEFAULT_RECEIPT_LABEL, fileReceipts, receiptFilingOverview, receiptFilingSettings, receiptLabelProblem, undoMailMove } from "../receipt-filing.js";
import { startFakeImap, type FakeImap } from "./imap-test-server.js";

const temp = useTempDb("receipt-filing");
const MAILBOX = "owner@example.test";
const READ_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const RECEIPT = "Thank you for applying. We have received your application for Widget Engineer a at Example Labs. This is an automated message.";

function seed(): void {
  const { key } = ensureGig({ sourceId: "board", externalId: "a", title: "Widget Engineer a", company: "Example Labs", url: "https://example.test/jobs/a" }, { db: temp.db() });
  recordApplication({ gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-11-01T00:00:00.000Z" }, { db: temp.db() });
}

const mail = (id: string, body: string) => ({
  id, threadId: `thread-${id}`, receivedAt: Date.parse("2026-11-02T00:00:00Z"),
  sender: "Example Labs Careers <no-reply@example.test>", subject: "Your application for Widget Engineer a at Example Labs", body,
});

/** One receipt and one of each kind of mail that must stay. */
function readMail(ids: { receipt: string; rejection: string; interview: string; assessment: string }): void {
  recordInboxMessages(MAILBOX, [
    mail(ids.receipt, RECEIPT),
    mail(ids.rejection, "Thank you for applying for Widget Engineer a at Example Labs. Unfortunately we will not be moving forward."),
    mail(ids.interview, "Thank you for applying for Widget Engineer a at Example Labs. We would like to invite you to interview."),
    mail(ids.assessment, "Thank you for applying for Widget Engineer a at Example Labs. Please complete the coding test within 5 days."),
  ], { db: temp.db() });
}

const gmailSource = (settings: Record<string, unknown> = {}): SourceConfig => ({ id: "gmail-a", kind: "gmail-digest", enabled: true, settings }) as SourceConfig;
const imapSource = (port: number, settings: Record<string, unknown> = {}): SourceConfig => ({
  id: "imap-a", kind: "imap-mailbox", enabled: true,
  settings: { imapHost: "127.0.0.1", imapPort: port, imapUser: "owner", imapPassword: "invented-password", ...settings },
}) as SourceConfig;

interface Call { method: string; path: string; body?: unknown }

/** A Gmail API that knows the labels given and records every request. */
function stubGmail(options: { labels?: { id: string; name: string }[]; fail?: Record<string, number>; reason?: string } = {}): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
    const path = String(url).replace(/^.*\/users\/me/, "");
    const method = init?.method ?? "GET";
    calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const status = options.fail?.[`${method} ${path}`];
    if (status) {
      const body = options.reason ? JSON.stringify({ error: { message: "secret-server-text", errors: [{ reason: options.reason }] } }) : "secret-server-text";
      return new Response(body, { status });
    }
    if (method === "GET" && path === "/labels") return Response.json({ labels: options.labels ?? [] });
    if (method === "POST" && path === "/labels") return Response.json({ id: "Label_new" });
    return Response.json({});
  }));
  return calls;
}

const access = (scope: string) => async () => ({ token: "invented-token", scope });
const states = () => Object.fromEntries(listMailMoves({ db: temp.db(), states: ["moved", "undone", "would-move", "failed", "kept"] }).map((m) => [m.messageId, m.state]));

afterEach(() => vi.unstubAllGlobals());

describe("settings", () => {
  it("is off unless turned on, with a default label", () => {
    expect(receiptFilingSettings(gmailSource())).toEqual({ enabled: false, dryRun: false, label: DEFAULT_RECEIPT_LABEL });
    expect(receiptFilingSettings(gmailSource({ fileReceipts: "yes" })).enabled).toBe(false);
    expect(receiptFilingSettings(gmailSource({ fileReceipts: true, fileReceiptsDryRun: true, receiptLabel: " Jobs/Receipts " }))).toEqual({ enabled: true, dryRun: true, label: "Jobs/Receipts" });
  });

  it("refuses a label that is the inbox, empty, or not usable on IMAP", () => {
    expect(receiptLabelProblem("gmail-digest", "Reçus")).toBeUndefined();
    expect(receiptLabelProblem("imap-mailbox", "Reçus")).toBeDefined();
    expect(receiptLabelProblem("gmail-digest", "inbox")).toBeDefined();
    expect(receiptLabelProblem("gmail-digest", "  ")).toBeDefined();
  });
});

describe("receiptFilingOverview", () => {
  it("gives every mailbox's choice and the log with message ids, and no other source", async () => {
    seed(); readMail({ receipt: "g-receipt", rejection: "g-rejection", interview: "g-interview", assessment: "g-assessment" });
    stubGmail();
    const on = gmailSource({ fileReceipts: true });
    await fileReceipts(on, MAILBOX, { db: temp.db(), gmailAccess: access(GMAIL_MODIFY_SCOPE), now: Date.parse("2026-11-03T00:00:00Z") });
    const overview = receiptFilingOverview([on, imapSource(1), { id: "board", enabled: true } as SourceConfig], { db: temp.db() });
    expect(overview.mailboxes).toEqual({
      "gmail-a": { enabled: true, dryRun: false, label: DEFAULT_RECEIPT_LABEL },
      "imap-a": { enabled: false, dryRun: false, label: DEFAULT_RECEIPT_LABEL },
    });
    expect(overview.moved).toBe(1);
    expect(overview.moves).toEqual([expect.objectContaining({
      sourceId: "gmail-a", mailbox: MAILBOX, messageId: "g-receipt", state: "moved", label: DEFAULT_RECEIPT_LABEL,
      title: "Widget Engineer a", company: "Example Labs",
    })]);
    expect(JSON.stringify(overview)).not.toContain("invented-token");
  });
});

describe("Gmail", () => {
  const ids = { receipt: "g-receipt", rejection: "g-rejection", interview: "g-interview", assessment: "g-assessment" };

  it("does nothing when filing is off", async () => {
    seed(); readMail(ids);
    const calls = stubGmail();
    expect(await fileReceipts(gmailSource(), MAILBOX, { db: temp.db(), gmailAccess: access(GMAIL_MODIFY_SCOPE) })).toEqual({ moved: 0, wouldMove: 0, failed: 0 });
    expect(calls).toEqual([]);
    expect(states()).toEqual({});
  });

  it("lists what a dry run would move without contacting Gmail", async () => {
    seed(); readMail(ids);
    const calls = stubGmail();
    const gmailAccess = vi.fn(access(GMAIL_MODIFY_SCOPE));
    const result = await fileReceipts(gmailSource({ fileReceipts: true, fileReceiptsDryRun: true }), MAILBOX, { db: temp.db(), gmailAccess });
    expect(result).toEqual({ moved: 0, wouldMove: 1, failed: 0 });
    expect(calls).toEqual([]);
    expect(gmailAccess).not.toHaveBeenCalled();
    expect(states()).toEqual({ "g-receipt": "would-move" });
  });

  it("labels and archives the receipt, logs its message id, and leaves the rest", async () => {
    seed(); readMail(ids);
    const calls = stubGmail();
    const source = gmailSource({ fileReceipts: true, receiptLabel: "Filed receipts" });
    const result = await fileReceipts(source, MAILBOX, { db: temp.db(), gmailAccess: access(`${READ_SCOPE} ${GMAIL_MODIFY_SCOPE}`), now: Date.parse("2026-11-03T00:00:00Z") });
    expect(result).toEqual({ moved: 1, wouldMove: 0, failed: 0 });
    expect(calls).toEqual([
      { method: "GET", path: "/labels", body: undefined },
      { method: "POST", path: "/labels", body: { name: "Filed receipts", labelListVisibility: "labelShow", messageListVisibility: "show" } },
      { method: "POST", path: "/messages/g-receipt/modify", body: { addLabelIds: ["Label_new"], removeLabelIds: ["INBOX"] } },
    ]);
    const [move] = listMailMoves({ db: temp.db() });
    expect(move).toMatchObject({
      sourceId: "gmail-a", mailbox: MAILBOX, messageId: "g-receipt", label: "Filed receipts", state: "moved", locator: "Label_new",
      movedAt: "2026-11-03T00:00:00.000Z", title: "Widget Engineer a", company: "Example Labs",
    });
    expect(states()).toEqual({ "g-receipt": "moved" });
    // A second sweep has nothing left to do.
    calls.length = 0;
    expect(await fileReceipts(source, MAILBOX, { db: temp.db(), gmailAccess: access(GMAIL_MODIFY_SCOPE) })).toEqual({ moved: 0, wouldMove: 0, failed: 0 });
    expect(calls).toEqual([]);
  });

  it("uses an existing label whatever its letter case", async () => {
    seed(); readMail(ids);
    const calls = stubGmail({ labels: [{ id: "Label_7", name: "application receipts" }] });
    await fileReceipts(gmailSource({ fileReceipts: true }), MAILBOX, { db: temp.db(), gmailAccess: access(GMAIL_MODIFY_SCOPE) });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /labels", "POST /messages/g-receipt/modify"]);
    expect(calls[1]!.body).toEqual({ addLabelIds: ["Label_7"], removeLabelIds: ["INBOX"] });
  });

  it("a dry run's listing is moved once the dry run is turned off", async () => {
    seed(); readMail(ids);
    stubGmail();
    await fileReceipts(gmailSource({ fileReceipts: true, fileReceiptsDryRun: true }), MAILBOX, { db: temp.db() });
    await fileReceipts(gmailSource({ fileReceipts: true }), MAILBOX, { db: temp.db(), gmailAccess: access(GMAIL_MODIFY_SCOPE) });
    expect(states()).toEqual({ "g-receipt": "moved" });
  });

  it("moves nothing with a read-only grant, and says how to fix it", async () => {
    seed(); readMail(ids);
    const calls = stubGmail();
    const result = await fileReceipts(gmailSource({ fileReceipts: true }), MAILBOX, { db: temp.db(), gmailAccess: access(READ_SCOPE) });
    expect(result).toMatchObject({ moved: 0, failed: 1, needsModifyScope: true });
    expect(result.error).toMatch(/connect this mailbox to Google again/);
    expect(calls).toEqual([]);
    const [move] = listMailMoves({ db: temp.db() });
    expect(move).toMatchObject({ state: "failed", attempts: 0 });
    // Not counted as the message's own failure: it is retried once permission is there.
    expect(listReceiptCandidates(MAILBOX, { db: temp.db() })).toHaveLength(1);
  });

  it("stops at the first write Gmail refuses for permission, and does not count it against the message (#487)", async () => {
    seed(); readMail(ids);
    const calls = stubGmail({ fail: { "POST /labels": 403 }, reason: "insufficientPermissions" });
    const result = await fileReceipts(gmailSource({ fileReceipts: true }), MAILBOX, { db: temp.db(), gmailAccess: access(GMAIL_MODIFY_SCOPE) });
    expect(result).toMatchObject({ moved: 0, failed: 1, needsModifyScope: true });
    expect(result.error).toMatch(/connect this mailbox to Google again/);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(listMailMoves({ db: temp.db() })[0]).toMatchObject({ state: "failed", attempts: 0 });
  });

  it("keeps Google's reason for a refusal connecting again would not fix (#487)", async () => {
    seed(); readMail(ids);
    stubGmail({ fail: { "POST /labels": 403 }, reason: "forbidden" });
    const result = await fileReceipts(gmailSource({ fileReceipts: true }), MAILBOX, { db: temp.db(), gmailAccess: access(GMAIL_MODIFY_SCOPE) });
    expect(result.needsModifyScope).toBeUndefined();
    expect(result.error).toBe("gigradar gmail-digest-source: Gmail API request failed (403 forbidden).");
  });

  it("stops the batch at a rate-limited write without counting an attempt against any message (#751)", async () => {
    seed(); readMail(ids);
    stubGmail({ fail: { "POST /messages/g-receipt/modify": 403 }, reason: "rateLimitExceeded" });
    const source = gmailSource({ fileReceipts: true });
    for (let sweep = 0; sweep < 6; sweep++) {
      const result = await fileReceipts(source, MAILBOX, { db: temp.db(), gmailAccess: access(GMAIL_MODIFY_SCOPE) });
      expect(result).toMatchObject({ moved: 0, failed: 1, error: expect.stringMatching(/slow down/) });
      expect(result.needsModifyScope).toBeUndefined();
    }
    expect(listMailMoves({ db: temp.db() })[0]).toMatchObject({ state: "failed", attempts: 0 });
    // Six rate-limited sweeps later the receipt is still offered for filing.
    expect(listReceiptCandidates(MAILBOX, { db: temp.db() })).toHaveLength(1);
  });

  it("never repeats what Gmail or the network said", async () => {
    seed(); readMail(ids);
    stubGmail({ fail: { "POST /messages/g-receipt/modify": 500 } });
    const result = await fileReceipts(gmailSource({ fileReceipts: true }), MAILBOX, { db: temp.db(), gmailAccess: access(GMAIL_MODIFY_SCOPE) });
    expect(result).toMatchObject({ moved: 0, failed: 1 });
    const [move] = listMailMoves({ db: temp.db() });
    expect(move).toMatchObject({ state: "failed", attempts: 1 });
    expect(JSON.stringify([result, move])).not.toMatch(/secret-server-text|invented-token/);

    const broken = await fileReceipts(gmailSource({ fileReceipts: true }), MAILBOX, { db: temp.db(), gmailAccess: async () => { throw new Error("invented-token leaked by a library"); } });
    expect(broken.error).toBe("The mailbox could not be reached.");
    expect(JSON.stringify(listMailMoves({ db: temp.db() }))).not.toMatch(/invented-token/);
  });

  it("puts a message back and never files it again", async () => {
    seed(); readMail(ids);
    const calls = stubGmail();
    const source = gmailSource({ fileReceipts: true });
    await fileReceipts(source, MAILBOX, { db: temp.db(), gmailAccess: access(GMAIL_MODIFY_SCOPE) });
    const [move] = listMailMoves({ db: temp.db() });
    calls.length = 0;
    expect(await undoMailMove(source, move!.id, { db: temp.db(), gmailAccess: access(GMAIL_MODIFY_SCOPE), now: Date.parse("2026-11-04T00:00:00Z") })).toEqual({ ok: true });
    expect(calls).toEqual([{ method: "POST", path: "/messages/g-receipt/modify", body: { addLabelIds: ["INBOX"], removeLabelIds: ["Label_new"] } }]);
    expect(listMailMoves({ db: temp.db() })[0]).toMatchObject({ state: "undone", undoneAt: "2026-11-04T00:00:00.000Z" });
    expect(await undoMailMove(source, move!.id, { db: temp.db(), gmailAccess: access(GMAIL_MODIFY_SCOPE) })).toEqual({ ok: false, error: "That message was already put back." });
    calls.length = 0;
    await fileReceipts(source, MAILBOX, { db: temp.db(), gmailAccess: access(GMAIL_MODIFY_SCOPE) });
    expect(calls).toEqual([]);
    expect(states()).toEqual({ "g-receipt": "undone" });
  });

  it("keeps a move in the log when the undo fails, and refuses another mailbox's move", async () => {
    seed(); readMail(ids);
    stubGmail();
    const source = gmailSource({ fileReceipts: true });
    await fileReceipts(source, MAILBOX, { db: temp.db(), gmailAccess: access(GMAIL_MODIFY_SCOPE) });
    const [move] = listMailMoves({ db: temp.db() });
    expect((await undoMailMove({ ...source, id: "gmail-b" }, move!.id, { db: temp.db(), gmailAccess: access(GMAIL_MODIFY_SCOPE) })).ok).toBe(false);
    stubGmail({ fail: { "POST /messages/g-receipt/modify": 500 } });
    const undone = await undoMailMove(source, move!.id, { db: temp.db(), gmailAccess: access(GMAIL_MODIFY_SCOPE) });
    expect(undone.ok).toBe(false);
    const [after] = listMailMoves({ db: temp.db() });
    expect(after).toMatchObject({ state: "moved" });
    expect(after!.detail).toMatch(/^Undo did not work/);
    expect(after!.detail).not.toMatch(/secret-server-text/);
  });
});

describe("a read-only Gmail grant with filing on (#487)", () => {
  it("skips filing, raises one issue however many sweeps, and resolves it once the grant can write", async () => {
    seed(); readMail({ receipt: "g-receipt", rejection: "g-rejection", interview: "g-interview", assessment: "g-assessment" });
    const calls = stubGmail();
    const source = gmailSource({ fileReceipts: true });
    const sweep = (scope: string, now: string) => sweepMailbox(source, new Set(), { db: temp.db(), sweepGmail: async () => MAILBOX, gmailAccess: access(scope), now: Date.parse(now) });
    const filingIssues = () => listIssues({}, { db: temp.db() }).filter((i) => i.source === RECEIPT_FILING_ISSUE_SOURCE);

    const first = await sweep(READ_SCOPE, "2026-11-03T00:00:00Z");
    expect(first).toMatchObject({ outcome: "ok", filing: { moved: 0, needsModifyScope: true } });
    await sweep(READ_SCOPE, "2026-11-04T00:00:00Z");
    expect(calls).toEqual([]);
    const issues = filingIssues();
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ severity: "warning", title: `Mailbox needs gmail.modify for receipt filing: ${MAILBOX}`, resolvedAt: null, context: { mailboxSourceId: "gmail-a" } });
    expect(JSON.stringify(issues)).not.toMatch(/invented-token|403/);
    // The scheduler clears a source's issues when its digest scan worked; that says nothing about this grant.
    expect(resolveIssuesForSource("gmail-a", { db: temp.db() })).toBe(0);

    const fixed = await sweep(`${READ_SCOPE} ${GMAIL_MODIFY_SCOPE}`, "2026-11-05T00:00:00Z");
    expect(fixed.filing).toMatchObject({ moved: 1 });
    expect(filingIssues()).toMatchObject([{ resolvedAt: "2026-11-05T00:00:00.000Z" }]);
  });

  it("resolves the issue when filing is turned off", async () => {
    seed(); readMail({ receipt: "g-receipt", rejection: "g-rejection", interview: "g-interview", assessment: "g-assessment" });
    stubGmail();
    const opts = { db: temp.db(), sweepGmail: async () => MAILBOX, gmailAccess: access(READ_SCOPE) };
    await sweepMailbox(gmailSource({ fileReceipts: true }), new Set(), opts);
    expect(listIssues({ open: true }, { db: temp.db() })).toHaveLength(1);
    // A dry run, or nothing left to move, proves nothing about the grant.
    await sweepMailbox(gmailSource({ fileReceipts: true, fileReceiptsDryRun: true }), new Set(), opts);
    expect(listIssues({ open: true }, { db: temp.db() })).toHaveLength(1);
    const off = await sweepMailbox(gmailSource(), new Set(), opts);
    expect(off.filing).toBeUndefined();
    expect(listIssues({ open: true }, { db: temp.db() })).toEqual([]);
  });
});

describe("IMAP", () => {
  let server: FakeImap | undefined;
  afterEach(async () => { await server?.close(); server = undefined; });

  const ids = { receipt: "imap-7-1", rejection: "imap-7-2", interview: "imap-7-3", assessment: "imap-7-4" };
  const raw = (n: number) => `Message-ID: <invented-${n}@example.test>\r\nSubject: invented ${n}\r\n\r\nbody ${n}\r\n`;
  const mails = () => [1, 2, 3, 4].map((uid) => ({ uid, internalDate: "02-Nov-2026 00:00:00 +0000", raw: raw(uid) }));
  const start = async (options: Partial<Parameters<typeof startFakeImap>[0]> = {}) => {
    server = await startFakeImap({ user: "owner", password: "invented-password", mails: mails(), ...options });
    return server;
  };
  const uidsIn = (imap: FakeImap, folder: string) => (imap.folders[folder] ?? []).map((m) => m.uid);

  it("does nothing when off, and a dry run does not connect", async () => {
    seed(); readMail(ids);
    const imap = await start();
    await fileReceipts(imapSource(imap.port), MAILBOX, { db: temp.db(), connect: imap.connect });
    const result = await fileReceipts(imapSource(imap.port, { fileReceipts: true, fileReceiptsDryRun: true }), MAILBOX, { db: temp.db(), connect: imap.connect });
    expect(result).toEqual({ moved: 0, wouldMove: 1, failed: 0 });
    expect(imap.commands).toEqual([]);
    expect(states()).toEqual({ "imap-7-1": "would-move" });
  });

  it("moves the receipt into the folder, creating it, and leaves the rest in the inbox", async () => {
    seed(); readMail(ids);
    const imap = await start();
    const source = imapSource(imap.port, { fileReceipts: true, receiptLabel: "Filed receipts" });
    expect(await fileReceipts(source, MAILBOX, { db: temp.db(), connect: imap.connect })).toEqual({ moved: 1, wouldMove: 0, failed: 0 });
    expect(uidsIn(imap, "INBOX")).toEqual([2, 3, 4]);
    expect(imap.folders["Filed receipts"]!.map((m) => m.raw)).toEqual([raw(1)]);
    expect(imap.commands).toContain('CREATE "Filed receipts"');
    expect(imap.commands).toContain('UID MOVE 1 "Filed receipts"');
    expect(listMailMoves({ db: temp.db() })[0]).toMatchObject({ messageId: "imap-7-1", state: "moved", locator: "<invented-1@example.test>", label: "Filed receipts" });
  });

  it("copies and expunges on a server without MOVE", async () => {
    seed(); readMail(ids);
    const imap = await start({ capabilities: "IMAP4rev1 UIDPLUS", folders: { [DEFAULT_RECEIPT_LABEL]: [] } });
    await fileReceipts(imapSource(imap.port, { fileReceipts: true }), MAILBOX, { db: temp.db(), connect: imap.connect });
    expect(uidsIn(imap, "INBOX")).toEqual([2, 3, 4]);
    expect(imap.folders[DEFAULT_RECEIPT_LABEL]).toHaveLength(1);
    expect(imap.commands.some((c) => c.startsWith("CREATE"))).toBe(false);
    expect(imap.commands.some((c) => c.startsWith("UID EXPUNGE 1"))).toBe(true);
  });

  it("moves nothing on a server that cannot move one message safely", async () => {
    seed(); readMail(ids);
    const imap = await start({ capabilities: "IMAP4rev1" });
    const result = await fileReceipts(imapSource(imap.port, { fileReceipts: true }), MAILBOX, { db: temp.db(), connect: imap.connect });
    expect(result).toMatchObject({ moved: 0, failed: 1 });
    expect(result.error).toBeDefined();
    expect(uidsIn(imap, "INBOX")).toEqual([1, 2, 3, 4]);
    expect(listMailMoves({ db: temp.db() })[0]).toMatchObject({ state: "failed", attempts: 0 });
  });

  it("never repeats what the server said when it refuses", async () => {
    seed(); readMail(ids);
    const imap = await start({ refuse: ["UID MOVE"] });
    const result = await fileReceipts(imapSource(imap.port, { fileReceipts: true }), MAILBOX, { db: temp.db(), connect: imap.connect });
    expect(result).toMatchObject({ moved: 0, failed: 1 });
    expect(uidsIn(imap, "INBOX")).toEqual([1, 2, 3, 4]);
    expect(JSON.stringify([result, listMailMoves({ db: temp.db() })])).not.toMatch(/secret-server-text|invented-password/);
  });

  it("leaves a message whose number no longer names it", async () => {
    seed(); readMail(ids);
    const imap = await start({ uidValidity: 8 });
    expect(await fileReceipts(imapSource(imap.port, { fileReceipts: true }), MAILBOX, { db: temp.db(), connect: imap.connect })).toEqual({ moved: 0, wouldMove: 0, failed: 0 });
    expect(uidsIn(imap, "INBOX")).toEqual([1, 2, 3, 4]);
    expect(states()).toEqual({ "imap-7-1": "kept" });
  });

  it("leaves a message that has no Message-ID", async () => {
    seed(); readMail(ids);
    const imap = await start({ mails: [{ uid: 1, internalDate: "02-Nov-2026 00:00:00 +0000", raw: "Subject: invented\r\n\r\nbody\r\n" }] });
    await fileReceipts(imapSource(imap.port, { fileReceipts: true }), MAILBOX, { db: temp.db(), connect: imap.connect });
    expect(uidsIn(imap, "INBOX")).toEqual([1]);
    expect(states()).toEqual({ "imap-7-1": "kept" });
  });

  it("puts a message back, and does not file it again when it returns under a new number", async () => {
    seed(); readMail(ids);
    const imap = await start();
    const source = imapSource(imap.port, { fileReceipts: true });
    await fileReceipts(source, MAILBOX, { db: temp.db(), connect: imap.connect });
    const [move] = listMailMoves({ db: temp.db() });
    expect(await undoMailMove(source, move!.id, { db: temp.db(), connect: imap.connect })).toEqual({ ok: true });
    expect(imap.folders[DEFAULT_RECEIPT_LABEL]).toEqual([]);
    const back = imap.folders.INBOX!.find((m) => m.raw === raw(1))!;
    expect(back.uid).not.toBe(1);
    // The next sweep reads it as a new message.
    recordInboxMessages(MAILBOX, [mail(`imap-7-${back.uid}`, RECEIPT)], { db: temp.db() });
    expect(await fileReceipts(source, MAILBOX, { db: temp.db(), connect: imap.connect })).toEqual({ moved: 0, wouldMove: 0, failed: 0 });
    expect(imap.folders.INBOX!.some((m) => m.raw === raw(1))).toBe(true);
    expect(states()).toEqual({ "imap-7-1": "undone", [`imap-7-${back.uid}`]: "kept" });
  });

  it("says so when the message is gone from the folder", async () => {
    seed(); readMail(ids);
    const imap = await start();
    const source = imapSource(imap.port, { fileReceipts: true });
    await fileReceipts(source, MAILBOX, { db: temp.db(), connect: imap.connect });
    imap.folders[DEFAULT_RECEIPT_LABEL]!.length = 0;
    const [move] = listMailMoves({ db: temp.db() });
    const result = await undoMailMove(source, move!.id, { db: temp.db(), connect: imap.connect });
    expect(result).toMatchObject({ ok: false });
    expect(listMailMoves({ db: temp.db() })[0]).toMatchObject({ state: "moved" });
  });
});
