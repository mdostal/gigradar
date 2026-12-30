import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GmailMessage } from "../../sources/gmail-digest-source.js";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import type { Config } from "../../types.js";
import { fakeVotum, type FakeVotum } from "../../votum/testing/fake-votum.js";
import { getOutreach } from "../approval.js";
import { outgoing } from "../conversation.js";
import { fileDraft, releaseDraft, type DraftInput } from "../drafts.js";
import type { GmailReader } from "../history-read.js";
import { subjectPieces } from "../subject.js";

const CODER = "\u{1F469}\u200d\u{1F4BB}";
const temp = useTempDb("ask-once");
let votum: FakeVotum;
let config: Config;
beforeEach(async () => {
  votum = await fakeVotum();
  config = { sources: ["box0", "box1"].map((id) => ({ id, kind: "gmail-digest", enabled: true })), groups: [], profile: { name: "Alice", roles: [], skills: [], timezone: "UTC" }, outreachApproval: { enabled: true, person: "alice@example.com", ...votum.settings } } as unknown as Config;
});
afterEach(() => votum.close());

const mail = (id: string, minute: number, from = "Priya <priya@example.com>"): GmailMessage => ({
  id, internalDate: String(Date.UTC(2026, 0, 1, 9, minute)),
  payload: { mimeType: "text/plain", headers: [{ name: "From", value: from }], body: { data: Buffer.from(`Text of ${id}`).toString("base64url") } },
}) as GmailMessage;
const draft = (more: Partial<DraftInput> = {}): DraftInput => ({
  channel: "gmail", account: "alice@example.com", to: ["priya@example.com"], subject: "Re: The menu", body: "Hi Priya, here it is.",
  why: "Priya asked for the menu.", contactType: "existing-client", company: null,
  conversation: { id: "t1", messages: [{ from: "Priya <priya@example.com>", at: "yesterday", text: "Can you send the menu?", mine: false }] }, ...more,
});

/** What each mailbox has now. A missing one can't be read. */
type Boxes = Partial<Record<"box0" | "box1", GmailMessage[]>>;
const ACCOUNTS = { box0: "alice@example.com", box1: "alice.old@example.com" };
const both: Boxes = { box0: [mail("a", 1)], box1: [mail("b", 0), mail("c", 2, "alice@example.com"), mail("d", 3)] };
const file = (boxes: Boxes = both, more: Partial<DraftInput> = {}, thread?: GmailMessage[]) => {
  const readMailbox: GmailReader = async ({ id }) => {
    const messages = boxes[id as "box0"];
    if (!messages) throw new Error("timeout");
    return { account: ACCOUNTS[id as "box0"], messages };
  };
  return fileDraft(config, draft(more), { db: temp.db(), readGmail: vi.fn(async () => thread), readMailbox });
};
const lastWhy = () => [...votum.ballots.values()].at(-1)!.opened.about.why as string;

