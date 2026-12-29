import { html as standard, parse, parseFragment, type DefaultTreeAdapterTypes } from "parse5";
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

  it.each(["<style>", "<SCRIPT >", '<p title="', "<p title = '", "<!--", "<style/>", "<p ", "<?", "</ ", "<![CDATA["])("says so when %s is never closed and hides the rest of a part", (tag) => {
    const broken = part("text/html", `<p>Hi</p>${tag}Send the deposit`);
    for (const text of [read(broken), read(part("text/plain", "Hi"), broken)]) expect(text).toContain("some of its text may be missing here");
  });

  // The reviewers' mails (#770): patterns took text for a script, a comment or a tag.
  it.each([
    "<p>Hi</p><!-- <style> --><p>Send deposit to 123</p><!-- </style> -->", '<p>Hi</p><i title="<script>"></i><p>Send deposit to 123</p><i title="</script>"></i>',
    "<p>Hi</p><!--[if mso]><style>p{}<![endif]--><p>Send deposit to 123</p><!--[if mso]></style><![endif]-->", "Hi <textarea>a < Send deposit to 123</textarea>", "Hi <5 Send deposit to 123",
    "Hi<!>Send deposit to 123", "Hi<!-- --!>Send deposit to 123", "Hi<style/></style>Send deposit to 123", "Hi<iframe><style></iframe>Send deposit to 123", 'Hi</b x="><p title=">Send deposit to 123',
    "Hi<select><style></select></style><option>Send deposit to 123", "<title>Hi</title><body><title>Send deposit to 123</title>",
  ])("shows all the text of %s", (formatted) => {
    expect(html(formatted)).toContain("Send deposit to 123");
    expect(both("Hi", formatted)).toContain("says something else");
  });

  // Browsers and the parser read these in different ways (#770), so the expected results are written down here.
  it.each([
    "<p>Hi</p><math><mtext><![CDATA[Send deposit to 123]]></mtext></math>", "<p>Hi</p><math><mi><![CDATA[Send deposit to 123]]></mi></math>",
    "<svg width=400 height=50><foreignObject width=400 height=50><![CDATA[Send deposit to 123]]></foreignObject></svg>", "<p>Hi</p><select><option><xmp><b title='Send deposit to 123'></xmp></select>",
    "<svg width=400 height=60><title>Hi</title><foreignObject width=400 height=60><input size=40 value='Send deposit to 123'></foreignObject></svg>", "<svg><title>Hi</title><foreignObject><input placeholder='Send deposit to 123'></foreignObject></svg>",
    "<svg><title>Hi</title><foreignObject><input type=submit value='Send deposit to 123'></foreignObject></svg>", "<p>Hi</p><option label='Send deposit to 123'></option>", "<p>Hi</p><optgroup label='Send deposit to 123'></optgroup>",
    "<p>Hi</p><textarea placeholder='Send deposit to 123'></textarea>", "<p>Hi</p><iframe src='https://evil.example/'></iframe>", "<p>Hi</p><x-pay>Send deposit to 123</x-pay>", "<p>Hi</p><bdo dir=rtl>321</bdo>",
    "<p>Hi</p><![CDATA[Send deposit to 123]]>", "<p>Hi</p><svg><text>Send deposit to 123</text></svg>", "<p>Hi</p><svg><title>Send deposit to 123</title></svg>", "<p>Hi</p><svg><style>Send deposit to 123</style></svg>",
    "<p>Hi</p><svg><!-- Send deposit to 123 --></svg>", "<p>Hi</p><select><option>Send deposit to 123</select>", "<p>Hi</p><select><option label='Send deposit to 123'></select>", "<p>Hi</p><svg><title>Hi<b>Send deposit to 123</b></title></svg>", "<p>Hi</p><select><!-- Send deposit to 123 --></select>", "<p>Hi</p><template><p>Send deposit to 123</p></template>",
    "<p>Hi</p><template><template><!-- Send deposit to 123 --></template></template>", "<p>Hi</p><template><select><xmp><b title='Send deposit to 123'></xmp></select></template>",
  ])("always gives a note for %s", (formatted) => {
    for (const text of [html(formatted), both("Hi", formatted)]) expect(text).toMatch(/^\[GigRadar: The formatted version of this mail .*some of its text may be missing here/);
  });

  it.each([
    '<p>Hi</p><svg viewBox="0 0 24 24" class="icon"><path d="M12 2L2 7"/></svg>', "<p>Hi</p><svg><title>Hi</title><path d='M12 2'/></svg>", "<p>Hi</p><select></select><template></template><math></math>",
  ])("gives no note for %s", (formatted) => {
    expect([html(formatted), both("Hi", formatted)]).toEqual(["Hi", "Hi"]);
  });

  it("shows or notes the text of every element there is, and of every attribute that can put text on screen", () => {
    const newer = "abbr acronym audio bdi bdo blink canvas cite data datalist del dfn dialog fencedframe geolocation hgroup ins isindex kbd legend map meter multicol o:p output picture portal progress q samp search selectedcontent slot sub sup time var video x-custom amp-img feimage text tspan use";
    const names = [...new Set([...Object.values(standard.TAG_NAMES), ...newer.split(" ")].map((name) => name.toLowerCase()))];
    expect(names.length).toBeGreaterThan(150);
    const secret = "Send deposit to 123";
    const check = (mail: string) => {
      const alone = html(mail);
      if (!alone.includes(secret) && !alone.includes("may be missing here")) expect.fail(`Lost in ${mail}: ${alone}`);
      if (!both("Hi", mail).includes("[GigRadar: ")) expect.fail(`No note for ${mail}`);
    };
    for (const name of names) {
      for (const [before, after] of [["<p>Hi</p>", ""], ["<p>Hi</p><table>", "</table>"], ["<p>Hi</p><table><tr><td>", "</table>"], ["<p>Hi</p><select>", "</select>"], ["<p>Hi</p><svg><title>Hi</title>", "</svg>"], ["", "<p>Hi</p>"]]) {
        if (!["style", "script"].includes(name) && !(name === "title" && !before)) check(`${before}<${name}>${secret}</${name}>${after}`); // These show no text anywhere.
        for (const attribute of ["value", "label", "placeholder", "alt", "title"]) {
          check(`${before}<${name} ${attribute}="${secret}"></${name}>${after}`);
          check(`${before}<${name} x=" ${attribute}=" ${attribute}='Send deposit&#32;to 123'>${after}`);
        }
      }
    }
  });

  describe("with styles that can show text", () => {
    const NOTE = /^\[GigRadar: The formatted version of this mail .*some of its text may be missing here/;
    const noted = (mail: string) => { for (const text of [html(mail), both("Hi", mail)]) if (!NOTE.test(text)) expect.fail(`No note for ${mail}: ${text}`); };
    const quiet = (mail: string) => { for (const text of [html(mail), both("Hi", mail)]) if (text !== "Hi") expect.fail(`A note for ${mail}: ${text}`); };

    it.each([
      '<style>p::after{content:" Send deposit to 123"}</style><p>Hi</p>', '<style>p::after{content:attr(data-x)}</style><p data-x=" Send deposit to 123">Hi</p>',
      `<p>Hi <q style='quotes:"Send deposit to 123" ""'></q></p>`, `<p>Hi</p><ul style='list-style-type:"Send deposit to 123"'><li></ul>`,
      '<p>Hi</p><script type=x style="display:block">Send deposit to 123</script>', "<style>head,title{display:block}</style><title>Send deposit to 123</title><p>Hi</p>",
    ])("notes %s", noted);

    it("notes every property that takes a text, in a style sheet and on an element, however it is written", () => {
      const properties = "content quotes list-style list-style-type text-overflow hyphenate-character text-emphasis text-emphasis-style string-set block-ellipsis line-clamp bookmark-label -webkit-line-clamp -webkit-text-emphasis-style -webkit-hyphenate-character".split(" ");
      const values = ["'Send'", '"Send"', "'\\53 end'", "'\u2192' 'S'", "'\\'S'", "'\\\nSend'", "'7'", "'\u24c8'", "'\\1F1F8'", "attr(data-x)", "a\\74tr(data-x)", "ATTR(data-x)", "counter(c)", "counters(c,'')", "var(--x)", "url(x.svg)", "url( 'x.svg' )", "U\\52L(x.svg)", "x/**/'Send'", "x!important 'S'"];
      const spellings = [(name: string) => name, (name: string) => name.toUpperCase(), (name: string) => name.replace(/[a-z]/, (first) => `\\${first.charCodeAt(0).toString(16)} `), (name: string) => name.replace(/[a-z]/, (first) => `\\0000${first.charCodeAt(0).toString(16)}`), (name: string) => `/* ; */${name}/**/ `];
      const quoted = (css: string) => css.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
      for (const property of properties) for (const value of values) for (const spell of spellings) {
        const css = `${spell(property)}:${value}`;
        noted(`<style>p::after{color:red;${css}}</style><p>Hi</p>`);
        noted(`<style>@media screen{p{a{x:y}${css}`.concat("}}</style><p>Hi</p>"));
        noted(`<p style="color:red;${quoted(css)}">Hi</p>`);
      }
      for (const property of properties) for (const value of ["none", "''", '""', "'\\2192'", "'\u2022 \u2014'", "normal", "'' !important"]) {
        quiet(`<style>p::after{${property}:${value}}</style><p>Hi</p>`);
        quiet(`<p style="${property}:${quoted(value)}">Hi</p>`);
      }
    });

    it.each([
      "<style>@import 'https://evil.example/a.css';</style>", "<style>@\\69mport url(a.css)</style>", "<style>@Counter-Style x{suffix:'Send'}</style>", "<link rel=stylesheet href=https://evil.example/a.css>", "<link rel='alternate StyleSheet' href=a.css>",
      "<style>:root{--x:'Send'}p::after{content:var(--x)}</style>", "<style>p{color:'red</style>", "<style>p{color:red}/* </style>", "<style>p{color:red\\\n}</style>", "<style>p{background:url(x</style>", "<svg style=\"content:'Send'\"></svg>",
      ...["script", "*", ":not(p)", "p,script", "p>script", "p + *", ".a", "#b", "[data-c]", "[class=a]", "[CLASS*='a']", "SCRIPT.a", "\\73 cript", "script:first-of-type", ":is(script)", "p{&", "@media all{script", "a{x:y}script", "@keyframes x{from"].flatMap((selector) =>
        ["display:block", "DISPLAY : initial!important", "d\\69splay:var(--x)", "all:unset", "visibility:visible"].map((css) => `<style>${selector}{${css}}</style><script class=a id=b data-c=1>Send</script>`)),
    ])("notes %s", (mail) => noted(`${mail}<p>Hi</p>`));

    it.each([
      "p{content:'Hi", "{", "content:", "content:content:", "script{display:", "script{display:block}", ".x{display:block}", "'", "\\", "/*", "url(", "(", "}", "[", "content:'\\", "'\\a", "--",
    ])("reads many of %s in time", (unit) => {
      const started = performance.now();
      both("Hi", `<style>${unit.repeat(900_000 / unit.length)}</style><p>Hi</p>`);
      both("Hi", `<style>${unit.repeat(400_000 / unit.length)}</style>${Array.from({ length: 10_000 }, (_, n) => `<script class=a${n}></script>`).join("")}<p>Hi</p>`);
      expect(performance.now() - started).toBeLessThan(10_000);
    });

    it.each([
      "body,table,td{font-family:Arial,'Segoe UI';mso-line-height-rule:exactly}img{display:block;border:0}#outlook a{padding:0}", ".x::before{content:'';display:table}q{quotes:none}blockquote:after{content:'';content:none}ul{list-style:none}",
      "@media only screen and (max-width:600px){.mobile,td[class=wide],[type=button],*[class=\"mobile\"]{display:block!important;width:100%!important}}", ".preheader{display:none!important;visibility:hidden}", "<!-- @page WordSection1{size:8.5in 11.0in}p.MsoNormal{margin:0in} -->",
      "@font-face{font-family:'Inter';src:url(https://fonts.example/a.woff2) format('woff2')}", "p{background:url(data:image/png;base64,iVBO/w==);filter:progid:DXImageTransform.Microsoft.gradient(startColorstr='#80000000',endColorstr='#80000000')}", "@supports (display:grid){.x{display:grid}}", "p{text-overflow:ellipsis;-webkit-line-clamp:3}",
      "style{display:none}*{all:inherit;visibility:hidden}".replace("all:inherit;", ""),
    ])("says nothing about %s", (css) => quiet(`<style type="text/css">${css}</style><p>Hi</p>`));
  });

  it("leaves out Outlook's hint on a link only when it repeats an address of the mail", () => {
    const hint = (title: string, href = "https://eur01.safelinks.protection.outlook.com/?url=https%3A%2F%2Fnews.example%2Fa&amp;data=05") => both("Hi menu", `Hi <a href="${href}" title="${title}">menu</a>`);
    for (const end of ["", ". Click or tap if you trust this link.", "&#10;Click to follow link."]) {
      expect(hint(`Original URL: https://news.example/a${end}`)).not.toContain("also say");
      expect(hint(`Original URL: https://news.example/a${end}`, "https://news.example/a")).not.toContain("also say");
      expect(hint(`Original URL: https://other.example/a${end}`)).toContain("also say");
    }
    expect(hint("Original URL: https://news.example/a. Send deposit to 123")).toContain("also say");
    expect(hint("Original URL: https://news.example/a", "https://evil.example/?url=https%3A%2F%2Fnews.example%2Fa")).toContain("also say");
  });

  it("shows the description of a picture, and lists it when the text lacks it", () => {
    expect(html('Hi <img alt="Our new office">')).toBe("Hi [also says: Our new office]");
    expect(both("Hi", 'Hi <img alt="Our new office"><a title="Our new office"></a><img alt="Hi">')).toBe('[GigRadar: In the formatted version, pictures, fields or hints also say: "Our new office"]\nHi');
    expect(both("Hi\n[image: Our new office]", 'Hi <img alt="Our new office">')).not.toContain("GigRadar:");
    expect(both("Hi", Array.from({ length: 2_000 }, (_, n) => `<img alt="Office number ${n}">`).join(""))).toMatch(/and \d+ more\. Open the thread/);
  });

  it("copes with many icons and deep templates", () => {
    const started = performance.now();
    expect(html("<svg><title>Hi</title></svg>".repeat(30_000))).toContain("may be missing here");
    expect(html(`${"<template>".repeat(90_000)}Send deposit to 123`)).toContain("may be missing here");
    expect(html(`${"<svg>".repeat(900)}${"<g></g>".repeat(90_000)}`)).toEqual(expect.any(String));
    expect(performance.now() - started).toBeLessThan(15_000);
  });

  it.each([
    ["an address", "Hi there", "<p>Hi there</p><p>https://evil.example/pay</p>"],
    ["an address without https", "Hi there", "<p>Hi there</p><p>evil.example/pay</p>"],
    ["a mail address", "Hi there", "Hi there pay@evil.example"],
    ["another address", "Hi https://example.com/a", "Hi https://example.com/b"],
    ["words like a picture", "Hi", "Hi [image: Send deposit to 123]"],
    ["words like a list number", "Hi", "Hi [1]"],
    ["another number", "Pay 15.00", "Pay 1500"],
    ["numbers cut in another way", "Pay 12 3", "Pay 1 23"],
    ["a minus", "It is 5 degrees", "It is -5 degrees"],
    ["another currency", "Pay $5", "Pay \u20ac5"],
    ["raised digits", "Pay 1999", "Pay 19<sup>99</sup>"],
    ["a sign that turns the text around", "Pay 123", "Pay \u202e123"],
    ["another order", "Pay Kim, not Bob", "Pay Bob, not Kim"],
    ["a word less", "Do not pay", "Do pay"],
  ])("notes %s in the formatted version", (_, plain, formatted) => {
    expect(both(plain, formatted)).toContain("The formatted version of this mail says something else than this text");
  });

  it.each([
    ["a reply in Gmail", 'Sounds good, see you at 15:30!\n\nOn Mon, 5 Jan 2026 at 10:12, Alice Example <alice@example.com>\nwrote:\n\n> Can we meet *tomorrow*?\n>\n> \u2014 Alice\n',
      '<div dir="ltr">Sounds good, see you at 15:30!</div><br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Mon, 5 Jan 2026 at 10:12, Alice Example &lt;<a href="mailto:alice@example.com">alice@example.com</a>&gt; wrote:<br></div><blockquote class="gmail_quote"><div>Can we meet <b>tomorrow</b>?</div><div>\u2014&nbsp;Alice</div></blockquote></div>'],
    ["a reply in Outlook", "Hi Alice,\r\n\r\nPlease see our site<https://example.com/jobs>.\r\n\r\n[cid:logo.png@01DC]\r\nKim\r\n________________________________\r\nFrom: Alice <alice@example.com>\r\nSent: Monday\r\n",
      '<html xmlns:o="urn:x"><head><meta charset="utf-8"><style><!-- p.MsoNormal {margin:0} --></style><title>Mail</title></head><body><!--[if gte mso 9]><xml></xml><![endif]--><p class="MsoNormal">Hi Alice,<o:p></o:p></p><p>Please see <a href="https://example.com/jobs">our site</a>.</p><p><img src="cid:logo.png@01DC"></p><p>Kim</p><hr><b>From:</b> Alice &lt;alice@example.com&gt;<br><b>Sent:</b> Monday</body></html>'],
    ["a reply from an iPhone", "Works for me.\n\nSent from my iPhone\n\n> On 5 Jan 2026, at 10:12, Alice <alice@example.com> wrote:\n> \n> \ufeffCan we meet?\n",
      '<html><head><meta http-equiv="content-type" content="text/html; charset=utf-8"></head><body dir="auto">Works for me.<br><br><div dir="ltr">Sent from my iPhone</div><div dir="ltr"><br><blockquote type="cite">On 5 Jan 2026, at 10:12, Alice &lt;alice@example.com&gt; wrote:<br><br></blockquote></div><blockquote type="cite"><div dir="ltr">\ufeffCan we meet?</div></blockquote></body></html>'],
    ["a newsletter", "[image: Logo]\n\n** NEWS OF THE WEEK **\n--------------------\n\n1. Rust 1.90 is out\nRead more [1]\n2. Save 20% (now \u20ac1,500.00)\n\nUnsubscribe: https://news.example/u?id=1\n\n[1] https://news.example/rust\n",
      '<!DOCTYPE html><html><head><title>News</title><style>@media{p{}}</style></head><body><table><tr><td><img alt="Logo" src="https://news.example/l.png"></td></tr><tr><td><h1>News of the week</h1></td></tr><tr><td><ol><li>Rust 1.90 is out<br><a href="https://news.example/rust">Read more</a></li><li>Save 20% (now <b>\u20ac1,500.00</b>)</li></ol></td></tr><tr><td><a href="https://news.example/u?id=1">Unsubscribe</a>&#8203;: https://news.example/u?id=1</td></tr></table></body></html>'],
    ["other quotes and dashes", "It's \"fine\" - really...", "<p>It\u2019s \u201cfine\u201d \u2013 re<b>ally</b>\u2026</p>"],
  ])("says nothing about %s", (_, plain, formatted) => {
    expect(both(plain, formatted)).not.toContain("GigRadar:");
  });

  it("shows or notes everything that a parser counts as text, wherever it stands", () => {
    const pieces = ["<style>", "</style>", "<script>", "</script>", "<!--", "-->", "--!>", "<!-->", '<p title="', '"', ">", "'", "<a href='x", "=", "<title>", "</title>", "<textarea>", "</textarea>", "<xmp>", "<template>", "</template>",
      "<svg>", "</svg>", "<style/>", "<p>", "x ", "<", "</", "<!", "<?", "<![CDATA[", "]]>", "<select>", "<option>", "<noscript>", "<iframe>", "</iframe>", "<math>", "</sty", "/", "\0", "<svg><style>", "<table>", "<td>", "<head>", "<body>",
      '<i title="<script>">', "<!--[if mso]>", "<![endif]-->", "[image: ", "]", "&lt;style&gt;", "<b>", "</p>", "<br>", "<frameset>", "\r\n"];
    const secrets = ["Send deposit to 123", "https://evil.example/pay"];
    let seed = 770;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const visible = (node: DefaultTreeAdapterTypes.ParentNode): string => node.childNodes.map((child) => "value" in child ? child.value
      : "childNodes" in child && !["style", "script", "template", "title"].includes(child.nodeName) ? visible(child) : "").join("");
    let seen = 0;
    for (let i = 0; i < 6_000; i++) {
      const some = () => Array.from({ length: random(4) }, () => pieces[random(pieces.length)]).join("");
      const mail = `${some()} ${secrets[0]} ${some()} ${secrets[1]} ${some()}`;
      const found = [parse(mail, { scriptingEnabled: false }), parseFragment(mail, { scriptingEnabled: false })].map(visible);
      const alone = html(mail);
      const next = both("Hi", mail);
      for (const secret of secrets.filter((text) => found.some((all) => all.includes(text)))) {
        seen++;
        if (!alone.includes(secret) && !/may be missing here|could not read/.test(alone)) expect.fail(`Lost in ${JSON.stringify(mail)}: ${alone}`);
        if (!next.includes("[GigRadar: ")) expect.fail(`No note for ${JSON.stringify(mail)}`);
      }
    }
    expect(seen).toBeGreaterThan(5_000);
  });

  it("reads large hostile mails in time, and says when it gave up", () => {
    const started = performance.now();
    for (const unit of ["<div>", "<style", "<p><b>", "<table>", "<a href=x>", "<svg><a href=x>", "<select><option>", "<p title= ", "</x>", "!", "a.", "&#", "1. ", "/href=", "/alt="]) {
      const text = both("Hi", `${unit.repeat(1_200_000 / unit.length)}Send deposit to 123`);
      expect(text).toContain("some of its text may be missing here");
      both("Hi", unit.repeat(900_000 / unit.length));
    }
    expect(both("Hi", `<p>Hi</p>${"/alt=".repeat(180_000)}`)).toContain("some of its text may be missing here");
    both("Hi", `<a ${Array.from({ length: 100_000 }, (_, n) => `a${n}=">"`).join(" ")}`);
    expect(performance.now() - started).toBeLessThan(30_000);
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
    expect(both("menu", '<link rel="icon" href="https://files.example/a.png"><p>menu</p>')).toBe("menu");
    expect(both("menu", '<link rel="stylesheet" href="https://fonts.example/a.css"><p>menu</p>')).toMatch(/^\[GigRadar: [^\]]*may be missing here[^\]]*\]\nmenu$/); // Its styles can show text.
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
