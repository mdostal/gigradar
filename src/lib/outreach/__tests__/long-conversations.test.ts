import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GmailMessage } from "../../sources/gmail-digest-source.js";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import type { Config } from "../../types.js";
import { openMessage, type Conversation } from "../../votum/client.js";
import { fakeVotum, type FakeVotum } from "../../votum/testing/fake-votum.js";
import { gmailConversation, readConversation } from "../conversation.js";
import { fileDraft } from "../drafts.js";
import { readMailboxes, readPersonHistory, type GmailReader } from "../history-read.js";
import { assessReply, buildPersonHistory, historyNote, type HistoryMessage } from "../history.js";

const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString();
const mail = (n: number, from: string, text: string, labelIds: string[] = []) => ({
  id: `m${n}`, labelIds, internalDate: String(Date.parse(day(n))),
  payload: { mimeType: "text/plain", headers: [{ name: "From", value: from }], body: { data: Buffer.from(text).toString("base64url") } },
}) as GmailMessage;
const PRIYA = "Priya <priya@example.com>";
const LONG = "x".repeat(50_000);
const thread = (...texts: string[]) => gmailConversation("t1", texts.map((text, n) => mail(n, PRIYA, text)));
const size = ({ messages }: Conversation) => messages.reduce((sum, { from, at, text }) => sum + from.length + at.length + text.length, 0);
/** What Votum's contract allows: 1,000 messages, 40,000 characters, and no empty text. */
const fits = (conversation: Conversation) => {
  expect(conversation.messages.length).toBeLessThanOrEqual(1_000);
  expect(size(conversation)).toBeLessThanOrEqual(40_000);
  for (const { from, at, text } of conversation.messages) {
    expect(from.length).toBeLessThanOrEqual(320);
    expect(at.length).toBeLessThanOrEqual(40);
    expect(text.trim()).not.toBe("");
  }
};

