// The Server Actions behind /config/mail (#294): adding several mailboxes,
// each its own source row, with every secret in `.env` and only `env:`
// references in config.json. Nothing here contacts a mail server; every
// value is invented.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
const deleteTokenSetMock = vi.fn();
vi.mock("@/lib/auth/oauth2", async (original) => ({
  ...(await original<typeof import("@/lib/auth/oauth2")>()),
  deleteTokenSet: (...args: unknown[]) => deleteTokenSetMock(...args),
}));

import { readEnvVar } from "@/lib/config/env-store";
import { getConfigPath, getEnvPath } from "@/lib/config/load";
import { readRawConfig } from "@/lib/config/save";
import { closeDb } from "@/lib/store/db";
import { getMailMove, recordMailMove } from "@/lib/store/mail-moves";
import { addMailboxAction, removeMailboxAction, saveGmailClientAction, saveReceiptFilingAction, setMailboxPasswordAction, undoMailMoveAction } from "../mail-actions";

const PASSWORD = "invented-app-password";
let dirs: string[];
let saved: Record<string, string | undefined>;

beforeEach(() => {
  dirs = [fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-mail-actions-")), fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-mail-actions-key-"))];
  saved = { XDG_DATA_HOME: process.env.XDG_DATA_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.XDG_DATA_HOME = dirs[0];
  process.env.XDG_CONFIG_HOME = dirs[1];
  deleteTokenSetMock.mockReset();
  const configPath = getConfigPath();
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({
    profile: { name: "Test User", roles: ["Engineer"], skills: ["TypeScript"], timezone: "UTC" },
    groups: [{
      id: "g1", label: "Group 1",
      needs: {
        engagementProfiles: [{ id: "p1", label: "Hourly", types: ["contract"], minRate: 100, highRate: 100, rateUnit: "hour", maxHours: 20, maxHoursAtHighRate: 40 }],
        freshStageOnly: false, remoteOnly: false,
      },
    }],
    sources: [{ id: "exampleboard", enabled: true, settings: { note: "kept as is" } }],
  }));
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const name of ["GMAIL_OAUTH_CLIENT_ID", "GMAIL_OAUTH_CLIENT_SECRET", "IMAP_PASSWORD_WORK_MAIL"]) delete process.env[name];
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

// saveConfig() encrypts config.json on disk, so the stored document is read back the way the app reads it.
const configText = () => JSON.stringify(readRawConfig());
const sources = () => (readRawConfig() as { sources: { id: string; kind?: string; settings?: Record<string, unknown> }[] }).sources;

