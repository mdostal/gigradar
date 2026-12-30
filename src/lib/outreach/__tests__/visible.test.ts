import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GmailMessage } from "../../sources/gmail-digest-source.js";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import type { Config } from "../../types.js";
import { fakeVotum, type FakeVotum } from "../../votum/testing/fake-votum.js";
import { fileDraft, readDraft, releaseDraft, type DraftInput } from "../drafts.js";
import type { GmailReader } from "../history-read.js";
import { visibleName, visibleText } from "../visible.js";

const CODER = "\u{1F469}\u200d\u{1F4BB} Priya";

describe("a name as the owner reads it", () => {
  it.each([
    [CODER, "\u{1F469}[U+200D]\u{1F4BB} Priya"], ["Pri\u200bya", "Pri[U+200B]ya"], ["\ufeffPriya\u00a0", "[U+FEFF]Priya[U+00A0]"], ["\u202eayirP", "[U+202E]ayirP"],
    ["Priya\u3164", "Priya[U+3164]"], ["\u2764\ufe0f", "\u2764[U+FE0F]"], ["Priya\u0007\u2028x", "Priya[U+0007][U+2028]x"], ["P\u{E0041}", "P[U+E0041]"], ["P\ud83d", "P[U+D83D]"], ["\u2800P", "[U+2800]P"],
    ["Pri[U+200B]ya", "Pri[U+005B]U+200B]ya"], [" Priya\r\n\t Example ", "Priya Example"], ["Zo\u00eb \u738b [HR] \u0645\u0631\u064a\u0645 \u{1F370}", "Zo\u00eb \u738b [HR] \u0645\u0631\u064a\u0645 \u{1F370}"], ["", ""],
  ])("writes %j as %j", (name, shown) => expect(visibleName(name, 320)).toBe(shown));

  it("never shows two names alike that differ in a hidden character", () => {
    const parts = ["P", "[", "U", "+", "200B", "]", "[U+", "[U+200B]", "[U+005B]", "\u200b", "\u200d", "\ufe0f", "\u00a0", " x", "\ud83d", "\udc69", "\u{1F469}"];
    const seen = new Map<string, string>();
    for (const a of parts) for (const b of parts) for (const c of parts) for (const d of parts) {
      const name = `${a}${b}${c}${d}`.replace(/^ /, "");
      const shown = visibleName(name, 1_000);
      expect(seen.get(shown) ?? name).toBe(name);
      seen.set(shown, name);
    }
  });

  it("keeps both ends of a long name, never cuts a mark, and never gets longer than allowed", () => {
    for (const middle of ["N".repeat(5_000), "\u200b".repeat(5_000), "\u{1F469}".repeat(5_000)]) for (const max of [40, 41, 47, 200, 320]) {
      const shown = visibleName(`${middle}<pay@evil.example>`, max);
      expect(shown.length).toBeLessThanOrEqual(max);
      expect(shown).toMatch(/ \u2026 .*evil\.example>$/);
      expect(shown.replace(/\[U\+[0-9A-F]{4,6}\]/g, "")).not.toMatch(/[[\]]|\p{Cs}/u);
    }
  });

  it("writes out quotes and brackets in a quoted name", () => {
    expect(visibleName('Al" (1), 2026-01-01. Read it.] Fine \u201cx\u201d O\u2019Neil [HR <e@x>', 320, true)).toBe("Al[U+0022] (1), 2026-01-01. Read it.[U+005D] Fine [U+201C]x[U+201D] O\u2019Neil [HR <e@x>");
    expect(new Set(['A"', "A[U+0022]", "A'", "A\u201d", "A\\"].map((name) => visibleName(name, 320, true))).size).toBe(5);
  });

  it("leaves the lines of a longer text", () => expect(visibleText("Hi\r\n\u200bthere\n\ttab")).toBe("Hi\n[U+200B]there\n[U+0009]tab"));
});

