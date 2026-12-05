// readCalendarInvite() (#298): finds a mail's calendar invite, inline or as
// a Gmail attachment, and returns its text.
import { describe, expect, it, vi } from "vitest";
import type { GmailMessage } from "../../sources/gmail-digest-source.js";
import { readCalendarInvite } from "../gmail-sweep.js";

const ICS = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:abc@example.test\r\nDTSTART:20261210T153000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
const encoded = (text: string) => Buffer.from(text, "utf8").toString("base64url");

function message(payload: GmailMessage["payload"]): GmailMessage {
  return { id: "m1", threadId: "t1", internalDate: "1", payload } as GmailMessage;
}

describe("readCalendarInvite", () => {
  it("reads an inline text/calendar part nested in a multipart mail", async () => {
    const fetchAttachment = vi.fn();
    const text = await readCalendarInvite(message({
      mimeType: "multipart/mixed",
      parts: [
        { mimeType: "multipart/alternative", parts: [
          { mimeType: "text/plain", body: { data: encoded("See you then") } },
          { mimeType: "text/calendar; method=REQUEST", body: { data: encoded(ICS) } },
        ] },
      ],
    } as GmailMessage["payload"]), fetchAttachment);
    expect(text).toBe(ICS);
    expect(fetchAttachment).not.toHaveBeenCalled();
  });

  it("fetches an .ics attachment by its attachment id", async () => {
    const fetchAttachment = vi.fn(async () => ({ data: encoded(ICS) }));
    const text = await readCalendarInvite(message({
      mimeType: "multipart/mixed",
      parts: [
        { mimeType: "text/plain", body: { data: encoded("Invite attached") } },
        { mimeType: "application/octet-stream", filename: "invite.ics", body: { attachmentId: "att-9" } },
      ],
    } as GmailMessage["payload"]), fetchAttachment);
    expect(text).toBe(ICS);
    expect(fetchAttachment).toHaveBeenCalledWith("att-9");
  });

  it("returns nothing for a mail with no calendar part", async () => {
    const fetchAttachment = vi.fn();
    const text = await readCalendarInvite(message({
      mimeType: "multipart/mixed",
      parts: [
        { mimeType: "text/plain", body: { data: encoded("Hello") } },
        { mimeType: "application/pdf", filename: "offer.pdf", body: { attachmentId: "att-1" } },
      ],
    } as GmailMessage["payload"]), fetchAttachment);
    expect(text).toBeUndefined();
    expect(fetchAttachment).not.toHaveBeenCalled();
  });

  it("does not read an oversize part, or one that is not a calendar", async () => {
    const big = `BEGIN:VCALENDAR\r\n${"X".repeat(300_000)}`;
    expect(await readCalendarInvite(message({ mimeType: "text/calendar", body: { data: encoded(big) } } as GmailMessage["payload"]), vi.fn())).toBeUndefined();
    expect(await readCalendarInvite(message({ mimeType: "text/calendar", body: { data: encoded("not a calendar") } } as GmailMessage["payload"]), vi.fn())).toBeUndefined();
    expect(await readCalendarInvite(message({ mimeType: "text/plain", filename: "x.ics", body: { attachmentId: "a" } } as GmailMessage["payload"]), vi.fn(async () => ({})))).toBeUndefined();
  });
});
