import { describe, expect, it } from "vitest";

import type { SourceConfig } from "../../src/lib/types.js";
import { parseLaunchArgs, pickGmailMailbox } from "../google-workspace-mcp.js";

const gmail = (id: string, settings: Record<string, unknown> = {}): SourceConfig =>
  ({ id, enabled: true, kind: "gmail-digest", settings: { gmailClientId: "env:GMAIL_OAUTH_CLIENT_ID", gmailClientSecret: "env:GMAIL_OAUTH_CLIENT_SECRET", ...settings } }) as SourceConfig;

describe("google-workspace-mcp script (#490)", () => {
  it("parses its options", () => {
    expect(parseLaunchArgs([])).toEqual({ seed: true, dryRun: false });
    expect(parseLaunchArgs(["--source", "work", "--email", "me@example.test", "--no-seed", "--dry-run"])).toEqual({
      source: "work", email: "me@example.test", seed: false, dryRun: true,
    });
    expect(() => parseLaunchArgs(["--send"])).toThrow(/unknown option/);
    expect(() => parseLaunchArgs(["--source"])).toThrow(/needs a value/);
    expect(() => parseLaunchArgs(["--email", "--no-seed"])).toThrow(/needs a value/);
  });

  it("picks the named or only Gmail mailbox, skipping digest readers", () => {
    const reader = gmail("reader", { digestMailboxId: "other" });
    expect(pickGmailMailbox([gmail("home"), reader]).id).toBe("home");
    expect(pickGmailMailbox([gmail("home"), gmail("work")], "work").id).toBe("work");
    expect(() => pickGmailMailbox([gmail("home"), gmail("work")])).toThrow(/--source/);
    expect(() => pickGmailMailbox([reader])).toThrow(/no Gmail mailbox/);
    expect(() => pickGmailMailbox([gmail("home")], "nope")).toThrow(/no Gmail mailbox named "nope"/);
  });
});
