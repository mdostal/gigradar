// The scheduler's once-a-day mail sweep (#294). No mailbox is contacted:
// the reads are stubbed, and every address here is invented.
import { describe, expect, it, vi } from "vitest";
import { listDailyActions } from "../../lib/daily/actions.js";
import { isSignInError, mailCoverage, sweepMailbox } from "../../lib/inbox/mailboxes.js";
import { ImapSignInError } from "../../lib/inbox/imap-client.js";
import { listIssues } from "../../lib/notify/issues.js";
import { recordApplication } from "../../lib/store/applications.js";
import { recordScan } from "../../lib/store/gigs.js";
import { useTempDb } from "../../lib/store/__tests__/apply-store-helpers.js";
import type { Config, SourceConfig } from "../../lib/types.js";
import { runDailyMailSweep } from "../daily-mail.js";

const temp = useTempDb("daily-mail");

const sources: SourceConfig[] = [
  { id: "personal-gmail", enabled: true, kind: "gmail-digest" },
  { id: "work-gmail", enabled: true, kind: "gmail-digest" },
  { id: "old-imap", enabled: true, kind: "imap-mailbox", settings: { imapHost: "mail.example.test", imapUser: "old@example.test", imapPassword: "invented" } },
  { id: "paused-gmail", enabled: false, kind: "gmail-digest" },
  { id: "exampleboard", enabled: true },
];
const config = { sources, profile: { timezone: "America/Los_Angeles" } } as unknown as Config;

/** Stubbed reads: personal works, work's Google grant was revoked, the IMAP server refuses the password. */
function stubs(overrides: Partial<Record<string, () => Promise<string>>> = {}) {
  const behaviour: Record<string, () => Promise<string>> = {
    "personal-gmail": async () => "me@example.test",
    "work-gmail": async () => { throw new Error('gigradar oauth2: token request to "https://oauth2.example.test/token" failed (400).'); },
    "old-imap": async () => { throw new ImapSignInError("gigradar imap: mail.example.test refused the sign-in."); },
    ...overrides,
  };
  const read = vi.fn(async (source: SourceConfig) => behaviour[source.id]!());
  const sweepMailboxFn: typeof sweepMailbox = (source, swept, opts) => sweepMailbox(source, swept, { ...opts, sweepGmail: read, sweepImap: read });
  return { read, sweepMailboxFn };
}