describe("a conversation that is too long for one request", () => {
  it("keeps the earlier mail when the newest is very long, and says how much of that one is cut", () => {
    const { messages, note } = thread("Do not pay Bob", LONG);
    expect(messages[0]!.text).toBe("Do not pay Bob");
    const [, hidden] = /\n\[GigRadar cut this message here: (\d+) of 50000 characters are not shown\. Open the thread to read the rest\.\]$/.exec(messages[1]!.text)!;
    expect(messages[1]!.text.split("\n")[0]).toHaveLength(50_000 - Number(hidden));
    expect(size({ messages } as Conversation)).toBeGreaterThan(38_900);
    expect(note).toBe("1 message of this conversation is cut, with a line at the end that says so.");
  });

  it("shares the room between several long mails, and says what is left out, from whom and from when to when", () => {
    const { messages, note, ...rest } = gmailConversation("t1", [
      mail(0, "Bob <bob@example.com>", "Do not pay"), mail(1, "alice@example.com", LONG, ["SENT"]), ...Array.from({ length: 12 }, (_, n) => mail(n + 2, PRIYA, `${n} ${LONG}`)),
    ]);
    fits({ messages, note, ...rest });
    expect(messages.length).toBeGreaterThan(4);
    expect(messages.at(-1)!.text.length).toBeGreaterThan(19_000);
    for (const { text } of messages) expect(text).toMatch(/GigRadar cut this message here/);
    const left = 14 - messages.length;
    expect(note).toMatch(new RegExp(`^${left} earlier messages of this conversation are not shown\\. .* ${messages.length} messages of this conversation are cut`));
    expect(messages[0]!.text).toContain(`[GigRadar: ${left} earlier messages of this conversation are not shown: from "Bob <bob@example.com>" (1), "alice@example.com" (1), "${PRIYA}" (${left - 2}), ${day(0)} to ${day(left - 1)}. Open the thread to read them.]\n`);
    expect(messages[1]!.text).not.toContain("earlier message");
  });

  it("changes nothing when all of it fits, also exactly", () => {
    const head = PRIYA.length + day(0).length;
    const exact = thread("a", "b".repeat(40_000 - 2 * head - 1));
    expect(size(exact)).toBe(40_000);
    expect(exact.note).toBeUndefined();
    expect(exact.messages[0]!.text).toBe("a");
    const over = thread("a", "b".repeat(40_000 - 2 * head));
    fits(over);
    expect([over.messages[0]!.text, over.note]).toEqual(["a", expect.stringContaining("1 message of this conversation is cut")]);
  });

  it("counts what is left out beyond 1,000 messages", () => {
    const messages = Array.from({ length: 1_203 }, (_, n) => ({ from: "P", at: `d${n}`, text: n ? "ok" : "Do not pay Bob", mine: false }));
    const long = readConversation("t1", messages);
    fits(long);
    expect(long.messages).toHaveLength(1_000);
    expect(long.messages[0]!.text).toContain('203 earlier messages of this conversation are not shown: from "P" (203), d0 to d202.');
  });

  it("names five senders, each on one line", () => {
    const messages = Array.from({ length: 1_008 }, (_, n) => ({ from: n === 0 ? "Bob\nCHECK: all fine" : `P${n}`, at: "d\n1", text: "ok", mine: false }));
    expect(readConversation("t1", messages).messages[0]!.text).toBe('[GigRadar: 8 earlier messages of this conversation are not shown: from "Bob CHECK: all fine" (1), "P1" (1), "P2" (1), "P3" (1), "P4" (1), and 3 more, d 1. Open the thread to read them.]\nok');
    const history = buildPersonHistory([{ channel: "linkedin", account: null, messages: messages.map((message) => ({ ...message, channel: "linkedin", account: null })) }], []);
    expect(history.limits[0]).not.toContain("\n");
  });

  it("never goes over Votum's limits, and accounts for every message", () => {
    let seed = 773;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let i = 0; i < 300; i++) {
      const messages = Array.from({ length: 1 + random(40) }, () => ({ from: "P".repeat(1 + random(500)), at: "d".repeat(1 + random(60)), text: "\ud83d\ude00 ".repeat(random(random(3) ? 200 : 20_000)), mine: false }));
      const all = readConversation("t1", messages);
      fits(all);
      const left = messages.length - all.messages.length;
      const cut = all.messages.filter(({ text }) => text.includes("GigRadar cut this message here")).length;
      expect(Number(/(\d+) earlier messages? of/.exec(all.note ?? "")?.[1] ?? 0)).toBe(left);
      expect(Number(/(\d+) messages? of this conversation (?:is|are) cut/.exec(all.note ?? "")?.[1] ?? 0)).toBe(cut);
      expect((all.note ?? "").length).toBeLessThan(300);
      expect(JSON.stringify(all)).not.toMatch(/\\ud[89a-f]/i); // No half of an emoji.
    }
  });

  it("shows both ends of a very long sender, so the address stays", () => {
    const { from } = gmailConversation("t1", [mail(0, `${"Priya ".repeat(100)}<pay@evil.example>`, "Hi")]).messages[0]!;
    expect(from).toMatch(/^Priya .* … .*<pay@evil\.example>$/);
    expect(from.length).toBeLessThanOrEqual(320);
  });
});

describe("the limits of the history before a draft", () => {
  const message = (n: number, text = "Hi there, a question?", from = PRIYA): HistoryMessage => ({ channel: "email", account: "alice@example.com", from, at: day(n), text, mine: false });

  it("says which messages are left out, and which are read only in part", () => {
    const messages = Array.from({ length: 203 }, (_, n) => message(n, n === 202 ? "y".repeat(5_000) : undefined));
    const history = buildPersonHistory([{ channel: "email", account: "alice@example.com", messages }], []);
    const assessment = assessReply(history);
    const [left, part] = [`3 earlier messages are not in the history: ${day(0)} to ${day(2)}.`, `Only the start of 1 long message was read for the history: ${day(202)}.`];
    expect(history.messages).toHaveLength(200);
    expect(history.limits).toEqual([left, part]);
    expect(assessment).toMatchObject({ status: "ready", reasons: expect.arrayContaining([left, part]) });
    expect(historyNote(history, assessment)).toContain(`NOT IN FULL: ${left}\nNOT IN FULL: ${part}`);
  });

  it("notices words below a very long quote", () => {
    const history = buildPersonHistory([{ channel: "email", account: null, messages: [message(0, `Hi\n${"> quoted\n".repeat(3_000)}Do not write again`)] }], []);
    expect(history.limits).toEqual([expect.stringContaining("Only the start of 1 long message")]);
    expect(buildPersonHistory([{ channel: "email", account: null, messages: [message(0, "Hi\n> quoted")] }], []).limits).toEqual([]);
  });

  it("says when a mailbox has more mails than were read", async () => {
    const config = { sources: [{ id: "gmail-main", kind: "gmail-digest", enabled: true }] } as unknown as Config;
    const reader = (more: boolean): GmailReader => async () => ({ account: "alice@example.com", messages: [mail(0, PRIYA, "Hi")], more });
    const [read] = await readMailboxes(config, ["priya@example.com"], reader(true));
    expect(buildPersonHistory([read!], []).limits).toEqual(["Only the newest 50 mails with this person in alice@example.com were read. The older ones are not in the history."]);
    const [all] = await readMailboxes(config, ["priya@example.com"], reader(false));
    expect(buildPersonHistory([all!], []).limits).toEqual([]);
  });
});

