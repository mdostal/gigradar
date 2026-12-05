// What /config/mail and the dashboard show about receipt filing (#295):
// the per-mailbox switch, the move log with its Undo, and the dashboard's
// line. Every mailbox and message here is invented.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import type { FiledReceipt } from "@/lib/inbox/receipt-filing";
import { FiledReceiptsNotice } from "../../mail-coverage-notice";
import { FiledReceiptsList, ReceiptFilingSettingsRow } from "../receipt-filing-client";

const move = (fields: Partial<FiledReceipt>): FiledReceipt => ({
  id: 1, sourceId: "personal-gmail", mailbox: "owner@example.test", messageId: "invented-message-1", label: "Application receipts",
  state: "moved", title: "Widget Engineer", company: "Example Labs", detail: null, at: "2026-11-02T00:00:00.000Z", ...fields,
});

describe("FiledReceiptsList", () => {
  it("lists every move with its message id and offers Undo only for a message that is filed", () => {
    const html = renderToStaticMarkup(createElement(FiledReceiptsList, { moves: [
      move({}),
      move({ id: 2, messageId: "invented-message-2", state: "would-move" }),
      move({ id: 3, messageId: "invented-message-3", state: "undone" }),
      move({ id: 4, messageId: "invented-message-4", state: "failed", detail: "The mailbox could not be reached." }),
    ] }));
    for (const id of ["invented-message-1", "invented-message-2", "invented-message-3", "invented-message-4"]) expect(html).toContain(id);
    expect(html).toContain("Widget Engineer, Example Labs");
    expect(html).toContain("Would file (dry run)");
    expect(html).toContain("Put back");
    expect(html).toContain("The mailbox could not be reached.");
    expect(html.match(/>Undo</g)).toHaveLength(1);
    expect(html).toMatch(/data-mail-move="1"[\s\S]*?>Undo<[\s\S]*data-mail-move="2"/);
  });

  it("says so when nothing has been filed", () => {
    expect(renderToStaticMarkup(createElement(FiledReceiptsList, { moves: [] }))).toContain("Nothing has been filed");
  });
});

describe("ReceiptFilingSettingsRow", () => {
  const row = (kind: string, settings: { enabled: boolean; dryRun: boolean; label: string }) =>
    renderToStaticMarkup(createElement(ReceiptFilingSettingsRow, { sourceId: "personal-gmail", kind, settings, onReconnect: () => undefined }));

  it("is unchecked for a mailbox that never turned it on, and hides the label and dry run until it is on", () => {
    const html = row("gmail-digest", { enabled: false, dryRun: false, label: "Application receipts" });
    expect(html).not.toMatch(/<input[^>]*checked/);
    expect(html).not.toContain("Dry run");
    expect(html).toContain("gmail.modify");
  });

  it("shows the label and the dry run switch once on, and speaks of a folder for IMAP", () => {
    const html = row("imap-mailbox", { enabled: true, dryRun: true, label: "Jobs/Receipts" });
    expect(html).toContain('value="Jobs/Receipts"');
    expect(html).toContain("Dry run: only list what would move");
    expect(html).toContain("Folder");
    expect(html).not.toContain("gmail.modify");
  });
});

describe("FiledReceiptsNotice", () => {
  it("links the dashboard to the log, and says nothing when no receipt is filed", () => {
    expect(renderToStaticMarkup(createElement(FiledReceiptsNotice, { moved: 0 }))).toBe("");
    const html = renderToStaticMarkup(createElement(FiledReceiptsNotice, { moved: 2 }));
    expect(html).toContain("2 application receipts are filed");
    expect(html).toContain('href="/config/mail#filed-receipts"');
  });
});