describe("mail setup actions", () => {
  it("adds several mailboxes, each its own source row, and leaves the other sources as they were", async () => {
    expect(await saveGmailClientAction(" client-id ", " client-secret-invented ")).toEqual({ ok: true, data: null });
    expect(await addMailboxAction({ kind: "gmail", id: "personal-gmail" })).toEqual({ ok: true, data: { sourceId: "personal-gmail" } });
    expect(await addMailboxAction({ kind: "gmail", id: "second-gmail" })).toMatchObject({ ok: true });
    expect(await addMailboxAction({ kind: "imap", id: "work-mail", host: "mail.example.test", user: "owner@mail.example.test", password: PASSWORD })).toMatchObject({ ok: true });

    expect(sources().map((s) => [s.id, s.kind])).toEqual([
      ["exampleboard", undefined], ["personal-gmail", "gmail-digest"], ["second-gmail", "gmail-digest"], ["work-mail", "imap-mailbox"],
    ]);
    expect(sources()[0]!.settings).toEqual({ note: "kept as is" });
    expect(sources()[3]!.settings).toEqual({ imapHost: "mail.example.test", imapPort: 993, imapUser: "owner@mail.example.test", imapPassword: "env:IMAP_PASSWORD_WORK_MAIL" });
  });

  it("keeps every secret out of config.json and out of what the action returns", async () => {
    await saveGmailClientAction("client-id", "client-secret-invented");
    const added = await addMailboxAction({ kind: "imap", id: "work-mail", host: "mail.example.test", user: "owner@mail.example.test", password: PASSWORD });
    expect(JSON.stringify(added)).not.toContain(PASSWORD);
    expect(configText()).not.toContain(PASSWORD);
    expect(configText()).not.toContain("client-secret-invented");
    expect(readEnvVar("IMAP_PASSWORD_WORK_MAIL")).toBe(PASSWORD);
    expect(readEnvVar("GMAIL_OAUTH_CLIENT_SECRET")).toBe("client-secret-invented");
  });

  it("refuses a name already in use, a Gmail mailbox before the client is saved, and an IMAP mailbox with no password", async () => {
    expect(await addMailboxAction({ kind: "gmail", id: "personal-gmail" })).toMatchObject({ ok: false, error: expect.stringMatching(/client ID and secret first/) });
    expect(await addMailboxAction({ kind: "imap", id: "exampleboard", host: "mail.example.test", user: "a@example.test", password: PASSWORD })).toMatchObject({ ok: false, error: expect.stringMatching(/already in use/) });
    expect(await addMailboxAction({ kind: "imap", id: "work-mail", host: "mail.example.test", user: "a@example.test" })).toMatchObject({ ok: false, error: expect.stringMatching(/app password/) });
    expect(sources()).toHaveLength(1);
  });

  it("replaces an IMAP mailbox's app password, and only for an IMAP mailbox", async () => {
    await addMailboxAction({ kind: "imap", id: "work-mail", host: "mail.example.test", user: "a@example.test", password: PASSWORD });
    expect(await setMailboxPasswordAction("work-mail", "second-invented-password")).toEqual({ ok: true, data: null });
    expect(readEnvVar("IMAP_PASSWORD_WORK_MAIL")).toBe("second-invented-password");
    expect(await setMailboxPasswordAction("exampleboard", "x")).toMatchObject({ ok: false, error: expect.stringMatching(/no mailbox named/) });
  });

  it("removes a mailbox's row and its two stored Google grants", async () => {
    await saveGmailClientAction("client-id", "client-secret-invented");
    await addMailboxAction({ kind: "gmail", id: "personal-gmail" });
    expect(await removeMailboxAction("personal-gmail")).toEqual({ ok: true, data: null });
    expect(deleteTokenSetMock.mock.calls.map(([provider, ...args]) => [provider.id, ...args])).toEqual([
      ["gmail-send", "personal-gmail", "local"],
      ["gmail", "personal-gmail", "local"],
    ]);
    expect(sources().map((s) => s.id)).toEqual(["exampleboard"]);
    expect(await removeMailboxAction("exampleboard")).toMatchObject({ ok: false });
  });

  describe("receipt filing (#295)", () => {
    const add = async () => {
      await saveGmailClientAction("client-id", "client-secret-invented");
      await addMailboxAction({ kind: "gmail", id: "personal-gmail" });
      await addMailboxAction({ kind: "imap", id: "work-mail", host: "mail.example.test", user: "owner@mail.example.test", password: PASSWORD });
    };
    const settingsOf = (id: string) => sources().find((s) => s.id === id)!.settings!;

    it("is off for a new mailbox, and turning it on writes only that mailbox's row", async () => {
      await add();
      expect(settingsOf("personal-gmail")).not.toHaveProperty("fileReceipts");
      expect(settingsOf("work-mail")).not.toHaveProperty("fileReceipts");

      expect(await saveReceiptFilingAction("work-mail", { enabled: true, dryRun: false, label: " Jobs/Receipts " })).toEqual({ ok: true, data: { reconnect: false } });
      expect(settingsOf("work-mail")).toMatchObject({ fileReceipts: true, receiptLabel: "Jobs/Receipts", imapPassword: "env:IMAP_PASSWORD_WORK_MAIL" });
      expect(settingsOf("work-mail")).not.toHaveProperty("fileReceiptsDryRun");
      expect(settingsOf("personal-gmail")).not.toHaveProperty("fileReceipts");
      expect(sources()[0]!.settings).toEqual({ note: "kept as is" });
      expect(configText()).not.toContain(PASSWORD);
    });

    it("tells a Gmail mailbox to reconnect only when mail would really move", async () => {
      await add();
      expect(await saveReceiptFilingAction("personal-gmail", { enabled: true, dryRun: true, label: "" })).toEqual({ ok: true, data: { reconnect: false } });
      expect(settingsOf("personal-gmail")).toMatchObject({ fileReceipts: true, fileReceiptsDryRun: true });
      expect(settingsOf("personal-gmail")).not.toHaveProperty("receiptLabel");
      expect(await saveReceiptFilingAction("personal-gmail", { enabled: true, dryRun: false, label: "" })).toEqual({ ok: true, data: { reconnect: true } });
      expect(await saveReceiptFilingAction("personal-gmail", { enabled: false, dryRun: false, label: "" })).toEqual({ ok: true, data: { reconnect: false } });
      expect(settingsOf("personal-gmail")).toEqual({ gmailClientId: "env:GMAIL_OAUTH_CLIENT_ID", gmailClientSecret: "env:GMAIL_OAUTH_CLIENT_SECRET" });
    });

    it("refuses a label that cannot be used, and a source that is not a mailbox", async () => {
      await add();
      expect(await saveReceiptFilingAction("work-mail", { enabled: true, dryRun: false, label: "Reçus" })).toMatchObject({ ok: false, error: expect.stringMatching(/plain ASCII/) });
      expect(await saveReceiptFilingAction("work-mail", { enabled: true, dryRun: false, label: "INBOX" })).toMatchObject({ ok: false });
      expect(await saveReceiptFilingAction("exampleboard", { enabled: true, dryRun: false, label: "" })).toMatchObject({ ok: false, error: expect.stringMatching(/no mailbox named/) });
      expect(settingsOf("work-mail")).not.toHaveProperty("fileReceipts");
    });

    it("refuses to undo a move that is not in the log or whose mailbox cannot be signed in to, and keeps the row", async () => {
      await add();
      delete process.env.IMAP_PASSWORD_WORK_MAIL;
      fs.rmSync(getEnvPath(), { force: true });
      expect(await undoMailMoveAction(4242)).toMatchObject({ ok: false, error: expect.stringMatching(/not in the log/) });
      recordMailMove({
        sourceId: "work-mail", label: "Application receipts", state: "moved", locator: "<invented-1@example.test>",
        candidate: { mailbox: "owner@mail.example.test", messageId: "imap-7-1", threadId: "thread-1", gigKey: "board:a", receivedAt: 0 },
      });
      const undone = await undoMailMoveAction(1);
      expect(undone).toMatchObject({ ok: false, error: expect.stringMatching(/no app password/) });
      expect(JSON.stringify(undone)).not.toContain(PASSWORD);
      expect(getMailMove(1)!.state).toBe("moved");
      closeDb();
    });
  });
});
