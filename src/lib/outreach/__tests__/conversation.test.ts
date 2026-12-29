import { describe, expect, it } from "vitest";
import type { GmailMessage } from "../../sources/gmail-digest-source.js";
import { gmailConversation } from "../conversation.js";

const part = (mimeType: string, text: string) => ({ mimeType, body: { data: Buffer.from(text).toString("base64url") } });
/** What the owner reads of a mail with these parts. */
const read = (...parts: ReturnType<typeof part>[]) => gmailConversation("t1", [
  { id: "m1", internalDate: "1767258000000", payload: { mimeType: "multipart/alternative", headers: [{ name: "From", value: "priya@example.com" }], parts } } as GmailMessage,
]).messages[0]!.text;
const html = (text: string) => read(part("text/html", text));

describe("a mail as the owner reads it", () => {
  it("shows where a link really goes when its label says something else", () => {
    expect(html('<p>Hi</p><p>See <a href="https://evil.example/login?a=1&amp;b=2">https://example.com</a> now</p>')).toBe("Hi See https://example.com [opens https://evil.example/login?a=1&b=2] now");
    expect(html("<a href='https://evil.example'>the menu</a>")).toContain("the menu [opens https://evil.example/]");
    expect(html('<a title=">" href=https://evil.example>x</a>')).toContain("[opens https://evil.example/]");
    expect(html('<a href="&#104;ttps://evil.example">x</a>')).toContain("[opens https://evil.example/]");
    expect(html('<a href="https://example.com@evil.example/x">example.com</a>')).toContain("[opens https://evil.example/x]");
    expect(html('<a href="mailto:priya@evil.example">priya@example.com</a>')).toContain("[opens priya@evil.example]");
  });

  it("leaves a link alone that shows its own address, and hides scripts and styles", () => {
    expect(html('<style>p{}</style><a href="https://example.com/">example.com</a> <a href="mailto:p@example.com">p@example.com</a><script>x()</script> <a href="#top">Up</a>')).toBe("example.com p@example.com Up");
  });

  it("cuts a long address after the site", () => {
    const text = html(`<a href="https://evil.example/${"x".repeat(900)}">menu</a>`);
    expect(text).toContain("[opens https://evil.example/xxx");
    expect(text.length).toBeLessThan(260);
  });

  it("says when the two versions of a mail differ", () => {
    const same = "Hi Alice,\n\nsee *our* menu <https://example.com/m> – today";
    expect(read(part("text/plain", same), part("text/html", '<p>Hi Alice,</p>see <b>our</b> <a href="https://example.com/m">menu</a> &#8211; today'))).toBe(same);
    const other = read(part("text/plain", "All good."), part("text/html", "<p>Please pay 500 first.</p>"));
    expect(other).toMatch(/^\[GigRadar: The formatted version of this mail says something else.*\]\nAll good\.$/);
    const link = read(part("text/plain", "See example.com"), part("text/html", 'See <a href="https://evil.example/">example.com</a>'));
    expect(link).toBe('[GigRadar: In the formatted version, the link "example.com" opens https://evil.example/]\nSee example.com');
  });

  it("takes plain mail as it is, and copes with broken or very deep HTML", () => {
    expect(read(part("text/plain", "Hi <b> & co"))).toBe("Hi <b> & co");
    expect(html("<a href='https://evil.example' x=\"<p>Hi")).toEqual(expect.any(String));
    const started = performance.now();
    expect(html(`${"<div>".repeat(50_000)}Hi`)).toContain("Hi");
    expect(html("<a '".repeat(100_000))).toEqual(expect.any(String));
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
