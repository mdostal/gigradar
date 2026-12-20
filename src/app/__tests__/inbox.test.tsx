import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StoredInboxThread } from "@/lib/store/unified-inbox";
import { Queue } from "../inbox/queue";

const now = Date.parse("2026-01-10T10:00:00Z");
const day = 86400000;
function thread(id: number, fields: Partial<StoredInboxThread> = {}): StoredInboxThread {
  const sentAt = new Date(now - day - 1).toISOString();
  return {
    id, accountId: "fixture", source: "email", externalThreadId: String(id), sender: "Sender " + id,
    unread: true, triage: "needs-action", category: "direct-message", notifications: [],
    deepLink: "", urgency: "normal", lastMessageAt: sentAt,
    messages: [{ externalMessageId: "a", direction: "inbound", sender: "Recruiter", sentAt }],
    ...fields,
  };
}
function render(threads: StoredInboxThread[], filters = {}) {
  return renderToStaticMarkup(<Queue threads={threads} filters={filters} now={now} context={() => null} />);
}

describe("Inbox queue", () => {
  it("orders categories, preserving store order for the two informational types", () => {
    const html = render([
      thread(1, { category: "fyi" }), thread(2, { category: "status-update" }),
      thread(3, { category: "board-listing" }), thread(4, { category: "project-invite" }),
      thread(5), thread(6, { category: "interview-scheduling" }),
    ]);
    expect(html.match(/Sender \d/g)).toEqual([6, 5, 4, 3, 1, 2].map(id => "Sender " + id));
  });

  it("combines source, category and unread without hiding the other filter choices", () => {
    const html = render([thread(1), thread(2, { source: "btg" }), thread(3, { source: "btg", unread: false }),
      thread(4, { source: "btg", category: "project-invite" })],
    { source: "btg", category: "direct-message", status: "unread" });
    expect(html.match(/Sender \d/g)).toEqual(["Sender 2"]);
    expect(html).toContain("Email");
    expect(html).toContain("Snoozed");
    expect(render([thread(1)], { status: "done" })).toContain("No matches");
  });

  it("flags only actionable incoming messages strictly older than a day", () => {
    const inbound = thread(1).messages[0]!;
    expect(render([thread(1)])).toContain("Unanswered over 24h");
    expect(render([
      thread(2, { messages: [{ ...inbound, sentAt: new Date(now - day).toISOString() }] }),
      thread(3, { messages: [inbound, { ...inbound, direction: "outbound" }] }),
      thread(4, { triage: "done" }), thread(5, { triage: "snoozed" }), thread(6, { category: "fyi" }),
    ])).not.toContain("Unanswered");
  });
});