describe("filing the same draft again", () => {
  it.each(["box0", "box1"] as const)("asks once when %s fails every other time, and the approval stays usable", async (box) => {
    const { [box]: _gone, ...without } = both;
    const { id } = await file();
    votum.answer("approve");
    for (let i = 0; i < 6; i += 1) expect(await file(i % 2 ? both : without)).toMatchObject({ id, state: "approved", status: i % 2 ? "ready" : "incomplete" });
    expect(votum.ballots.size).toBe(1);
    expect(await releaseDraft(() => config, id, { conversation: draft().conversation }, { db: temp.db(), readGmail: async () => undefined })).toMatchObject({ released: true });
  });

  it("asks once more when the mailbox that failed first has mails the owner wasn't told of, then no more", async () => {
    const first = await file({ box0: both.box0 });
    expect(lastWhy()).toContain("INCOMPLETE, not ready: email (box1)");
    votum.answer("approve");
    const second = await file();
    expect(second.id).not.toBe(first.id);
    votum.answer("approve");
    for (let i = 0; i < 4; i += 1) expect(await file(i % 2 ? both : { box0: both.box0 })).toMatchObject({ id: second.id, state: "approved" });
    expect(votum.ballots.size).toBe(2);
  });

  it("doesn't ask again when the mailbox that failed first has nothing new", async () => {
    // The conversation itself is read either way. While the mailbox works, its mails come from there.
    const thread = [mail("a", 1)];
    const { id } = await file({ box1: [] }, {}, thread);
    votum.answer("approve");
    expect(await file({ box0: thread, box1: [] }, {}, thread)).toMatchObject({ id, state: "approved", status: "ready" });
  });

  it("asks again for a new mail in another mailbox, also while one fails", async () => {
    const { id } = await file();
    votum.answer("approve");
    // Older than the last message, so the line about who wrote last stays the same.
    const again = await file({ box0: [mail("new", 0), ...both.box0!] });
    expect(again).toMatchObject({ state: "waiting" });
    expect(again.id).not.toBe(id);
  });

  it("asks again for a gap the request didn't name, but not for one it named", async () => {
    const unread = (channel: string) => ({ history: { unread: [{ channel, account: null, reason: "Signed out." }] } });
    const first = await file(both, unread("linkedin"));
    votum.answer("approve");
    expect((await file(both, unread("linkedin"))).id).toBe(first.id);
    expect((await file()).id).toBe(first.id);
    const second = await file(both, unread("upwork"));
    expect(second.id).not.toBe(first.id);
    expect(lastWhy()).toContain("upwork");
  });

  it("doesn't care about the order of the channels, or about a time that changes by itself", async () => {
    const read = (at: string, ...channels: string[]) => ({ history: {
      read: channels.map((channel) => ({ channel, account: null, messages: [{ from: "Priya", at, text: `Hi on ${channel}`, mine: false }] })),
      unread: [...channels].map((channel) => ({ channel: `${channel}-jobs`, account: null, reason: "Signed out." })),
    } });
    const { id } = await file(both, read("yesterday", "linkedin", "upwork"));
    votum.answer("approve");
    expect(await file(both, read("2 days ago", "upwork", "linkedin"))).toMatchObject({ id, state: "approved" });
  });

  it.each([[false], [true]])("files a request anew that Votum refused as it was written before (again: %s)", async (again) => {
    votum.trap(/^POST \/v1\/ballots$/, { status: 400, json: { error: { code: "invalid-input", message: "Why can't have hidden characters." } } }, { before: true });
    await expect(file()).rejects.toThrow("Why can't have hidden characters.");
    // As a version before #779 stored it.
    temp.db().prepare("UPDATE outreach_messages SET opening = json_remove(json_set(opening, '$.why', ?), '$.seen')").run(`From ${CODER} Priya`);
    const filed = await file(both, { again });
    expect(filed.state).toBe("waiting");
    expect(getOutreach(filed.id - 1, { db: temp.db() })).toMatchObject({ state: "ended", reason: "invalid-input" });
    expect((await file()).id).toBe(filed.id);
    expect(votum.ballots.size).toBe(1);
  });

  it("doesn't pile up requests while Votum refuses the same one", async () => {
    for (let i = 0; i < 3; i += 1) {
      votum.trap(/^POST \/v1\/ballots$/, { status: 400, json: { error: { code: "invalid-input", message: "No." } } }, { before: true });
      await expect(file()).rejects.toThrow("No.");
    }
    expect(temp.db().prepare("SELECT COUNT(*) AS n FROM outreach_messages").get()).toEqual({ n: 1 });
  });
});

describe("an emoji in a subject", () => {
  it.each([CODER, "\u2764\ufe0f\u200d\u{1F525}", "\u2764\u200d\u{1F525}", "\u{1F3F3}\ufe0f\u200d\u{1F308}", "\u{1F469}\u{1F3FD}\u200d\u2695\ufe0f", "1\ufe0f\u20e3", "\u260e\ufe0e", "\u00a9\ufe0f", `${CODER}${CODER}`])("allows %j", (emoji) =>
    expect(subjectPieces(`Re: ${emoji} menu`).map(({ text }) => text).join("")).toBe(`Re: ${emoji} menu`));

  it.each(["a\u200db", "\u{1F469}\u200d", "\u200d\u{1F4BB}", "\u{1F469}\u200d\u200d\u{1F4BB}", "\u{1F600}\u200d\u{1F600}", "a\ufe0f", "1\ufe0f", `${CODER}\ufe0f\ufe0f`, "Pri\u200bya", "\u202emenu", "\u3164", "\u00admenu", "\u845b\u{E0100}", "\u{1F3F4}\u{E0067}\u{E007F}"])("refuses %j", (text) =>
    expect(() => subjectPieces(`Re: ${text} menu`)).toThrow("hidden control or zero-width character"));

  it("goes out exactly like that, and the owner reads what is hidden in it", async () => {
    const subject = `Re: ${CODER} The menu`;
    const { id } = await file(both, { subject });
    expect(votum.only().message.subject).toBe(subject);
    expect(lastWhy()).toContain("\nSubject, with hidden characters written out: Re: \u{1F469}[U+200D]\u{1F4BB} The menu\n");
    votum.answer("approve");
    expect(await releaseDraft(() => config, id, { conversation: draft().conversation }, { db: temp.db(), readGmail: async () => undefined })).toMatchObject({ released: true, release: { message: { subject } } });
  });

  it("changes nothing for the text, an ASCII-only site, or mail GigRadar sends itself", async () => {
    await file();
    expect(lastWhy()).not.toContain("Subject");
    await expect(file(both, { body: `Hi ${CODER}` })).rejects.toThrow("hidden control");
    await expect(file(both, { subject: CODER, to: ["jobs@wellfound.com"] })).rejects.toThrow("non-ASCII text");
    await expect(file(both, { subject: `${CODER} {{name}}` })).rejects.toThrow("unfilled placeholder");
    const own = { channel: "email", account: "alice@example.com", to: ["priya@example.com"], subject: CODER, body: "Hi" };
    expect(() => outgoing(own)).toThrow("hidden control");
    expect(outgoing({ ...own, subject: `${CODER}\u00a0Hi ` }, [], { emojiInSubject: true }).subject).toBe(`${CODER} Hi`);
  });
});
