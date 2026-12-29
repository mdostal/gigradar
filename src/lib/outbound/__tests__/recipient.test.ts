import { describe, expect, it } from "vitest";
import { mailboxAddress } from "../recipient.js";

describe("the one address of a recipient", () => {
  it.each([
    "jane@example.com", " Jane@Example.com ", "<jane@example.com>", "Jane Doe <jane@example.com>", '"Doe, Jane" <jane@example.com>', '"Doe; Jane: \\"JD\\" <x>" <jane@example.com>',
    '"kim@example.com" <jane@example.com>', "jane@example.com <jane@example.com>", "'jane@example.com' <Jane@example.com>", "Jane @ Acme (Berlin, \\) office) < jane@example.com >",
    "jane@example.com (Jane Doe)", "(kim@example.com) jane@example.com", "Jane <jane@example.com> (work (home))", "J\u00f6rg \u6771\u4eac <jane@example.com>",
    "=?UTF-8?Q?Doe=2C_Jane?= <jane@example.com>", '"Doe,\r\n Jane"\r\n\t<jane@example.com>', "Dr. J. O'Doe [Acme] <jane@example.com>",
    "=?utf-8?b?SmFuZQ==?=\r\n =?iso-8859-1*en?q?_D=F6e?= <jane@example.com>", "Jane <jane@example.com> (=?utf-8?q?Acme?=)",
  ])("reads %j", (value) => expect(mailboxAddress(value)).toBe("jane@example.com"));

  it.each(["jane+jobs@mail.example.com", "o'doe_{x}@example.co.uk", "jane@xn--mnchen-3ya.xn--p1ai"])("keeps %s", (value) => expect(mailboxAddress(value)).toBe(value));

  it.each([
    "", "Jane", "Jane Doe <>", "jane@", "@example.com", "jane@localhost", "jane@example",
    // Two of them, in every way we could think of.
    "<kim@example.com> <jane@example.com>", "Kim <kim@example.com> <jane@example.com>", "<kim@example.com>jane@example.com", "<jane@example.com> kim@example.com", "kim@example.com jane@example.com",
    "kim@example.com <jane@example.com>", "Kim kim@example.com, <jane@example.com>", "kim@example.com,jane@example.com", "kim@example.com; jane@example.com", "jane@example.com,", "Doe, Jane <jane@example.com>",
    "<<jane@example.com>>", "<kim@example.com<jane@example.com>>", "<kim@example.com,jane@example.com>", "<kim@example.com jane@example.com>", "kim@example.com@example.com",
    '"Kim" <kim@example.com> "Jane" <jane@example.com>', '"a\\" <kim@example.com>, "b" <jane@example.com>', "(a) <kim@example.com> (b) <jane@example.com>",
    // Groups and routes.
    "Team: jane@example.com;", "Team: kim@example.com, jane@example.com;", "undisclosed-recipients:;", "<@relay.example,@b.example:jane@example.com>", "mailto:jane@example.com",
    // Quotes, comments and escapes that another program could end elsewhere.
    '"Jane <jane@example.com>', 'Jane" <jane@example.com>', '"Jane <jane@example.com>"', "Jane (Acme <jane@example.com>", "Jane) (<jane@example.com>", "Jane ) <jane@example.com>", "Jane \\<kim@example.com\\> <jane@example.com>", '"Jane\\',
    '"kim@example.com"@example.com', '<"jane doe"@example.com>', "jane(x)@example.com", "jane@exam(x)ple.com", "jane@example.com(x)jane", '"Jane"jane@example.com',
    // Line breaks and other control signs.
    "jane@example.com\r\nBcc: kim@example.com", "jane@example.com\nBcc: kim@example.com", "jane@example.com\r\n Bcc: kim@example.com", "Jane\rBcc: kim@example.com <jane@example.com>", "jane@example.com\0", "jane\u0085@example.com",
    // Encoded words that a mail program decodes into another address (PANT-4066).
    "=?utf-8?q?scam=40evil.example=3e=20?=x@good.example", "<=?utf-8?q?scam=40evil.example?=@good.example>", "Jane <=?utf-8?b?c2NhbUBldmlsLmV4YW1wbGU=?=@good.example>",
    "x@=?utf-8?q?evil.example?=", "=?utf-8?q?=3cscam=40evil.example=3e?= <jane@example.com>", "=?utf-8?b?PHNjYW1AZXZpbC5leGFtcGxlPg==?= <jane@example.com>",
    // Letters that only look right.
    "j\u0430ne@example.com", "jane@ex\u0430mple.com", "jane\uff20example.com", "Jane \uff1cjane@example.com\uff1e", "jane\u200b@example.com",
    // Encoded words (#768). A mail program can read another address in them.
    "=?utf-8?q?kim=40evil.example=3e=20?=x@example.com", "=?utf-8?q?kim=40evil.example=2c?=@example.com", "Jane <=?utf-8?b?a2ltQGV2aWwuZXhhbXBsZQ==?=@example.com>", "=?x@example.com", "jane=?utf-8?q?x?=@example.com",
    "=?utf-8?q?kim=40evil.example?= <jane@example.com>", "=?UTF-8?B?a2ltQGV2aWwuZXhhbXBsZQ==?= <jane@example.com>", '"=?utf-8?q?kim=40evil.example?=" <jane@example.com>', "jane@example.com (=?utf-8?q?kim=40evil.example?=)",
    "=?utf-8?q?kim?= =?utf-8?q?=40evil.example?= <jane@example.com>", "=?utf-8?q?kim=40evil.example=2C?= Jane <jane@example.com>", "=?utf-16le?b?awBpAG0AQABlAHYAaQBsAC4AZQB4AGEAbQBwAGwAZQA=?= <jane@example.com>",
    "=?utf-7?q?kim+AEA-evil.example?= <jane@example.com>", "=?utf-8?q?kim_=40_evil.example=2C?= <jane@example.com>", "<(=?utf-8?q?kim=40evil.example=2c?=)jane@example.com>",
  ])("refuses %j", (value) => expect(mailboxAddress(value)).toBeUndefined());

  it("stays fast on long input", () => {
    const started = performance.now();
    for (const unit of ["(", '"', "<", "a@b ", "\\", "a@b.", "\r\n ", "=?", "=?a?q?", "=?utf-8?q?a=40b?= "]) mailboxAddress(unit.repeat(200_000));
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
