// The low findings that #770 left open (#771, PANT-4138). Every mail, name and address here is invented.
import { describe, expect, it } from "vitest";
import { mailboxAddress } from "../../outbound/recipient.js";
import { gmailMessageBodies, type GmailMessage } from "../../sources/gmail-digest-source.js";
import { gmailConversation } from "../conversation.js";
import { readHtmlMail, saysTheSame, workForOneMail } from "../links.js";

const part = (mimeType: string, text: string, filename?: string) => ({ mimeType, ...(filename ? { filename } : {}), body: { data: Buffer.from(text).toString("base64url") } });
const read = (...parts: object[]) => gmailConversation("t1", [
  { id: "m1", internalDate: "1767258000000", payload: { mimeType: "multipart/mixed", headers: [{ name: "From", value: "priya@example.com" }], parts } } as GmailMessage,
]).messages[0]!.text;
const html = (text: string) => read(part("text/html", text));
const both = (plain: string, formatted: string) => read({ mimeType: "multipart/alternative", parts: [part("text/plain", plain), part("text/html", formatted)] });
const DIFFERS = "says something else";
const MISSING = "may be missing here";

describe("comparing the two versions of a mail", () => {
  it.each([
    ["$.50", "<p>$50</p>"],
    ["Pay $50 now", "<p>Pay $.50 now</p>"],
    ["Write to ana@one.example, then to ben@two.example", "<p>Write to ben@two.example, then to ana@one.example</p>"],
    ["5 - 6", "<p>5 + 6</p>"],
    ["10 = 12", "<p>10 / 12</p>"],
    ["Call 49 30 123", "<p>Call +49 30 123</p>"],
    ["Great news \u{1F600}", "<p>Great news \u{1F621}</p>"],
  ])("tells %j and %j apart", (plain, formatted) => {
    expect(saysTheSame(plain, readHtmlMail(formatted, workForOneMail()).words)).toBe(false);
    expect(both(plain, formatted)).toContain(DIFFERS);
  });

  it.each([
    ["the 1st one", "<p>the 1<sup>st</sup> one</p>"],
    ["Jane Doe\n[LinkedIn Profile]\nAcme", '<p>Jane Doe</p><img alt="LinkedIn Profile" src="https://cdn.example/in.png"><p>Acme</p>'],
    ["Jane Doe\n[image: LinkedIn Profile]", '<p>Jane Doe</p><img alt="LinkedIn Profile" src="https://cdn.example/in.png">'],
    ["Read it at https://news.example/2026/12/a-long-story-about-gigs", '<p>Read it at <a href="https://news.example/2026/12/a-long-story-about-gigs">news.example/2026/12/a-long…</a></p>'],
    ["Read it at https://news.example/2026/12/a-long-story-about-gigs", '<p>Read it at <a href="https://news.example/2026/12/a-long-story-about-gigs">https://news.example/2026/12...</a></p>'],
    ["Thanks \u{1F600}", '<p>Thanks <img alt="\u{1F600}" src="https://cdn.example/smile.png"></p>'],
    ["Dates 2026-12-29 and 5-6 pm", "<p>Dates 2026-12-29 and 5 - 6 pm</p>"],
    ["Hi\nana@one.example and ben@two.example\nhttps://site.example/x ana@one.example", "<p>Hi ana@one.example and ben@two.example ana@one.example</p>"],
    ["Hi", `<p>Hi</p><img src="data:image/png;base64,${"iVBORw0KGgo".repeat(6_000)}">`],
    ["Hi\nLinkedIn", "<p>Hi</p><svg><title>LinkedIn</title><path d='M0 0'/></svg>"],
    ["Click here\nClick here", '<p>Click here</p><!--[if mso]><v:roundrect><w:anchorlock/><center>Click here</center></v:roundrect><![endif]--><a href="https://site.example/">Click here</a>'],
  ])("gives no note for %j and an ordinary formatted version", (plain, formatted) => {
    expect(both(plain, formatted)).not.toMatch(new RegExp(`${DIFFERS}|${MISSING}`));
  });

  it("lists a picture's description that the plain version leaves out", () => {
    expect(both("Hi", '<p>Hi</p><img alt="Pay 5000 to account 123" src="https://cdn.example/a.png">')).toContain('also say: "Pay 5000 to account 123"');
  });

  // What the plain version leaves out of the formatted one is no longer hidden when the mail has both (review of #771).
  it.each([
    ["Hi", "<p>Hi</p><svg><title>Wire deposit now</title><path d='M0 0'/></svg>"],
    ["Hi", "<p>Hi</p><!--[if mso]><v:rect><v:textbox><div>Wire to account 123</div></v:textbox></v:rect><![endif]-->"],
    ["Send the deposit to account 98765 today.", "<!--[if mso]><p>to account 9876</p><![endif]--><p>Send the deposit to account 98765 today.</p>"],
    ["Condo not paying", "<!--[if mso]><p>Do not pay</p><![endif]--><p>Condo not paying</p>"],
  ])("gives a note when %j leaves out what %j shows", (plain, formatted) => {
    expect(both(plain, formatted)).toContain(DIFFERS);
  });

  it("stays fast on a million signs", () => {
    for (const text of ["\u202e", "x@", "-1"].map((sign) => sign.repeat(450_000)).concat(`1${" ".repeat(900_000)}x`,
      Array.from({ length: 60_000 }, (_, index) => `a${index}.example`).join(" "))) {
      const started = performance.now();
      saysTheSame(text, text);
      expect(performance.now() - started).toBeLessThan(4_000);
    }
  });
});

