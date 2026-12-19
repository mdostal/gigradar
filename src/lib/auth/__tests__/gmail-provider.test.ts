// Which Gmail scope a mailbox asks Google for (#295).
import { describe, expect, it } from "vitest";
import { GMAIL_MODIFY_SCOPE, GMAIL_PROVIDER, gmailProviderFor, movesMail } from "../oauth-providers/gmail.js";
import { buildAuthorizationUrl } from "../oauth2.js";

const source = (settings: Record<string, unknown>) => ({ id: "invented-gmail", enabled: true, settings });

describe("gmailProviderFor", () => {
  it("stays read-only unless the mailbox files receipts for real", () => {
    expect(GMAIL_PROVIDER.scope).toBe("https://www.googleapis.com/auth/gmail.readonly");
    expect(gmailProviderFor(undefined)).toBe(GMAIL_PROVIDER);
    expect(gmailProviderFor(source({}))).toBe(GMAIL_PROVIDER);
    expect(gmailProviderFor(source({ fileReceipts: "true" }))).toBe(GMAIL_PROVIDER);
    expect(gmailProviderFor(source({ fileReceipts: true, fileReceiptsDryRun: true }))).toBe(GMAIL_PROVIDER);
    expect(movesMail(source({ fileReceipts: true }))).toBe(true);
    expect(gmailProviderFor(source({ fileReceipts: true }))).toEqual({ ...GMAIL_PROVIDER, scope: GMAIL_MODIFY_SCOPE });
  });

  it("puts that scope, and no other, in the authorization URL", () => {
    const scopeOf = (settings: Record<string, unknown>) =>
      new URL(buildAuthorizationUrl(gmailProviderFor(source(settings)), "invented-gmail", "invented-client-id").url).searchParams.get("scope");
    expect(scopeOf({})).toBe("https://www.googleapis.com/auth/gmail.readonly");
    expect(scopeOf({ fileReceipts: true })).toBe("https://www.googleapis.com/auth/gmail.modify");
  });
});
