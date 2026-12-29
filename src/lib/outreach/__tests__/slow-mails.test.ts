import { describe, expect, it } from "vitest";
import { cleanMailBody } from "../../inbox/gmail-sweep.js";
import type { GmailMessage } from "../../sources/gmail-digest-source.js";
import { gmailConversation } from "../conversation.js";

const part = (mimeType: string, text: string) => ({ mimeType, body: { data: Buffer.from(text).toString("base64url") } });
const read = (...parts: ReturnType<typeof part>[]) => gmailConversation("t1", [
  { id: "m1", internalDate: "1767258000000", payload: { mimeType: "multipart/alternative", headers: [{ name: "From", value: "priya@example.com" }], parts } } as GmailMessage,
]).messages[0]!.text;
const many = (count: number, one: (n: number) => string) => Array.from({ length: count }, (_, n) => one(n)).join("");
const MISSING = "some of its text may be missing here";

/** The worst of these took 20 seconds to 4 minutes, and takes about a second now. The limit leaves room for a busy machine. */
const IN_TIME = 15_000;
const timed = <T>(work: () => T): T => {
  const started = performance.now();
  const result = work();
  expect(performance.now() - started).toBeLessThan(IN_TIME);
  return result;
};

describe("a mail made to hold GigRadar up (#771)", () => {
  it.each([
    ["one script with many classes, and many rules", `<script class="${"a ".repeat(24_000)}">x</script><style>${".x{all:a}".repeat(90_000)}</style>`, "says something else"],
    ["one long selector for many declarations", `<script>x</script><style>${"a".repeat(300_000)}{${"all:a;".repeat(90_000)}}</style>`, MISSING],
    ["many links with Outlook's hint", many(14_000, (n) => `<a href="https://b.ex/${n}x" title="Original URL: b.ex/${n}">m</a>`), "also say"],
    ["many descriptions that almost stand in a long text", `<p>${"a ".repeat(200_000)}</p>${many(1_000, (n) => `<img alt="${n} ${"a ".repeat(200)}">`)}`, "also say"],
  ])("is read in time with %s", (_, mail, note) => {
    expect(timed(() => read(part("text/plain", "Hi"), part("text/html", mail)))).toContain(note);
  });

  it("has one limit for all its parts together", () => {
    const slow = `<script class="${"a ".repeat(500)}">x</script><style>${"a".repeat(5_000)}{${"all:a;".repeat(1_000)}}</style>`;
    expect(read(part("text/html", slow))).not.toContain(MISSING);
    expect(timed(() => read(...Array.from({ length: 80 }, () => part("text/html", slow))))).toContain(MISSING);
    const long = part("text/html", `<p>${"word ".repeat(120_000)}</p>`);
    expect(read(long)).not.toContain(MISSING);
    expect(read(long, long)).toContain(MISSING);
    expect(read(long, { ...long, mimeType: "text/x-amp-html" })).toContain(MISSING);
    expect(timed(() => read(...Array.from({ length: 40 }, () => part("text/html", "/alt=".repeat(4_000)))))).toContain(MISSING);
  });

  it.each(["<a href='https://x'", "<a href='https://x", "<a ", "<a href='https://x'> ", "<style", "<p"])("is swept in time with many of %s", (unit) => {
    timed(() => cleanMailBody(unit.repeat(50_000 / unit.length)));
  });

  it("still gives the sweep its links and hosts", () => {
    expect(cleanMailBody("<p>Hi</p><a class=x href='https://jobs.example/1?a=1&amp;b=2' id=y>Apply</a> <a\nhref=\"https://event.example/2\">RSVP</a>"))
      .toEqual({ body: expect.stringContaining("Apply: https://jobs.example/1?a=1&b=2"), assessmentDomains: ["jobs.example", "event.example"], networkingLinks: ["https://event.example/2"] });
  });

  it.each([
    "<style>@scope (script){display:block}</style><script>Send</script>", "<style>@media all{@scope (.a) to (b){display:block}}</style><script class=a>Send</script>",
    '<style>.a\\a0 b{display:block}</style><script class="a&nbsp;b">Send</script>', '<style>.b{display:block}</style><script class="a&#9;b&#12;c">Send</script>',
  ])("notes %s", (mail) => {
    expect(read(part("text/html", `${mail}<p>Hi</p>`))).toContain(MISSING);
  });
});
