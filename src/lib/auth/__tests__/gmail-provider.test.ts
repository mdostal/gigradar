// Which Gmail scopes a mailbox asks Google for (#295, #490).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CALENDAR_READONLY_SCOPE, GMAIL_COMPOSE_SCOPE, GMAIL_DEFAULT_SCOPES, GMAIL_MODIFY_SCOPE, GMAIL_PROVIDER, GMAIL_READONLY_SCOPE, GMAIL_SEND_SCOPE,
  gmailProviderFor, gmailScopesFor, missingGmailScopes, movesMail, scopeLabel,
} from "../oauth-providers/gmail.js";
import { buildAuthorizationUrl } from "../oauth2.js";

const source = (settings: Record<string, unknown>) => ({ id: "invented-gmail", enabled: true, settings });
const DEFAULT = `${GMAIL_READONLY_SCOPE} ${GMAIL_COMPOSE_SCOPE} ${CALENDAR_READONLY_SCOPE}`;

describe("gmailProviderFor", () => {
  beforeEach(() => vi.stubEnv("PORT", "41234")); // the port the dashboard would be listening on
  afterEach(() => vi.unstubAllEnvs());

  it("asks for read, drafts and calendar unless the mailbox files receipts for real", () => {
    expect(GMAIL_PROVIDER.scope).toBe(DEFAULT);
    expect(gmailProviderFor(undefined)).toBe(GMAIL_PROVIDER);
    expect(gmailProviderFor(source({}))).toBe(GMAIL_PROVIDER);
    expect(gmailProviderFor(source({ fileReceipts: "true" }))).toBe(GMAIL_PROVIDER);
    expect(gmailProviderFor(source({ fileReceipts: true, fileReceiptsDryRun: true }))).toBe(GMAIL_PROVIDER);
    expect(movesMail(source({ fileReceipts: true }))).toBe(true);
    expect(gmailProviderFor(source({ fileReceipts: true }))).toEqual({ ...GMAIL_PROVIDER, scope: `${DEFAULT} ${GMAIL_MODIFY_SCOPE}` });
  });

  it("puts those scopes, and no other, in the authorization URL", () => {
    const scopeOf = (settings: Record<string, unknown>) =>
      new URL(buildAuthorizationUrl(gmailProviderFor(source(settings)), "invented-gmail", "invented-client-id").url).searchParams.get("scope");
    expect(scopeOf({})).toBe(DEFAULT);
    expect(scopeOf({ fileReceipts: true })).toBe(`${DEFAULT} ${GMAIL_MODIFY_SCOPE}`);
  });

  it("never asks for gmail.send on the shared grant", () => {
    for (const settings of [{}, { fileReceipts: true }, { fileReceipts: true, fileReceiptsDryRun: true }]) {
      expect(gmailScopesFor(source(settings))).not.toContain(GMAIL_SEND_SCOPE);
    }
    expect(GMAIL_DEFAULT_SCOPES).not.toContain(GMAIL_SEND_SCOPE);
  });
});

describe("missingGmailScopes", () => {
  it("names what a read-only grant from before #490 lacks", () => {
    expect(missingGmailScopes(source({}), GMAIL_READONLY_SCOPE)).toEqual([GMAIL_COMPOSE_SCOPE, CALENDAR_READONLY_SCOPE]);
    expect(missingGmailScopes(source({}), DEFAULT)).toEqual([]);
    expect(missingGmailScopes(source({}), undefined)).toEqual([...GMAIL_DEFAULT_SCOPES]);
  });

  it("counts gmail.modify as covering reading, and asks for it only when filing is on", () => {
    expect(missingGmailScopes(source({ fileReceipts: true }), GMAIL_MODIFY_SCOPE)).toEqual([GMAIL_COMPOSE_SCOPE, CALENDAR_READONLY_SCOPE]);
    expect(missingGmailScopes(source({ fileReceipts: true }), DEFAULT)).toEqual([GMAIL_MODIFY_SCOPE]);
    expect(missingGmailScopes(source({}), `${DEFAULT} ${GMAIL_MODIFY_SCOPE}`)).toEqual([]);
  });

  it("labels scopes for the health rows", () => {
    expect(scopeLabel(GMAIL_COMPOSE_SCOPE)).toBe("Drafts");
    expect(scopeLabel("https://www.googleapis.com/auth/userinfo.email")).toBe("userinfo.email");
  });
});