describe("runDailyMailSweep", () => {
  it("reads every enabled mailbox once per local day and raises a sign-in issue per expired mailbox", async () => {
    const db = temp.db();
    const { read, sweepMailboxFn } = stubs();
    const summary = await runDailyMailSweep({ config, timezone: "America/Los_Angeles", now: "2026-12-04T16:00:00Z", db, sweepMailboxFn });
    expect(summary).toEqual({ day: "2026-12-04", read: ["personal-gmail"], needsSignIn: ["work-gmail", "old-imap"], failed: [] });
    expect(read.mock.calls.map(([source]) => source.id)).toEqual(["personal-gmail", "work-gmail", "old-imap"]);

    const issues = listIssues({ open: true }, { db });
    expect(issues.map((i) => i.title).sort()).toEqual(["Mailbox needs sign-in: old@example.test", "Mailbox needs sign-in: work-gmail"]);
    expect(issues.find((i) => i.context?.sourceId === "work-gmail")?.message).toMatch(/connect this mailbox to Google again/);
    expect(issues.find((i) => i.context?.sourceId === "old-imap")?.message).toMatch(/new app password/);

    // The same local day again (still 4 December in Los Angeles): nothing runs.
    expect(await runDailyMailSweep({ config, timezone: "America/Los_Angeles", now: "2026-12-05T07:00:00Z", db, sweepMailboxFn })).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("shows the expired mailbox among the day's actions and clears it when a later read works", async () => {
    const db = temp.db();
    await runDailyMailSweep({ config, timezone: "UTC", now: "2026-12-04T08:00:00Z", db, sweepMailboxFn: stubs().sweepMailboxFn });
    const actions = listDailyActions({ groupId: "default", lines: [{ id: "default", label: "Default" }], now: new Date("2026-12-04T09:00:00Z") }, { db });
    expect(actions.filter((a) => a.kind === "verification").map((a) => a.title).sort()).toEqual(["Mailbox needs sign-in: old@example.test", "Mailbox needs sign-in: work-gmail"]);

    const fixed = stubs({ "work-gmail": async () => "work@example.test" });
    const next = await runDailyMailSweep({ config, timezone: "UTC", now: "2026-12-05T08:00:00Z", db, sweepMailboxFn: fixed.sweepMailboxFn });
    expect(next).toMatchObject({ read: ["personal-gmail", "work-gmail"], needsSignIn: ["old-imap"] });
    // One still-open issue, not a second copy of it.
    expect(listIssues({ open: true }, { db }).map((i) => i.title)).toEqual(["Mailbox needs sign-in: old@example.test"]);
  });

  it("counts any other failure as failed, raises nothing, and does nothing without a mailbox", async () => {
    const db = temp.db();
    const { sweepMailboxFn } = stubs({ "work-gmail": async () => { throw new Error("gigradar gmail-digest: Gmail API request failed (503)."); }, "old-imap": async () => "old@example.test" });
    expect(await runDailyMailSweep({ config, timezone: "UTC", now: "2026-12-04T08:00:00Z", db, sweepMailboxFn })).toMatchObject({ needsSignIn: [], failed: ["work-gmail"] });
    expect(listIssues({ open: true }, { db })).toEqual([]);
    const none = { ...config, sources: [{ id: "exampleboard", enabled: true }] } as Config;
    expect(await runDailyMailSweep({ config: none, timezone: "UTC", now: "2026-12-06T08:00:00Z", db, sweepMailboxFn })).toBeUndefined();
  });
});

describe("isSignInError", () => {
  it.each([
    ['gigradar gmail-digest: no gmail connection found for source "x" -- connect it in /config first.', true],
    ['gigradar oauth2: token request to "https://oauth2.example.test/token" failed (401).', true],
    ["gigradar gmail-digest: Gmail API request failed (401).", true],
    ["gigradar gmail-digest: Gmail API request failed (429).", false],
    ['gigradar oauth2: token request to "https://oauth2.example.test/token" failed (500).', false],
    ["gigradar imap: could not reach mail.example.test:993.", false],
  ])("%s -> %s", (message, expected) => {
    expect(isSignInError(new Error(message))).toBe(expected);
  });
});

describe("mailCoverage", () => {
  function apply(externalId: string, sentFrom: string | null) {
    const db = temp.db();
    recordScan([{ sourceId: "exampleboard", isFullScan: false, gigs: [{ sourceId: "exampleboard", externalId, title: `Role ${externalId}`, company: "Northwind Robotics", url: `https://jobs.example.test/${externalId}` }] }], { db });
    recordApplication({ gigKey: `exampleboard:${externalId}`, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-12-01T09:00:00.000Z", sentFrom }, { db });
  }

  it("says outcomes are not being read when applications exist and no mailbox is connected", async () => {
    const db = temp.db();
    expect(mailCoverage(sources, { db })).toMatchObject({ applications: 0, connected: 0, outcomesUnread: false });
    apply("a", "Me <me@example.test>");
    // Mailbox rows exist but none has ever been read: still not connected.
    expect(mailCoverage(sources, { db })).toMatchObject({ applications: 1, connected: 0, outcomesUnread: true });
    expect(mailCoverage([], { db }).outcomesUnread).toBe(true);

    await runDailyMailSweep({ config, timezone: "UTC", now: "2026-12-04T08:00:00Z", db, sweepMailboxFn: stubs().sweepMailboxFn });
    const coverage = mailCoverage(sources, { db });
    expect(coverage).toMatchObject({ connected: 1, outcomesUnread: false, unreadAddresses: [] });
    expect(coverage.mailboxes.map((m) => [m.sourceId, m.state, m.address])).toEqual([
      ["personal-gmail", "connected", "me@example.test"],
      ["work-gmail", "needs-sign-in", null],
      ["old-imap", "needs-sign-in", "old@example.test"],
      ["paused-gmail", "not-checked", null],
    ]);
  });

  it("calls out addresses applications were sent from that no connected mailbox receives", async () => {
    const db = temp.db();
    apply("a", "me@example.test");
    apply("b", "board-account@example.test");
    apply("c", "BOARD-ACCOUNT@example.test");
    apply("d", "old@example.test");
    apply("e", null);
    await runDailyMailSweep({ config, timezone: "UTC", now: "2026-12-04T08:00:00Z", db, sweepMailboxFn: stubs().sweepMailboxFn });
    expect(mailCoverage(sources, { db }).unreadAddresses).toEqual([
      { address: "board-account@example.test", applications: 2 },
      // Its mailbox is configured but needs sign-in, so it is not being read either.
      { address: "old@example.test", applications: 1 },
    ]);
    // Plain objects: the dashboard passes these to a client component, which rejects node:sqlite's null-prototype rows.
    for (const row of mailCoverage(sources, { db }).unreadAddresses) expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
  });
});
