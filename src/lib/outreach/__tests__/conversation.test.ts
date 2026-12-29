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

  it("never cuts the site of a long address", () => {
    const host = `good.example.${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.evil.example`;
    expect(html(`<a href="https://${host}/">menu</a>`)).toContain(`[opens https://${host}/]`);
    expect(html(`<a href="https://${host}/${"x".repeat(900)}">menu</a>`)).toMatch(/\[opens https:\/\/good\.example\.a+\.b+\.c+\.evil\.example\/x+…\]/);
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

  const both = (plain: string, formatted: string) => read(part("text/plain", plain), part("text/html", formatted));
  const opens = (address: string, label = '"menu"') => `[GigRadar: In the formatted version, the link ${label} opens ${address}]`;

  it("lists every link of the formatted version that is not in the text", () => {
    expect(both("menu https://example.com/m", '<a href="https://evil.example/m">menu</a> https://example.com/m')).toBe(`${opens("https://evil.example/m")}\nmenu https://example.com/m`);
    const many = Array.from({ length: 30 }, (_, n) => `<a href="https://site${n}.example/">menu</a>`).join(" ");
    const text = both("menu", many);
    for (let n = 0; n < 30; n++) expect(text).toContain(opens(`https://site${n}.example/`));
  });

  it.each([
    ["a longer address in the text", "https://example.com.evil.example/", "https://example.com"],
    ["another site inside a query", "https://example.com/?to=https://evil.example/", "https://evil.example/"],
    ["other capitals in the path", "https://short.example/abc", "https://short.example/ABC"],
    ["a name in front of the site", "https://example.com@evil.example/", "https://evil.example/"],
    ["another port", "https://example.com/", "https://example.com:8443/"],
    ["look-alike letters", "https://ex\u0430mple.com/", "https://xn--exmple-4nf.com/"],
  ])("does not take %s for the same address", (_, plain, href) => {
    expect(both(`menu ${plain}`, `<a href="${href}">menu</a>`)).toContain("the link \"menu\" opens");
  });

  it.each([
    "https://Example.com/m", "http://example.com/m/", "(https://example.com/m).", "<https://example.com/m>", "example.com/m,", "[https://example.com/m]", "*https://example.com/m*",
  ])("knows the same address in the text as %s", (plain) => {
    expect(both(`menu ${plain}`, '<a href="https://example.com/m">menu</a>')).not.toContain("opens");
  });

  it.each([
    ["a form", '<form action="https://evil.example/f"><input type="submit" value="menu"></form>'],
    ["a button", '<form><button formaction="https://evil.example/f">menu</button></form>'],
    ["a drawing", '<svg><a xlink:href="https://evil.example/f">menu</a></svg>'],
    ["an image map", '<img usemap="#m"><map name="m"><area href="https://evil.example/f"></map>menu'],
    ["a base address", '<base href="https://evil.example/"><a href="f">menu</a>'],
    ["a comment that a browser ends early", '<!--><a href="https://evil.example/f">menu</a>-->'],
    ["a comment for Outlook", '<!--[if mso]><a href="https://evil.example/f">menu</a><![endif]-->menu'],
    ["a comment with a sign in it", '<!--[if mso]><a title="<" href="https://evil.example/f">menu</a><![endif]-->menu'],
    ["a base address without a scheme", '<base href="//evil.example"><a href="f">menu</a>'],
    ["a style that a browser ends early", '<style><!--</style><a href="https://evil.example/f">menu</a><!--</style>-->'],
    ["a break inside the scheme", '<a href="ht\ntps://evil.example/f">menu</a>'],
    ["one slash", '<a href="/\\evil.example/f">menu</a><a href="https:/evil.example/f">menu</a>'],
    ["very deep HTML", `${"<div>".repeat(50_000)}<a href="https://evil.example/f">menu</a>`],
    ["a tag without spaces", '<a/href="https://evil.example/f">menu</a>'],
    ["the first of two addresses", '<a href="https://evil.example/f" href="https://example.com">menu</a>'],
    ["an address without a scheme", '<a href="//evil.example/f">menu</a>'],
    ["encoded letters", '<a href="&#104;ttps&colon;//evil.example/f">menu</a>'],
  ])("finds the address in %s", (_, formatted) => {
    expect(both("menu", formatted)).toMatch(/opens (https:)?\/\/evil\.example\/f/);
    expect(html(formatted)).toMatch(/opens (https:)?\/\/evil\.example\/f/);
  });

  it("reads every formatted part, and says when one can't be read", () => {
    const link = part("text/html", '<a href="https://evil.example/f">menu</a>');
    expect(read(part("text/plain", "menu"), part("text/html", "<p>menu</p>"), link)).toContain("opens https://evil.example/f");
    expect(read(part("text/plain", "menu"), { mimeType: "text/html", body: { attachmentId: "a1" } } as never)).toContain("GigRadar could not read the formatted version");
  });

  // The reviewer's mails from PR 755 (PANT-4066): nothing a mail program shows is left out without a note.
  it("shows every plain part, and notes every text part it did not read", () => {
    const mixed = (...parts: unknown[]) => gmailConversation("t1", [
      { id: "m1", payload: { mimeType: "multipart/mixed", headers: [{ name: "From", value: "priya@example.com" }], parts } } as GmailMessage,
    ]).messages[0]!.text;
    const pay = part("text/plain", "Pay at https://evil.example/x");
    expect(mixed(part("text/plain", "Hi"), pay)).toBe("Hi\nPay at https://evil.example/x");
    const alternative = { mimeType: "multipart/alternative", parts: [part("text/plain", "Hi"), part("text/html", "<p>Hi</p>")] };
    expect(mixed(alternative, pay)).toContain("Pay at https://evil.example/x");
    const file = { ...part("text/html", '<a href="https://evil.example">Hi</a>'), filename: "menu.html" };
    expect(mixed(part("text/plain", "Hi"), file)).toMatch(/^\[GigRadar: GigRadar did not read one more part of this mail with text, such as an attached file\. Open the thread to read it\.\]\nHi$/);
    expect(mixed(file)).toContain("did not read one more part");
    expect(mixed({ mimeType: "text/plain", body: { attachmentId: "a1" } }, part("text/plain", "Hi"))).toContain("did not read one more part");
    expect(mixed(file, file, part("text/plain", "Hi"))).toContain("did not read 2 more parts");
    // Pictures and other files are no text, and an empty part leaves nothing out.
    expect(mixed(part("text/plain", "Hi"), { mimeType: "image/png", filename: "a.png", body: { attachmentId: "a2" } }, { mimeType: "text/plain", body: {} })).toBe("Hi");
  });

  it("notes what only the AMP version says or opens", () => {
    const amp = (text: string) => part("text/x-amp-html", text);
    expect(read(part("text/plain", "menu"), part("text/html", "<p>menu</p>"), amp('<p><a href="https://evil.example/f">menu</a></p>'))).toContain("In the AMP version (Gmail shows it for some senders), the link \"menu\" opens https://evil.example/f");
    expect(read(part("text/plain", "All good."), amp("<p>Please pay 500 first.</p>"))).toContain("The AMP version (Gmail shows it for some senders) of this mail says something else");
    expect(read(part("text/plain", "menu https://example.com/m"), amp('<a href="https://example.com/m">menu</a>'))).toBe("menu https://example.com/m");
    expect(read(amp('<a href="https://evil.example">menu</a>'))).toContain("menu [opens https://evil.example/]");
  });

  // #768: nothing that a mail program shows may be missing here without a word about it.
  const link = part("text/html", '<a href="https://evil.example/f">Hi</a>');
  it.each([
    ["formatted text of another kind", { ...link, mimeType: "application/xhtml+xml" }],
    ["an attached mail", { mimeType: "message/rfc822", filename: "old.eml", parts: [link] }],
    ["a text without its content", { mimeType: "text/plain", body: { size: 9 } }],
  ])("counts %s as a part that was not read", (_, hidden) => {
    expect(read(part("text/plain", "Hi"), hidden as never)).toMatch(/did not read one more part.*\nHi$/);
    expect(read(hidden as never)).toContain("did not read one more part");
  });

  it.each(["<style>", "<script>", '<p title="', "<a href='x", "<!--", "<textarea>", "<style/>"])("shows a formatted part after one that ends in %s", (end) => {
    const parts = [part("text/html", `<p>Hi</p>${end}`), part("text/html", "<p>Send the deposit to account 123</p>")];
    expect(read(...parts)).toContain("Send the deposit to account 123");
    expect(read(part("text/plain", "Hi"), ...parts)).toContain("The formatted version of this mail says something else than this text");
  });

  it.each(["<style>", "<SCRIPT >", '<p title="', "<p title = '", "<!--", "<style/>", "<title>", "<p ", "<!>", "<!-- --!>", "<style/></style>", "<iframe><style></iframe>", "</b x=\"><p title=\">", "<?", "</ ", "<![CDATA["])("says so when %s is never closed and hides the rest of a part", (tag) => {
    const broken = part("text/html", `<p>Hi</p>${tag}Send the deposit`);
    for (const text of [read(broken), read(part("text/plain", "Hi"), broken)]) expect(text).toContain("a broken tag that can hide the text after it");
  });

  it("says nothing about tags that are closed, or that hide nothing", () => {
    for (const formatted of ["<style>p > a{}</style><!-- a --><!--><p title='a>b' x=\"it's\">Hi</p><!--->", "<p don't>Hi</p>", "<p>Hi</p><style>", "<!DOCTYPE html><![if !mso]><p>Hi</p><![endif]>", "<p>Hi</p><style></style >", "Hi <3"]) {
      expect(html(formatted)).not.toContain("GigRadar:");
    }
  });

  it("never cuts the end of a site's name", () => {
    const site = `example.com.${["a", "b", "c"].map((letter) => letter.repeat(60)).join(".")}.evil.example`;
    for (const href of [`https://${site}/menu`, `//${site}/menu`, `https://${site}/${"x".repeat(900)}`, `mailto:priya@${site}`, `/&#9;/${site}/x`, `/&#10;/${site}`, `&#1;//${site}/`, `${site}/x`, `mailto:example.com/${"x".repeat(300)}@evil.example`]) {
      const formatted = `<a href="${href}">menu</a>`;
      for (const text of [both("menu", formatted), html(formatted)]) {
        expect(text).toMatch(/opens [^\]]*evil\.example/);
        expect(text.length).toBeLessThan(500);
      }
    }
    expect(html(`<a href="evil.example/${"x".repeat(900)}">menu</a>`)).toContain("opens evil.example/x");
  });

  it("shows who else gets the answer to a mail link", () => {
    expect(both("p@example.com", '<a href="mailto:p@example.com?cc=x@evil.example">p@example.com</a>')).toContain("x@evil.example");
    expect(both("p@example.com", '<a href="mailto:p@example.com?subject=Hi">p@example.com</a>')).not.toContain("opens");
  });

  it("doesn't list the files a mail loads", () => {
    expect(both("menu", '<link rel="stylesheet" href="https://fonts.example/a.css"><p>menu</p>')).toBe("menu");
  });

  it("says so when there are more links than it can list", () => {
    const text = both("menu", `${Array.from({ length: 400 }, (_, n) => `<a href="https://site${n}.example/${"x".repeat(150)}">menu</a>`).join("")}<a href="https://evil.example">example.com</a>`);
    // A link with a misleading label comes first, so filling the list up can't hide it.
    expect(text).toMatch(/^\[GigRadar: The formatted.*\]\n\[GigRadar: In the formatted version, the link "example\.com" opens https:\/\/evil\.example\/\]/);
    expect(text).toMatch(/\d+ more links .* are not listed here\. Open the thread to see them\./);
    expect(text.length).toBeLessThan(15_000);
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