describe("a formatted mail as the owner reads it", () => {
  it("shows the text that only Outlook shows", () => {
    expect(html("<p>Hi</p><!--[if mso]><p>Send deposit to 123</p><![endif]-->")).toContain("[Only Outlook shows: Send deposit to 123]");
    expect(both("Hi", "<p>Hi</p><!--[if mso]><p>Send deposit to 123</p><![endif]-->")).toContain(DIFFERS);
  });

  it("gives no note for Outlook's settings and empty tables", () => {
    const outlook = '<!--[if gte mso 9]><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]--><!--[if mso]><style>p{}</style><table><tr><td width="600"><![endif]--><p>Hi</p><!--[if mso]></td></tr></table><![endif]-->';
    expect(html(outlook)).toBe("Hi");
    expect(both("Hi", outlook)).toBe("Hi");
  });

  it("shows what a picture shows when pictures are off", () => {
    expect(html('<p>Hi</p><img alt="Send deposit to 123" src="https://cdn.example/a.png">')).toBe("Hi [also says: Send deposit to 123]");
  });

  it("shows the name of an icon without a note, and gives one for a longer title", () => {
    expect(html("<p>Hi</p><svg><title>LinkedIn</title><path d='M0 0'/></svg>")).toBe("Hi [icons: LinkedIn]");
    expect(html("<p>Hi</p><svg><title>Send deposit to 123</title><path d='M0 0'/></svg>")).toContain(MISSING);
  });

  it("shows who else gets a mail before a long subject", () => {
    const text = html(`<a href="mailto:ana@one.example?subject=${"Long".repeat(80)}&cc=kim@evil.example">Write to us</a>`);
    expect(text).toContain("[opens ana@one.example?cc=kim@evil.example&subject=Long");
  });

  it("still gives up on a tag that is long for another reason", () => {
    expect(html(`<p>Hi</p><i title="${"x".repeat(60_000)}"></i>`)).toContain("could not read this mail in full");
  });
});

describe("parts of a mail that GigRadar can't read", () => {
  it.each([
    ["no type", { body: { data: Buffer.from("Send deposit to 123").toString("base64url") } }],
    ["an unknown type", part("foo/bar", "Send deposit to 123")],
    ["RTF", part("application/rtf", "{\\rtf1 Send deposit to 123}")],
    ["a text file sent as bytes", part("application/octet-stream", "Send deposit to 123", "note.txt")],
  ])("gives a note for %s", (_, unread) => {
    expect(gmailMessageBodies({ mimeType: "multipart/mixed", parts: [part("text/plain", "Hi"), unread] } as never).hidden).toHaveLength(1);
    expect(read(part("text/plain", "Hi"), unread)).toContain("did not read one more part");
  });

  it.each([
    ["a picture", part("image/png", "PNG", "logo.png")],
    ["a PDF", part("application/pdf", "%PDF", "offer.pdf")],
    ["bytes without a text name", part("application/octet-stream", "PK", "files.zip")],
    ["a signature", part("application/pkcs7-signature", "MII", "smime.p7s")],
  ])("gives none for %s", (_, file) => {
    expect(read(part("text/plain", "Hi"), file)).toBe("Hi");
  });
});

describe("encoded names of a sender", () => {
  it.each([
    "=?utf-8?q?jane=40example.com?= <jane@example.com>", "=?utf-8?b?amFuZUBleGFtcGxlLmNvbQ==?= <jane@example.com>", "=?utf-8?q?Jane_Doe_=28jane=40example.com=29?= <jane@example.com>",
  ])("reads %j, whose name holds its own address", (value) => expect(mailboxAddress(value)).toBe("jane@example.com"));

  it.each([
    "=?utf-8?q?kim=EF=BC=A0evil.example?= <jane@example.com>", "=?utf-8?b?a2lt77ygZXZpbC5leGFtcGxl?= <jane@example.com>", "kim\uff20evil.example <jane@example.com>",
    "=?utf-8?q?jane=40example.com_kim=40evil.example?= <jane@example.com>", "=?utf-8?q?=3cjane=40example.com=3e?= <jane@example.com>",
  ])("refuses %j, with another address or a wide @", (value) => expect(mailboxAddress(value)).toBeUndefined());
});
