// What Settings > Gmail shows about each mailbox's Google grant (#490): the
// granted scope names, and Re-grant in place of Reconnect when scopes are
// missing. Every mailbox here is invented.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("../actions", () => ({ disconnectGmailSendAction: vi.fn(), startGmailOAuthAction: vi.fn(), startGmailSendOAuthAction: vi.fn() }));
vi.mock("../mail-actions", () => ({
  addMailboxAction: vi.fn(), removeMailboxAction: vi.fn(), saveGmailClientAction: vi.fn(), saveSchedulingPolicyAction: vi.fn(),
  setMailboxPasswordAction: vi.fn(), verifyMailboxAction: vi.fn(),
}));

import { CALENDAR_READONLY_SCOPE, GMAIL_COMPOSE_SCOPE, GMAIL_READONLY_SCOPE } from "@/lib/auth/oauth-providers/gmail";
import type { MailboxStatus } from "@/lib/inbox/mailboxes";
import { MailClient, type MailSetup } from "../mail-client";

const box = (sourceId: string, fields: Partial<MailboxStatus> = {}): MailboxStatus => ({
  sourceId, kind: "gmail-digest", enabled: true, address: `${sourceId}@example.test`, state: "connected", lastRun: null, lastOkAt: null, ...fields,
});

const render = (mailboxes: MailboxStatus[], grants: MailSetup["grants"]) =>
  renderToStaticMarkup(createElement(MailClient, { setup: {
    coverage: { mailboxes, connected: mailboxes.length, applications: 0, outcomesUnread: false, unreadAddresses: [] },
    redirectUri: "http://127.0.0.1:3000/api/oauth/gmail/callback", port: "3000", gmailClientSaved: true,
    filing: { mailboxes: {}, moves: [], moved: 0 }, grants,
  } }));

describe("MailClient grants (#490)", () => {
  it("lists granted scopes by name and offers Re-grant instead of Reconnect when some are missing", () => {
    const html = render([box("old-box")], { "old-box": { granted: [GMAIL_READONLY_SCOPE], missing: [GMAIL_COMPOSE_SCOPE, CALENDAR_READONLY_SCOPE], sendGranted: false } });
    expect(html).toContain("Granted: Read mail");
    expect(html).toContain("missing Drafts, Read calendar");
    expect(html).toContain("Re-grant: add Drafts, Read calendar");
    expect(html).not.toContain("Reconnect to Google");
  });

  it("shows a full grant and the separate send grant, with plain Reconnect", () => {
    const html = render([box("full-box")], { "full-box": { granted: [GMAIL_READONLY_SCOPE, GMAIL_COMPOSE_SCOPE, CALENDAR_READONLY_SCOPE], missing: [], sendGranted: true } });
    expect(html).toContain("Granted: Read mail · Drafts · Read calendar · separate scheduling-send grant");
    expect(html).toContain("Reconnect to Google");
    expect(html).not.toContain("Re-grant");
  });

  it("offers no Re-grant to a mailbox that was never connected or is IMAP", () => {
    const html = render(
      [box("new-box", { state: "not-checked" }), box("work-mail", { kind: "imap-mailbox" })],
      { "new-box": { granted: [], missing: [], sendGranted: false } },
    );
    expect(html).toContain("Granted: nothing yet");
    expect(html).toContain("Connect to Google");
    expect(html).not.toContain("Re-grant");
  });
});
