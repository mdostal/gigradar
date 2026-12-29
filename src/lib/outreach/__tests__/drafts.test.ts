import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { importIncidents } from "../../store/incident-log.js";
import { recordInteraction, upsertPerson } from "../../store/people.js";
import type { Config } from "../../types.js";
import { fakeVotum, type FakeVotum } from "../../votum/testing/fake-votum.js";
import { getOutreach } from "../approval.js";
import { setMarker } from "../marker.js";
import { fileDraft, NoDraftError, readDraft, recordDraftResult, releaseDraft, type DraftInput } from "../drafts.js";
import { contactHistory, type GmailReader } from "../history-read.js";

const temp = useTempDb("outreach");
let votum: FakeVotum;
let config: Config;
beforeEach(async () => {
  votum = await fakeVotum();
  config = {
    sources: [], groups: [], profile: { name: "Alice", roles: [], skills: [], timezone: "UTC" },
    outreachApproval: { enabled: true, person: "alice@example.com", ...votum.settings },
  };
});
afterEach(() => votum.close());

const conversation = { id: "18c2f", messages: [{ from: "Priya <priya@example.com>", at: "yesterday", text: "Can you send the menu?", mine: false }] };
const draft: DraftInput = {
  channel: "gmail", account: "alice@example.com", to: ["priya@example.com"], subject: "Re: The menu",
  body: "Hi Priya,\n\nThe menu is attached.", why: "Priya asked for the menu on Tuesday.", contactType: "existing-client", company: "Example Bistro", conversation,
};
const opts = () => ({ db: temp.db(), readGmail: vi.fn(async () => undefined) });
const file = (more: Partial<DraftInput> = {}) => fileDraft(config, { ...draft, ...more }, opts());
const release = (id: number, now: DraftInput["conversation"] = conversation, tabId = "tab-1") => releaseDraft(() => config, id, { conversation: now, tabId }, opts());