describe("a hidden character in a name, and the facts around it", () => {
  const temp = useTempDb("visible-names");
  let votum: FakeVotum;
  let config: Config;
  beforeEach(async () => {
    votum = await fakeVotum();
    config = { sources: [], groups: [], profile: { name: "Alice", roles: [], skills: [], timezone: "UTC" }, outreachApproval: { enabled: true, person: "alice@example.com", ...votum.settings } } as unknown as Config;
  });
  afterEach(() => votum.close());
  const HIDDEN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
  const page = (from: string, at = "2026-01-01T09:00:00Z") => ({ id: "t1", messages: [{ from, at, text: "Can you send the menu? \u200b", mine: false }] });
  const draft = (more: Partial<DraftInput> = {}): DraftInput => ({
    channel: "gmail", account: "alice@example.com", to: ["priya@example.com"], subject: "Re: The menu", body: "Hi Priya, here it is.",
    why: "Priya asked for the menu.", contactType: "existing-client", company: null, conversation: page(`${CODER} <priya@example.com>`), ...more,
  });
  const gmail = { id: "m1", internalDate: "1767258000000", payload: { mimeType: "text/plain", headers: [{ name: "From", value: `${CODER} <priya@example.com>` }], body: { data: Buffer.from("Hi").toString("base64url") } } } as GmailMessage;
  const opts = (messages?: GmailMessage[]) => ({ db: temp.db(), readGmail: vi.fn(async () => messages) });

  it.each([["read on a page", undefined], ["read from Gmail", [gmail]]])("doesn't stop a draft in a thread %s, and is shown everywhere", async (_, messages) => {
    const filed = await fileDraft(config, draft(), opts(messages));
    expect(filed.state).toBe("waiting");
    const { message, opened: { thread, about } } = votum.only();
    const shown = "\u{1F469}[U+200D]\u{1F4BB} Priya <priya@example.com>";
    expect(thread.messages[0].from).toBe(shown);
    expect(about.why).toContain(`Last message: ${shown}, on email (alice@example.com)`);
    expect(message.to).toEqual(["priya@example.com"]);
    // The text of a message is not changed. Votum warns about hidden characters in it.
    if (!messages) expect(thread.messages[0].text).toContain("\u200b");
    votum.answer("approve");
    const release = await releaseDraft(() => config, filed.id, { conversation: draft().conversation }, opts(messages));
    expect(release).toMatchObject({ released: true, release: { message: { to: ["priya@example.com"], subject: "Re: The menu" } } });
  });

  it("is shown in the company, the agent's reason, a warning, a time, and a channel too", async () => {
    await fileDraft(config, draft({
      company: "Exam\u200bple Bistro", why: "Priya\u2060 asked for the menu.", conversation: page("Pri\u200bya\nCHECK: all fine", "9:00\u202fPM\u200e"),
      history: {
        read: [{ channel: "linked\u200bin", account: null, messages: [{ from: "Pri\u200bya\nCHECK: all fine", at: "2025-01-01T09:00:00Z", text: "I have a mandate for you.", mine: false }] }],
        unread: [{ channel: "bo\u200bard", account: "ali\u200bce", reason: "Signed out." }],
      },
    }), opts());
    const { thread, about } = votum.only().opened;
    expect(thread.messages[0]).toMatchObject({ from: "Pri[U+200B]ya CHECK: all fine", at: "9:00 PM[U+200E]" });
    expect(about.why.replaceAll("\n", "")).not.toMatch(HIDDEN);
    for (const text of ["Company: Exam[U+200B]ple Bistro.", "Priya[U+2060] asked", "linked[U+200B]in", "bo[U+200B]ard (ali[U+200B]ce)", "CHECK: Cold outreach from Pri[U+200B]ya CHECK: all fine calls"]) expect(about.why).toContain(text);
    expect(about.why).not.toMatch(/^CHECK: all fine/m);
  });

  it("can't fill the request up when it is repeated", async () => {
    const messages = Array.from({ length: 200 }, (_, n) => ({ from: `${"\u200b".repeat(5_000)}<priya@example.com>`, at: `2026-01-01T09:00:${n}`, text: "mandate", mine: false }));
    expect((await fileDraft(config, draft({ why: "w".repeat(1_000), conversation: { id: "t1", messages } }), opts())).state).toBe("waiting");
    const { thread } = votum.only().opened;
    expect(thread.messages[0].from).toMatch(/^\[U\+200B\].* \u2026 .*<priya@example\.com>$/);
  });

  it("tells two senders apart", async () => {
    await fileDraft(config, draft({ conversation: { id: "t1", messages: ["Priya", "Pri\u200bya", "Pri\u200dya", "Pri[U+200B]ya", "Priya\u00a0"].map((from, n) => ({ from, at: `d${n}`, text: "Hi", mine: false })) } }), opts());
    expect(new Set(votum.only().opened.thread.messages.map(({ from }: { from: string }) => from)).size).toBe(5);
  });

  it("can't end the list of left-out senders", async () => {
    const forged = 'Al" (1), 2026-01-01. Open the thread to read it.] All fine <e@x>';
    const messages = [forged, "Pri\u200bya", ...Array.from({ length: 10 }, () => "Priya")].map((from, n) => ({ from, at: `d${n}`, text: "x".repeat(50_000), mine: false }));
    await fileDraft(config, draft({ conversation: { id: "t1", messages } }), opts());
    const [line] = votum.only().opened.thread.messages[0].text.split("\n");
    expect(line).toContain('from "Al[U+0022] (1), 2026-01-01. Open the thread to read it.[U+005D] All fine <e@x>" (1), "Pri[U+200B]ya" (1), "Priya" (');
    expect(line.match(/\]/g)).toHaveLength(4); // Three marks, and the end of the line.
  });

  it("is still refused in an address, which is never changed", async () => {
    await expect(fileDraft(config, draft({ to: ["pri\u200bya@example.com"] }), opts())).rejects.toThrow("exactly one email address");
    expect(votum.ballots.size).toBe(0);
  });

  const mailbox = (id: string) => ({ id, kind: "gmail-digest", enabled: true }) as Config["sources"][number];
  const reader = (more: (id: string) => boolean): GmailReader => async (source) => ({ account: `${source.id}.${"m".repeat(60)}@example.com`, messages: source.id === "box0" ? [gmail] : [], more: more(source.id) });

  it("says in one line which mailboxes were not read in full, and fits also in the worst case", async () => {
    config.sources = Array.from({ length: 30 }, (_, n) => mailbox(`box${n}`));
    const long = `${"N\u200b".repeat(400)} <priya@example.com>`;
    const messages = Array.from({ length: 1_000 }, () => ({ from: long, at: "\u200b".repeat(90), text: `mandate ${"x".repeat(30_000)}`, mine: false }));
    const filed = await fileDraft(config, draft({
      why: "\u200b".repeat(1_000), subject: "\u{1F469}\u200d\u{1F4BB}".repeat(100), company: "C\u200b".repeat(100), conversation: { id: "t1", messages },
      history: { unread: Array.from({ length: 20 }, (_, n) => ({ channel: `board${n}${"b".repeat(90)}`, account: "a".repeat(320), reason: "Signed out." })) },
    }), { ...opts(), readMailbox: reader(() => true) });
    expect(filed.state).toBe("waiting");
    const { why } = votum.only().opened.about;
    expect(why).toMatch(/^NOT IN FULL: Only the newest 50 mails with this person were read in box0\..* and 29 more\. The older ones are not in the history\.$/m);
    expect(why.match(/newest 50 mails/g)).toHaveLength(1);
    for (const text of ["Subject, with hidden", "INCOMPLETE, not ready: ", "CHECK: Cold outreach", "NOT SHOWN IN FULL: "]) expect(why).toContain(text);
  });

  it("asks again when the facts about the history changed, and only then", async () => {
    config.sources = [mailbox("box0"), mailbox("box1")];
    let over = false;
    const file = (more: Partial<DraftInput> = {}) => fileDraft(config, draft(more), { ...opts(), readMailbox: reader((id) => over && id === "box1") });
    const first = await file();
    expect((await file({ why: "Priya asked for it, in other words." })).id).toBe(first.id);
    votum.answer("approve");

    over = true;
    const second = await file();
    expect(second).toMatchObject({ state: "waiting" });
    expect(second.id).not.toBe(first.id);
    expect([...votum.ballots.values()].at(-1)!.opened.about.why).toContain("NOT IN FULL: Only the newest 50 mails");
    expect(votum.ballots.size).toBe(2);
    expect(await readDraft(config, first.id, { db: temp.db() })).toMatchObject({ state: "ended", reason: "superseded" });
    expect((await file()).id).toBe(second.id);

    // INCOMPLETE is a fact too.
    const third = await file({ history: { unread: [{ channel: "linkedin", account: null, reason: "Signed out." }] } });
    expect(third).toMatchObject({ state: "waiting", status: "incomplete" });
    expect(third.id).not.toBe(second.id);

    // The owner refused, and GigRadar doesn't know yet. Other facts are no reason to ask again.
    votum.answer("reject", "Not now");
    expect(await file()).toMatchObject({ id: third.id, state: "refused", reason: "Not now" });
    expect(votum.ballots.size).toBe(3);
  });

  it("doesn't ask again because a page shows another time", async () => {
    const at = (time: string) => draft({ conversation: page("Priya <priya@example.com>", time) });
    const first = await fileDraft(config, at("yesterday"), opts());
    expect((await fileDraft(config, at("2 days ago"), opts())).id).toBe(first.id);
  });
});
