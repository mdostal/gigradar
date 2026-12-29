// Mail in a person's history whose text is not all there (#768). Everyone here is invented.
import { describe, expect, it } from "vitest";
import type { GmailMessage } from "../../sources/gmail-digest-source.js";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import type { Config } from "../../types.js";
import { assessReply, historyNote } from "../history.js";
import { readPersonHistory } from "../history-read.js";

const temp = useTempDb("history-parts");
const part = (mimeType: string, text: string) => ({ mimeType, body: { data: Buffer.from(text).toString("base64url") } });
const attachedMail = { mimeType: "message/rfc822", parts: [part("text/plain", "Please stop writing to me")] };

async function historyOf(parts: object[], labelIds: string[] = []) {
  const mail = { id: "m1", labelIds, internalDate: "1767258000000", payload: { mimeType: "multipart/mixed", headers: [{ name: "From", value: "priya@example.com" }], parts } } as GmailMessage;
  const config = { sources: [{ id: "gmail-main", kind: "gmail-digest", enabled: true }] } as unknown as Config;
  const history = await readPersonHistory(config, { to: ["priya@example.com"] }, { db: temp.db(), readGmail: async () => ({ account: "alice@example.com", messages: [mail] }) });
  return { history, assessment: assessReply(history) };
}

describe("a mail in the history with parts that are not shown", () => {
  it.each([
    ["only an attached mail", [attachedMail]],
    ["an attached mail below a text", [part("text/plain", "See below"), attachedMail]],
    ["an attached text", [part("text/plain", "See below"), { ...part("text/plain", "Please stop"), filename: "note.txt" }]],
    ["a text that comes separately", [{ mimeType: "text/plain", body: { attachmentId: "a1" } }]],
    ["a formatted version that says something else", [part("text/plain", "Hi"), part("text/html", "<p>Please stop writing to me</p>")]],
    ["only an invitation", [part("text/calendar", "BEGIN:VCALENDAR")]],
  ])("is not complete with %s", async (_, parts) => {
    const { history, assessment } = await historyOf(parts);
    expect(history.messages[0]!.text).toMatch(/^\[GigRadar: .*Open the thread to read it\.\]/);
    expect(history.complete).toBe(false);
    expect(assessment).toMatchObject({ verdict: "reply", status: "incomplete", reasons: [expect.stringContaining("priya@example.com")] });
    expect(historyNote(history, assessment)).toContain("INCOMPLETE, not ready: part of a mail could not be read.");
  });

  it("names the description of a picture that the text lacks", async () => {
    const picture = part("text/html", '<p>Hi</p><img alt="Please stop writing">');
    for (const parts of [[part("text/plain", "Hi"), picture], [picture]]) {
      const { history } = await historyOf(parts);
      expect(history.messages[0]!.text).toBe('[GigRadar: In the formatted version, pictures, fields or hints also say: "Please stop writing"]\nHi');
      expect(history.complete).toBe(true);
    }
  });

  it("stays complete when the mail has its text and an invitation or a version for AMP", async () => {
    const { history, assessment } = await historyOf([part("text/plain", "See you then"), part("text/html", "<p>See <b>you</b> then</p>"), part("text/calendar", "BEGIN:VCALENDAR"), part("text/x-amp-html", "<p>See you then</p>")]);
    expect(history.messages[0]!.text).toContain("See you then");
    expect(assessment.status).toBe("ready");
  });

  it("reads all of a formatted mail, and takes a separate invitation or a contact card for complete", async () => {
    const { history } = await historyOf([part("text/html", "<p>Offer <5 Please stop writing to me</p>")]);
    expect(history.messages[0]!.text).toContain("Please stop writing to me");
    const files = [{ mimeType: "text/calendar", filename: "invite.ics", body: { attachmentId: "a1" } }, { ...part("text/vcard", "BEGIN:VCARD"), filename: "kim.vcf" }];
    expect((await historyOf([part("text/plain", "See you then"), ...files])).history.complete).toBe(true);
    expect((await historyOf([part("text/html", "<p>Hi</p><!-- Please stop")])).history.complete).toBe(false);
  });

  it("reads each formatted part by itself, and leaves an unsent draft out of it", async () => {
    const { history } = await historyOf([part("text/html", '<p>Hi</p><p title="'), part("text/html", "<p>Please stop</p>")]);
    expect(history.messages[0]!.text).toContain("Please stop");
    expect(history.complete).toBe(false); // The first part ends in an open tag.
    expect((await historyOf([attachedMail], ["DRAFT"])).history.complete).toBe(true);
  });
});