describe("outreach drafts", () => {
  it("files once, releases once and records the result", async () => {
    const filed = await file();
    expect(filed.state).toBe("waiting");
    expect((await file()).id).toBe(filed.id);
    expect(votum.only()).toMatchObject({ asked: 1, message: { to: ["priya@example.com"], body: draft.body } });
    expect(await release(filed.id)).toMatchObject({ released: false, state: "waiting" });

    votum.answer("approve");
    // "yesterday" is "2 days ago" by now. That is no change to the conversation.
    const later = { ...conversation, messages: [{ ...conversation.messages[0]!, at: "2 days ago" }] };
    const released = await release(filed.id, later);
    expect(released).toMatchObject({ released: true, release: { message: { body: draft.body }, threadId: "18c2f", site: "mail.google.com", tabId: "tab-1", ballotId: votum.only().id } });
    expect(await release(filed.id)).toMatchObject({ released: false, state: "released" });

    expect(await recordDraftResult(config, filed.id, "sent", { reference: "m-1" }, opts())).toMatchObject({ state: "sent" });
    expect(votum.only().result).toMatchObject({ outcome: "sent", reference: "m-1" });
    await expect(recordDraftResult(config, filed.id, "failed", {}, opts())).rejects.toThrow("can't be recorded");
    expect((await file({ again: true })).state).toBe("sent");
  });

  it("works for a new conversation, and stops when one exists by now", async () => {
    const filed = await file({ channel: "linkedin", to: ["https://www.linkedin.com/in/priya-example"], subject: undefined, conversation: null });
    expect(votum.only()).toMatchObject({ threadId: null, threadState: "none" });
    votum.answer("approve");
    await expect(release(filed.id, conversation)).rejects.toThrow("not the conversation");
    expect(await release(filed.id, null)).toMatchObject({ released: true, release: { threadId: null, site: "www.linkedin.com" }, next: expect.stringContaining("stays blocked") });
  });

  it("gives the reason back when the owner refuses, also when asked again", async () => {
    const { id } = await file();
    votum.answer("reject", "Don't promise the menu yet");
    const refused = { state: "refused", reason: "Don't promise the menu yet" };
    expect(await readDraft(config, id, opts())).toMatchObject(refused);
    expect(await file({ again: true })).toMatchObject({ id, ...refused });
    expect(await release(id)).toMatchObject({ released: false, ...refused });
    const changed = await file({ body: "Hi Priya, the menu follows next week." });
    expect(changed).toMatchObject({ state: "waiting" });
    expect(changed.id).not.toBe(id);
  });

  it("ends the approval when the conversation or the text changed", async () => {
    const { id } = await file();
    votum.answer("approve");
    const newer = { ...conversation, messages: [...conversation.messages, { from: "Priya", at: "now", text: "Never mind!", mine: false }] };
    expect(await release(id, newer)).toMatchObject({ released: false, state: "ended", reason: "thread-changed" });
    expect(await release(id)).toMatchObject({ released: false, state: "ended" });

    const first = await file({ again: true });
    votum.answer("approve");
    await file({ body: "Hi Priya, another text." });
    expect(await release(first.id)).toMatchObject({ released: false, state: "ended", reason: "superseded" });
  });

  it("asks again after a request that ended only when told to", async () => {
    const { id } = await file();
    votum.only().over = "no-answer";
    expect(await file()).toMatchObject({ id, state: "ended" });
    expect(await file({ again: true })).toMatchObject({ state: "waiting" });
    expect(votum.ballots.size).toBe(2);
  });

  it("never releases a shadow approval", async () => {
    votum.state.mode = "shadow";
    const { id } = await file();
    votum.answer("approve");
    expect(await release(id)).toMatchObject({ released: false, state: "ended", reason: "shadow-mode" });
    expect(votum.calls.some((call) => call.endsWith("/use"))).toBe(false);
  });

  it("records a lost answer to the release as unknown and never asks again", async () => {
    for (const reply of ["hang-up", "not-json"] as const) {
      const { id } = await file({ body: `Text for ${reply}` });
      votum.answer("approve");
      votum.trap(/use$/, reply);
      expect(await release(id)).toMatchObject({ released: false, state: "unknown" });
      const uses = () => votum.calls.filter((call) => call.endsWith("/use")).length;
      const before = uses();
      expect(await release(id)).toMatchObject({ released: false, state: "unknown" });
      expect(await file({ body: `Text for ${reply}`, again: true })).toMatchObject({ id, state: "unknown" });
      expect(uses()).toBe(before);
      expect([...votum.ballots.values()].at(-1)!.result).toMatchObject({ outcome: "unknown" });
    }
  });

  it("counts a release that was cut off as unknown", async () => {
    const { id } = await file();
    votum.answer("approve");
    temp.db().prepare("UPDATE outreach_messages SET state = 'releasing', updated_at = '2026-01-01T00:00:00Z' WHERE id = ?").run(id);
    expect(await release(id)).toMatchObject({ released: false, state: "unknown" });
  });

  it("keeps the approval when Votum is stopped or down at the release", async () => {
    const { id } = await file();
    votum.answer("approve");
    votum.state.stopped = true;
    expect(await release(id)).toMatchObject({ released: false, reason: "stopped" });
    votum.state.stopped = false;
    await votum.stop();
    await expect(release(id)).rejects.toThrow("can't be reached");
    await votum.start();
    expect(await release(id)).toMatchObject({ released: true });
  });

  it.each(["check-failed", "evidence-failed"])("keeps the approval while a check fails (%s), and releases once it passes", async (code) => {
    const { id } = await file();
    votum.answer("approve");
    votum.only().failing = code;
    expect(await release(id)).toMatchObject({ released: false, state: "waiting", reason: "check-failed" });
    votum.trap(/^GET/, { status: 200, json: { ballotId: votum.only().id, subjectHash: votum.only().subjectHash, mode: "live", state: "decided", outcome: true } });
    expect(await release(id)).toMatchObject({ released: false, state: "approved", reason: "check-failed" });
    votum.only().failing = null;
    expect(await release(id)).toMatchObject({ released: true });
  });

  it("releases nothing when the setting vanished from the config", async () => {
    const { id } = await file();
    votum.answer("approve");
    setMarker(config.outreachApproval!, { db: temp.db() });
    config = { ...config, outreachApproval: undefined };
    await expect(file()).rejects.toThrow("the setting is missing or off");
    await expect(release(id)).rejects.toThrow("the setting is missing or off");
    expect(votum.only().used).toBe(false);
  });

  it("finishes a filing that was cut off, as the same request", async () => {
    votum.trap(/human-requests$/, "hang-up", { before: true });
    await expect(file()).rejects.toThrow();
    expect(await file()).toMatchObject({ state: "waiting" });
    expect(votum.only().asked).toBe(1);
  });

  it("files and releases nothing with the setting off or the kill switch on", async () => {
    const { id } = await file();
    votum.answer("approve");
    const on = config;
    config = { ...on, autoFire: { killSwitch: true, rules: [] } };
    await expect(file()).rejects.toThrow("kill switch");
    await expect(release(id)).rejects.toThrow("kill switch");
    config = { ...on, outreachApproval: { ...on.outreachApproval!, enabled: false } };
    await expect(file()).rejects.toThrow("is off");
    await expect(release(id)).rejects.toThrow("is off");
    expect(votum.only().used).toBe(false);
    expect(getOutreach(id, { db: temp.db() })?.state).toBe("waiting");
  });

  it("reads a connected Gmail thread itself, whatever the agent says", async () => {
    const mail = (id: string, labelIds: string[] = []) => ({ id, labelIds, internalDate: "1767258000000", payload: { headers: [{ name: "From", value: "priya@example.com" }], mimeType: "text/plain", body: { data: Buffer.from("Hello").toString("base64url") } } });
    const readGmail = vi.fn(async () => [mail("m1"), mail("m2", ["DRAFT"])]);
    const { id } = await fileDraft(config, draft, { db: temp.db(), readGmail });
    votum.answer("approve");
    readGmail.mockResolvedValue([mail("m1"), mail("m3")]);
    expect(await releaseDraft(() => config, id, { conversation }, { db: temp.db(), readGmail })).toMatchObject({ released: false, reason: "thread-changed" });
  });

  const SCAM = "marked as a scam";
  const mark = (fields: Record<string, unknown>) => importIncidents(JSON.stringify({
    id: `mark-${JSON.stringify(fields)}`, occurredAt: "2026-01-02T00:00:00Z", channel: "email", type: "fake-job", verdict: "scam", ...fields,
  }), { db: temp.db() });
  const profile = "https://www.linkedin.com/in/priya-example";
  const linkedin = { channel: "linkedin" as const, to: [profile], subject: undefined, conversation: null } satisfies Partial<DraftInput>;
  const markProfile = () => {
    const person = upsertPerson({ name: "Priya Example", handles: [{ channel: "linkedin", handle: profile }] }, { db: temp.db() });
    recordInteraction({ personId: person.id, kind: "fact", summary: "scam", source: "owner" }, { db: temp.db() });
  };

  it("refuses a marked company when filing, and one marked after the approval at the release", async () => {
    const { id } = await file();
    votum.answer("approve");
    mark({ claimedOrg: "Example Bistro" });
    await expect(release(id)).rejects.toThrow(SCAM);
    expect(votum.only().used).toBe(false);
    await expect(file({ body: "Hi Priya, another text." })).rejects.toThrow(SCAM);
    expect(votum.ballots.size).toBe(1);
  });

  it("keeps the company of a text that is filed again without it, and tells the owner which one was named", async () => {
    const { id } = await file();
    expect((await file({ company: null })).id).toBe(id);
    expect(getOutreach(id, { db: temp.db() })).toMatchObject({ about: { companies: ["Example Bistro"], gigKeys: [] }, opening: { why: expect.stringContaining("Company: Example Bistro.") } });
    const none = await file({ company: null, body: "Hi Priya, another text." });
    expect(getOutreach(none.id, { db: temp.db() })!.opening.why).toContain("no company behind this contact");
    votum.answer("approve");
    mark({ claimedOrg: "Example Bistro" });
    expect(await release(none.id)).toMatchObject({ released: true });
  });

  it("checks the gig and its company, and refuses a gig it doesn't know", async () => {
    await expect(file({ gigKey: "no-such-gig" })).rejects.toThrow("no gig with the key");
    const key = "board:42";
    temp.db().prepare("INSERT INTO gigs (key, source_id, external_id, title, company, url, status, first_seen, last_seen) VALUES (?, 'board', '42', 'Engineer', 'Quillbyte', 'https://example.com/42', 'new', '2026-01-01', '2026-01-01')").run(key);
    const { id } = await file({ company: null, gigKey: key });
    votum.answer("approve");
    mark({ claimedOrg: "Quillbyte" });
    await expect(release(id)).rejects.toThrow(SCAM);
  });

  it("refuses a conversation labelled as a likely scam, by mail and on LinkedIn", async () => {
    const { id } = await file();
    votum.answer("approve");
    temp.db().prepare("INSERT INTO inbox_followups (mailbox, message_id, thread_id, received_at, kind, recruiter_label) VALUES ('alice@example.com', 'm1', '18c2f', 1, 'other', 'likely-scam')").run();
    await expect(release(id)).rejects.toThrow(SCAM);
    await expect(file({ account: "Alice@Example.com" })).rejects.toThrow(SCAM);
    temp.db().prepare(`INSERT INTO board_message_threads (tracker_id, thread_id, counterpart, url, last_message_at, direction, observed_at, recruiter_label)
      VALUES ('linkedin', '2-abc', 'Priya', 'https://www.linkedin.com/messaging/thread/2-abc/', '2026-01-01T00:00:00Z', 'inbound', '2026-01-01T00:00:00Z', 'likely-scam')`).run();
    await expect(file({ ...linkedin, conversation: { ...conversation, id: "2-abc" } })).rejects.toThrow(SCAM);
  });

  it.each([profile, `${profile}/`, `${profile}?trk=x`, `${profile}/de#about`, "linkedin.com/in/Priya-Example", "https://de.linkedin.com/in/priya%2Dexample", "http://linkedin.com/pub/priya-example"])(
    "knows a marked LinkedIn profile as %s", async (to) => {
      markProfile();
      await expect(file({ ...linkedin, to: [to] })).rejects.toThrow(SCAM);
    });

  it("refuses a recipient without an address, because the scam check goes by it", async () => {
    for (const to of ["Priya Example", "https://www.linkedin.com/company/example", "https://www.linkedin.com@evil.example/in/priya", "https://evil.example/?x=//linkedin.com/in/priya"]) {
      await expect(file({ ...linkedin, to: [to] }), to).rejects.toThrow("address of their profile");
    }
    await expect(file({ to: ["Priya"] })).rejects.toThrow("needs exactly one email address");
    expect(votum.calls).toEqual([]);
  });

  it.each([
    'See <a href="https://evil.example">https://example.com</a>', "[https://example.com](https://evil.example/x)", "[example.com](<https://evil.example>)",
    "[priya@example.com](mailto:priya@evil.example)", "https://example.com@evil.example/menu", "https://example.com\\@evil.example/menu", "https://ex\u0430mple.com/menu",
  ])("refuses a link that looks like another one: %s", async (body) => {
    await expect(file({ body })).rejects.toThrow("Write the plain address instead");
    expect(votum.calls).toEqual([]);
  });

  it("lets honest links through", async () => {
    const body = "The menu: https://www.example.com/a?mail=x@y.z, [our page](https://example.com/b), [www.example.com](https://example.com), [me@example.com](mailto:me@example.com) (a < b).";
    expect(await file({ body })).toMatchObject({ state: "waiting", message: { body } });
  });

  it.each([
    "https:/example.com@evil.example/menu", "https:example.com@evil.example/menu", "https:///example.com@evil.example", "https:\\example.com@evil.example",
    "[menu](//example.com@evil.example)", "HTTPS:/\\example.com@evil.example",
    "https:\u2215\u2215example.com@evil.example", "https:\uff0f\uff0fevil.example", "https://example.com\u2215login.evil.example", "https://example.com\u2044login.evil.example/",
    "https://example.com\uff0flogin.evil.example", "https://example.com\u29f8login.evil.example", "https://example.com\u3002evil.example", "https://example.com\uff20evil.example",
    "https://example.com%2f.evil.example", "www.example.com\u2215login.evil.example",
    // Without https:// (PANT-4066).
    "good.example:pw@evil.example/login", "www.good.example:pw@evil.example", "(good.example:x@evil.example)", "good.example%2flogin.evil.example", "good.example%2flogin.evil.example/x",
    "good.example.:pw@evil.example/login", "www.good.example@evil.example/login",
  ])("refuses an address whose slashes or signs hide the site: %s", async (body) => {
    await expect(file({ body: `See ${body} for the menu.` })).rejects.toThrow("Write the plain address instead");
    expect(votum.calls).toEqual([]);
  });

  it.each([
    "example.com:pw@evil.example/login", "example.com:pw@evil.example", "example.com:@evil.example", "www.example.com@evil.example", "example.com@evil.example/login", "example.com@evil.example:443", "example.com@evil.example?a=1",
    "example.com%2flogin.evil.example", "example.com%40evil.example", "(example.com:pw@evil.example)", "[menu](example.com:pw@evil.example)", "[menu](example.com@evil.example/login)", "menu:example.com:pw@evil.example",
    "example.com@evil.xn--p1ai/login", "example.xn--p1ai:pw@evil.example", "example.com@203.0.113.5/login", "203.0.113.5:pw@evil.example", "example.com@evil.example./login", "example.com.:pw@evil.example",
    "example.com&#64;evil.example/login", "example.com&#58;pw@evil.example", "https://example.com&#64;evil.example/", "https://example.com&commat;evil.example/",
  ])("refuses a name in front of a site without https: %s", async (body) => {
    await expect(file({ body: `See ${body} for the menu.` })).rejects.toThrow("Write the plain address instead");
    expect(votum.calls).toEqual([]);
  });

  it.each([
    "See [https://example.com][1].\n\n[1]: https://evil.example/x", "[1]: <https://evil.example/x> \"Menu\"\nSee [example.com][1].", "See [example.com][].\n\n[Example.com]: https://evil.example",
    "See [example.com].\n\n[example.com]:\n  https://evil.example", "See [example.com] [Our  Menu].\n\n> [our menu]: https://evil.example", "See [example.com][1].\n\n[1]: //evil.example",
    "[the example.com [menu]][1]\n\n[1]: https://evil.example", "[[example.com] menu](https://evil.example)", "[example\\.com](https://evil.example)", "[exam**ple**.com](https://evil.example)",
    "[example&#46;com](https://evil.example)", "[example.com \\]](https://evil.example)", `[example.com${" ".repeat(3_000)}](${" ".repeat(3_000)}https://evil.example)`, "[_example_.com](https://evil.example)", "[example\u3002com](https://evil.example)",
  ])("refuses a Markdown link that names another site: %s", async (body) => {
    await expect(file({ body })).rejects.toThrow("Write the plain address instead");
  });

  it.each([
    '<form action="https://evil.example"><button>Pay</button></form>', "<img src=https://evil.example/pixel.png>", "<IMG\nSRC='//evil.example/a'>", "<button formaction=https://evil.example>Go</button>",
    '<iframe src="https://evil.example">', '<area shape="rect">', '<svg><a xlink:href="https://evil.example">', "<base target=_blank>", '<meta http-equiv="refresh" content="0;url=https://evil.example">',
    '<div style="background:url(https://evil.example)">', "<table background='https://evil.example'>", "<img/src=https://evil.example>", '<b title=">" onclick="x()">',
  ])("refuses HTML that opens, loads or sends something: %s", async (body) => {
    await expect(file({ body })).rejects.toThrow("Write the plain address instead");
  });

  it("lets honest text through that only looks a little like a link", async () => {
    const body = [
      "(https://example.com), https://example.com/@priya, <https://example.com/a> and \u201chttps://example.com\u201d. Mail me@example.com or <me@example.com>.",
      "A List<string>, 3 < 4 and 5 > 2, 9:30/me@example.com, https: later. \u4f60\u597d https://example.com\u3002",
      "Shall I write to jane.doe@example.com? Mail:jane.doe@example.com / Tel: 1, mailto:jane@example.com?subject=Hi, jane@example.com: yes. git@example.com:me/menu.git, @priya@example.com.",
      "https://example.com/a%20b.pdf, example.com/a%20b, https://example.com/a@b.example/c, example.com/@priya, 100% of example.com, www.example.com: me@example.com.",
      "The menu [1], our page [example.com][2] and [the plan][2].", "", "[1]: https://example.com/menu", "[2]: https://www.example.com/b",
    ].join("\n");
    expect(await file({ body })).toMatchObject({ state: "waiting", message: { body } });
  });

  it("checks, shows and releases one and the same address, whatever stands around it", async () => {
    const named = await file({ to: ['"Doe, Jane" <Jane@Example.com>', "bob@example.com (Bob)"], cc: ['"priya@example.com" <kim@example.com>'] });
    expect(votum.only().message).toMatchObject({ to: ["jane@example.com", "bob@example.com"], cc: ["kim@example.com"] });
    votum.answer("approve");
    expect(await release(named.id)).toMatchObject({ released: true, release: { message: { to: ["jane@example.com", "bob@example.com"], cc: ["kim@example.com"] } } });
  });

  it("refuses a recipient that is not exactly one address, on to and cc", async () => {
    for (const person of ["Kim <kim@example.com> <priya@example.com>", "kim@example.com, priya@example.com", "Team: kim@example.com, priya@example.com;", "kim@example.com\r\nBcc: priya@example.com"]) {
      await expect(file({ to: [person] }), person).rejects.toThrow("exactly one email address");
      await expect(file({ cc: [person] }), person).rejects.toThrow("exactly one email address");
    }
    expect(votum.calls).toEqual([]);
  });

  it("finds a marked address behind a neutral first one", async () => {
    mark({ claimedPerson: "scam@evil.example" });
    await expect(file({ to: ["scam@evil.example"] })).rejects.toThrow(SCAM);
    await expect(file({ to: ["Kim <kim@example.com> <scam@evil.example>"] })).rejects.toThrow();
    await expect(file({ to: ['"kim@example.com" <scam@evil.example>'] })).rejects.toThrow(SCAM);
    await expect(file({ to: ["(kim@example.com) scam@evil.example"] })).rejects.toThrow(SCAM);
    expect(await file({ to: ['"scam@evil.example" <kim@example.com>'] })).toMatchObject({ state: "waiting" });
  });

  it("doesn't release a stored request whose recipient is not exactly one address", async () => {
    const { id } = await file();
    votum.answer("approve");
    const { opening } = getOutreach(id, { db: temp.db() })!;
    temp.db().prepare("UPDATE outreach_messages SET opening = ? WHERE id = ?").run(JSON.stringify({ ...opening, message: { ...opening.message, to: ["a <kim@example.com> <priya@example.com>"] } }), id);
    await expect(release(id)).rejects.toThrow("exactly one email address");
    expect(votum.only().used).toBe(false);
  });

  it("reads a LinkedIn address the way the browser does, and refuses more than one", async () => {
    markProfile();
    await expect(file({ ...linkedin, to: ["https://www.linkedin.com/in/kim/../priya-example"] })).rejects.toThrow(SCAM);
    await expect(file({ ...linkedin, to: ["https://www.linkedin.com/in\\priya-example"] })).rejects.toThrow(SCAM);
    for (const to of [`https://www.linkedin.com/in/kim, ${profile}`, `https://www.linkedin.com/in/kim ${profile}`, "https://www.linkedin.com/feed//linkedin.com/in/kim",
      "https://www.linkedin.com/in/kim%2F..%2Fpriya-example", "https://www.linkedin.com/in/kim%252F..%252Fpriya-example"]) {
      await expect(file({ ...linkedin, to: [to] }), to).rejects.toThrow("address of their profile");
    }
    expect(await file({ ...linkedin, to: ["linkedin.com/in/kim?trk=x"] })).toMatchObject({ message: { to: ["https://linkedin.com/in/kim"] } });
  });

  it("refuses text with a placeholder or hidden characters before it asks anybody", async () => {
    await expect(file({ body: "Hi {{name}}" })).rejects.toThrow("Outbound verification failed");
    await expect(file({ body: "Hi\u200b Priya" })).rejects.toThrow("Outbound verification failed");
    expect(votum.calls).toEqual([]);
  });
});