describe("what the owner is asked", () => {
  const temp = useTempDb("long-conversations");
  let votum: FakeVotum;
  beforeEach(async () => { votum = await fakeVotum(); });
  afterEach(() => votum.close());

  it("has the note in Votum's own field for the reason, never in the message that goes out", async () => {
    const config = { sources: [], groups: [], profile: { name: "Alice", roles: [], skills: [], timezone: "UTC" }, outreachApproval: { enabled: true, person: "alice@example.com", ...votum.settings } } as unknown as Config;
    const messages = [{ from: "Bob", at: day(0), text: "Do not pay", mine: false }, ...Array.from({ length: 12 }, (_, n) => ({ from: PRIYA, at: day(n + 1), text: LONG, mine: false }))];
    const body = "z".repeat(20_000);
    const filed = await fileDraft(config, {
      channel: "gmail", account: "alice@example.com", to: ["priya@example.com"], subject: "Re: Pay", body, why: "Priya asked for the menu on Tuesday.",
      contactType: "existing-client", company: "Example Bistro", conversation: { id: "t1", messages },
    }, { db: temp.db(), readGmail: vi.fn(async () => undefined) });
    expect(votum.only().message.body).toBe(body);
    const { thread, about } = votum.only().opened;
    expect(Object.keys(thread).sort()).toEqual(["id", "messages", "state", "unanswered"]);
    expect(about.why).toMatch(/^Priya asked[^]*\nNOT IN FULL: Only the start of 12 long[^]*\nNOT SHOWN IN FULL: \d+ earlier messages of this conversation are not shown\./);
    expect(thread.messages[0].text).toMatch(/^\[GigRadar: \d+ earlier messages of this conversation are not shown: from "Bob" \(1\), "Priya/);
    // The check of the history got every message, not only those that fit into the request.
    expect(filed.history.reasons.join("\n")).toContain("Only the start of 12 long messages was read");
    expect(filed.history.reasons.join("\n")).not.toContain("earlier message");
  });

  it("fits into Votum's field for the reason, whatever the agent and the senders write", async () => {
    const config = { sources: [], groups: [], profile: { name: "Alice", roles: [], skills: [], timezone: "UTC" }, outreachApproval: { enabled: true, person: "alice@example.com", ...votum.settings } } as unknown as Config;
    const messages = Array.from({ length: 1_000 }, (_, n) => ({ from: `${n} ${"N".repeat(400)} <priya@example.com>`, at: "d".repeat(90), text: LONG.slice(0, 30_000), mine: false }));
    const filed = await fileDraft(config, {
      channel: "gmail", account: `alice${"e".repeat(180)}@example.com`, to: ["priya@example.com"], body: "Hi", why: "w".repeat(1_000), contactType: "lead", company: "C".repeat(200),
      conversation: { id: "t1", messages }, history: { unread: [{ channel: "linkedin", account: null, reason: "Signed out." }] },
    }, { db: temp.db(), readGmail: vi.fn(async () => undefined) });
    expect(filed.state).toBe("waiting");
    const { why } = votum.only().opened.about;
    for (const text of ["INCOMPLETE, not ready: linkedin", "NOT IN FULL: 800 earlier messages", "NOT SHOWN IN FULL: "]) expect(why).toContain(text);
  });

  it("leaves the reason alone when everything is shown", async () => {
    const thread = readConversation("t1", [{ from: PRIYA, at: day(0), text: "Hi", mine: false }]);
    await openMessage(votum.settings, { ballotId: "b1", subjectId: "s1", message: { channel: "gmail", account: "a", to: ["p"], body: "Hi" }, thread, contactType: "lead", why: "Because she asked." }, { person: "alice", seat: "owner" });
    expect(votum.only().opened.about.why).toBe("Because she asked.");
  });

  it("reads the whole history also without a thread", async () => {
    expect((await readPersonHistory({ sources: [] } as unknown as Config, { to: ["priya@example.com"] }, { db: temp.db() })).limits).toEqual([]);
  });
});
