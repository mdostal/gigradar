// The raw-message reader behind the IMAP sweep (#294). All mail here is invented.
import { describe, expect, it } from "vitest";
import { parseMail } from "../mime.js";

const crlf = (lines: string[]) => Buffer.from(lines.join("\r\n"), "latin1");

describe("parseMail", () => {
  it("reads headers, folded lines and encoded words", () => {
    const mail = parseMail(crlf([
      "From: =?UTF-8?B?SmFuYSBOb3bDoWs=?= <jana@careers.example.test>",
      "To: owner@example.test",
      "Subject: =?utf-8?Q?Your_application_=E2=80=93?=",
      " =?utf-8?Q?_next_steps?=",
      "Message-ID: <m2@example.test>",
      "References: <m0@example.test>",
      "\t<m1@example.test>",
      "In-Reply-To: <m1@example.test>",
      "Date: Tue, 03 Mar 2026 10:00:00 +0000",
      "",
      "Hello there.",
    ]));
    expect(mail.from).toBe("Jana Novák <jana@careers.example.test>");
    expect(mail.subject).toBe("Your application – next steps");
    expect(mail.messageId).toBe("<m2@example.test>");
    expect(mail.references).toEqual(["<m0@example.test>", "<m1@example.test>"]);
    expect(mail.date).toBe(Date.parse("2026-03-03T10:00:00Z"));
    expect(mail.text).toBe("Hello there.");
    expect(mail.html).toBeUndefined();
  });

  it("walks nested multipart mail and decodes each part's transfer encoding and charset", () => {
    const mail = parseMail(crlf([
      "Subject: Interview",
      'Content-Type: multipart/mixed; boundary="outer"',
      "",
      "preamble",
      "--outer",
      'Content-Type: multipart/alternative; boundary="in.ner"',
      "",
      "--in.ner",
      "Content-Type: text/plain; charset=iso-8859-1",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "Caf=E9 at noon, see you=",
      " there.",
      "--in.ner",
      'Content-Type: text/html; charset="utf-8"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("<p>Café at noon</p>", "utf8").toString("base64"),
      "--in.ner--",
      "--outer",
      "Content-Type: text/plain",
      'Content-Disposition: attachment; filename="notes.txt"',
      "",
      "an attached file, not the body",
      "--outer",
      'Content-Type: application/octet-stream; name="invite.ics"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("BEGIN:VCALENDAR\r\nEND:VCALENDAR", "utf8").toString("base64"),
      "--outer--",
      "",
    ]));
    expect(mail.text).toBe("Café at noon, see you there.");
    expect(mail.html).toBe("<p>Café at noon</p>");
    expect(mail.calendar).toBe("BEGIN:VCALENDAR\r\nEND:VCALENDAR");
  });

  it("copes with a message cut off mid-part and with an unknown charset", () => {
    const mail = parseMail(crlf([
      'Content-Type: multipart/alternative; boundary="b"',
      "",
      "--b",
      "Content-Type: text/plain; charset=x-not-a-charset",
      "",
      "cut off he",
    ]));
    expect(mail.text).toBe("cut off he");
    expect(parseMail(Buffer.from("")).text).toBe("");
  });
});