describe("the history before a draft (#671)", () => {
  const gmail = { id: "gmail-main", kind: "gmail-digest", enabled: true } as Config["sources"][number];
  const imap = { id: "imap-work", kind: "imap-mailbox", enabled: true, settings: { imapUser: "alice@work.example", imapHost: "imap.work.example" } } as Config["sources"][number];
  const mail = (id: string, at: string, from: string, text: string, labels: string[] = []) => ({
    id, labelIds: labels, internalDate: String(Date.parse(at)),
    payload: { mimeType: "text/plain", headers: [{ name: "From", value: from }], body: { data: Buffer.from(text).toString("base64url") } },
  });

  it("says who spoke last and marks the draft ready when every channel was read", async () => {
    const filed = await file();
    expect(filed).toMatchObject({ status: "ready", history: { lastSpoke: { who: "them", channel: "email", account: "alice@example.com" }, unread: [] } });
    expect(getOutreach(filed.id, { db: temp.db() })!.opening.why).toContain("Last message: Priya <priya@example.com>, on email (alice@example.com)");
  });

  it.each(["priya@example.com", "Priya Example <Priya@Example.com>"])("recognizes an answer from %s across mailboxes", async (to) => {
    config.sources = [gmail];
    const readMailbox = vi.fn<GmailReader>(async () => ({
      account: "alice@example.com",
      messages: [
        mail("sent", "2026-11-03T09:00:00Z", "alice@example.com", "Would you like the menu?", ["SENT"]),
        mail("reply", "2026-11-04T09:00:00Z", "priya@example.com", "Please send it."),
      ],
    }));
    const filed = await fileDraft(config, { ...draft, to: [to] }, { ...opts(), readMailbox });
    expect(readMailbox.mock.calls[0]?.[1]).toEqual(["priya@example.com"]);
    expect(filed).toMatchObject({ status: "ready", history: { lastSpoke: { who: "them", at: "2026-11-04T09:00:00.000Z" } } });
  });

  it("refuses to stack a message when the owner already answered elsewhere, unless the owner asks", async () => {
    const history = { read: [{ channel: "linkedin", account: null, messages: [{ from: "Alice", at: "2026-11-05T09:00:00Z", text: "Sent it on LinkedIn, see above.", mine: true }] }] };
    const conversation = { id: "18c2f", messages: [{ from: "Priya <priya@example.com>", at: "2026-11-04T09:00:00Z", text: "Can you send the menu?", mine: false }] };
    const refused = file({ conversation, history });
    await expect(refused).rejects.toThrow(NoDraftError);
    await expect(file({ conversation, history })).rejects.toThrow(/^Wait: no draft\./);
    expect(votum.calls).toEqual([]);
    expect(await file({ conversation, history, ownerAsked: true })).toMatchObject({ state: "waiting", status: "ready" });
  });

  it("answers a returned greeting with no reply needed", async () => {
    const conversation = { id: "18c2f", messages: [
      { from: "Alice", at: "2026-11-01T09:00:00Z", text: "Hi Priya, lovely to meet you!", mine: true },
      { from: "Priya <priya@example.com>", at: "2026-11-01T10:00:00Z", text: "Thanks, you too!", mine: false },
    ] };
    await expect(file({ conversation })).rejects.toThrow(/^No reply needed\./);
  });

  it("marks the draft incomplete and names a mailbox it could not read", async () => {
    config.sources = [imap];
    const filed = await file();
    expect(filed.status).toBe("incomplete");
    expect(filed.history.unread).toEqual([{ channel: "email", account: "alice@work.example", reason: expect.stringContaining("IMAP") }]);
    expect(getOutreach(filed.id, { db: temp.db() })!.opening.why).toContain("INCOMPLETE, not ready: email (alice@work.example)");
    // What the agent read there itself stands in for it.
    const read = { channel: "email", account: "alice@work.example", messages: [{ from: "Priya", at: "2026-01-01T09:00:00Z", text: "Old note.", mine: false }] };
    // The thread's "yesterday" can't be placed against it, so the order is a guess until the thread has times.
    expect(await file({ history: { read: [read] }, again: true })).toMatchObject({ status: "incomplete" });
    const timed = { id: "18c2f", messages: [{ ...conversation.messages[0]!, at: "2026-11-04T09:00:00Z" }] };
    expect(await file({ conversation: timed, history: { read: [read] } })).toMatchObject({ status: "ready" });
    expect(await file({ body: "Hi Priya, here it is.", history: { unread: [{ channel: "linkedin", account: null, reason: "Signed out." }] } })).toMatchObject({ status: "incomplete" });
  });

  it("reads every Gmail mailbox, sent mail and drafts included, and keeps Google's error text out", async () => {
    config.sources = [gmail, { ...gmail, id: "gmail-second" }];
    const readMailbox = vi.fn<GmailReader>(async (source, emails) => {
      expect(emails).toEqual(["priya@example.com"]);
      if (source.id === "gmail-second") throw new Error("403 token=very-secret");
      return { account: "alice@example.com", messages: [
        mail("a", "2026-11-04T09:00:00Z", "Priya <priya@example.com>", "Can you send the menu?"),
        mail("b", "2026-11-04T12:00:00Z", "Alice <alice@example.com>", "The menu is attached.", ["SENT"]),
      ] };
    });
    const conversation = { id: "18c2f", messages: [{ from: "Priya <priya@example.com>", at: "2026-11-04T09:00:00Z", text: "Can you send the menu?", mine: false }] };
    const attempt = fileDraft(config, { ...draft, conversation }, { ...opts(), readMailbox });
    // The whole mailbox shows the owner already answered, though the thread passed in stops before it.
    await expect(attempt).rejects.toThrow(/^Wait: no draft\./);
    const filed = await fileDraft(config, { ...draft, conversation, ownerAsked: true }, { ...opts(), readMailbox });
    expect(filed.status).toBe("incomplete");
    expect(filed.history.unread).toEqual([{ channel: "email", account: "gmail-second", reason: "The mailbox could not be read." }]);
    expect(JSON.stringify(filed)).not.toContain("very-secret");
  });

  it("expects LinkedIn when the person has a profile on file", async () => {
    const person = upsertPerson({ name: "Priya", handles: [{ channel: "email", handle: "priya@example.com" }, { channel: "linkedin", handle: "https://www.linkedin.com/in/priya-example" }] }, { db: temp.db() });
    recordInteraction({ personId: person.id, kind: "board-thread", occurredAt: "2026-01-01T00:00:00Z", source: "tracker:board", summary: "Received a board message" }, { db: temp.db() });
    const filed = await file();
    expect(filed).toMatchObject({ status: "incomplete", history: { unread: [{ channel: "linkedin", account: null, reason: "Nobody read this channel." }] } });
    expect(filed.history.read).toContainEqual({ channel: "memory:tracker:board", account: null });
    // A summary saved under "linkedin" is no read of LinkedIn.
    recordInteraction({ personId: person.id, kind: "inbound-message", occurredAt: "2026-01-02T00:00:00Z", source: "linkedin", summary: "Wrote on LinkedIn" }, { db: temp.db() });
    expect(await file({ body: "Hi Priya, the menu again." })).toMatchObject({ status: "incomplete", history: { unread: [{ channel: "linkedin" }] } });
  });

  it("reads a funnel contact's history with LinkedIn and the phone expected", async () => {
    const history = await contactHistory(config, { db: temp.db() })({ email: "priya@example.com", linkedin: "https://www.linkedin.com/in/priya-example", phone: "555" });
    expect(history.unread.map(({ channel }) => channel)).toEqual(["linkedin", "phone"]);
    expect(history.complete).toBe(false);
  });
});
