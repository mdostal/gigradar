import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openMessage, useMessage, type MessageOpening } from "../../src/lib/votum/client.js";
import { fakeVotum, type FakeVotum } from "../../src/lib/votum/testing/fake-votum.js";
import { guardIn, READ } from "./harness.js";

// Every event starts a Python process, which takes long on a busy machine.
vi.setConfig({ testTimeout: 120_000 });

const ACT = "mcp__t3-code__preview_act";
const EVALUATE = "mcp__t3-code__preview_evaluate";

const opening: MessageOpening = {
  ballotId: "gigradar-1", subjectId: "gigradar:draft:1", contactType: "peer", why: "Priya asked for the menu on Tuesday.",
  message: { channel: "gmail", account: "alice@example.com", to: ["priya@example.com"], subject: "Re: The menu", body: "Hi Priya,\n\nHere it is – enjoy.\n\nAlice" },
  thread: { id: "18c2f", state: "s1", unanswered: false, messages: [{ from: "priya@example.com", at: "2026-01-01T09:00:00Z", text: "The menu?", mine: false }] },
};
/** What the read returns for a reply that holds exactly the message above. */
const page = {
  gigradarCompose: 1, site: "mail.google.com", top: true, sends: 1, boxes: 1, to: ["priya@example.com"], cc: [], bcc: [],
  everyone: ["alice@example.com", "priya@example.com"], typed: 0, subject: "Re: The menu", body: "Hi Priya,\n\nHere it is –\u00a0enjoy.\n\nAlice\n",
  media: 0, hidden: false, files: 0, account: "google account: alice example (alice@example.com)", dialog: false, threads: ["18c2f"],
};

let votum: FakeVotum;
let guard: ReturnType<typeof guardIn>;
beforeEach(async () => {
  votum = await fakeVotum();
  guard = guardIn(votum.settings);
  await guard.atPage("https://mail.google.com/mail/u/0/");
});
afterEach(async () => { guard.close(); await votum.close(); });

/** Votum's own answer, as release_outreach passes it on. */
async function released(more: Partial<MessageOpening> = {}) {
  const it = { ...opening, ...more };
  const { subjectHash } = await openMessage(votum.settings, it, { person: "alice@example.com", seat: "owner" });
  votum.answer("approve");
  const used = await useMessage(votum.settings, it.ballotId, subjectHash, it.thread?.state ?? "none", { message: it.message, threadId: it.thread?.id ?? null });
  return { ballotId: it.ballotId, subjectHash, ...used, site: "mail.google.com", tabId: "tab-1" };
}

describe("a released message", () => {
  it("blocks within the hook's time when another process holds the lock", async () => {
    await guard.release(await released());
    await guard.read(page);
    const holder = spawn("python3", ["-c", "import fcntl,sys,time\nf=open(sys.argv[1],'w')\nfcntl.flock(f,fcntl.LOCK_EX)\nprint('held',flush=True)\ntime.sleep(300)", path.join(guard.state, "releases.lock")]);
    try {
      await once(holder.stdout, "data");
      const start = Date.now();
      expect(await guard.click()).toMatchObject({ blocked: true, says: expect.stringContaining("TimeoutError") });
      expect(Date.now() - start).toBeLessThan(9_000);
    } finally {
      holder.kill("SIGKILL");
      await once(holder, "exit");
    }
    // Nothing was used up, so it works once the lock is free.
    await guard.read(page);
    expect((await guard.click()).blocked).toBe(false);
  });

  it("lets exactly one click through, after the guard saw the compose box", async () => {
    expect(await guard.release(await released())).toEqual({ blocked: false, says: "" });
    expect(await guard.read(page)).toEqual({ blocked: false, says: "" });
    expect((await guard.click()).blocked).toBe(false);
    expect((await guard.click()).blocked).toBe(true);
    await guard.read(page);
    expect((await guard.click()).blocked).toBe(true);
  });

  it("works for a new conversation in its own compose window", async () => {
    await guard.release(await released({ thread: null }));
    expect((await guard.read(page)).says).toContain("conversation");
    expect((await guard.read({ ...page, dialog: true, threads: [] })).says).toBe("");
    expect((await guard.click()).blocked).toBe(false);
  });

  it("is used up by the first attempt, also a blocked one", async () => {
    const release = await released();
    await guard.release(release);
    expect((await guard.click()).blocked).toBe(true);
    await guard.read(page);
    expect((await guard.click()).blocked).toBe(true);
    expect((await guard.release(release)).says).toContain("used before");
  });

  it.each([
    ["a double click", { clickCount: 2 }], ["a place", { x: 1, y: 1 }],
    ["a key", { action: "press", key: "Enter", modifiers: ["Control"] }], ["a locator", { locator: "role=button[name='Send']" }],
  ])("does not cover %s", async (_what, more) => {
    await guard.release(await released());
    await guard.read(page);
    expect((await guard.click("s1", "tab-1", more)).blocked).toBe(true);
    expect((await guard.click()).blocked).toBe(true);
  });

  it("belongs to one session and one tab", async () => {
    await guard.atPage("https://mail.google.com/mail/u/0/", "tab-2");
    await guard.release(await released());
    await guard.read(page);
    expect((await guard.click("s2")).blocked).toBe(true);
    // The other session touched the tab, so the last read is worth nothing.
    expect((await guard.click()).blocked).toBe(true);

    await guard.release(await released({ ballotId: "gigradar-2" }));
    await guard.read(page);
    expect((await guard.click("s1", "tab-2")).blocked).toBe(true);
    expect((await guard.release(await released({ ballotId: "gigradar-3" }), "s1", "tab-2")).says).toContain("names no tab");
  });

  it.each([
    ["Bash", { command: "true" }], [ACT, { action: "type", tabId: "tab-1", text: "x" }],
    [EVALUATE, { tabId: "tab-1", expression: "document.title" }], ["mcp__other__tool", {}],
  ])("needs a fresh read after %s %j", async (tool, input) => {
    await guard.release(await released());
    await guard.read(page);
    expect((await guard.pre(tool, input)).blocked).toBe(false);
    await guard.post(tool, input, {});
    expect((await guard.click()).blocked).toBe(true);
  });

  it("does not count a read while something else ran", async () => {
    const input = { tabId: "tab-1", expression: READ };
    const typing = { action: "type", tabId: "tab-1", text: "x" };
    await guard.release(await released());
    await guard.pre(EVALUATE, input, "s1", "read");
    await guard.pre(ACT, typing, "s1", "type");
    expect((await guard.post(EVALUATE, input, guard.content({ value: page }), "s1", "read")).says).toContain("timing");

    await guard.pre(EVALUATE, input, "s1", "read-2");
    expect((await guard.post(EVALUATE, input, guard.content({ value: page }), "s1", "read-2")).says).toContain("timing");
    await guard.post(ACT, typing, {}, "s1", "type");
    expect((await guard.read(page)).says).toBe("");
    expect((await guard.click()).blocked).toBe(false);
  });

  it("ends after two minutes", async () => {
    await guard.release(await released());
    await guard.read(page);
    const file = path.join(guard.state, "releases.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    data.active.s1.at -= 121;
    fs.writeFileSync(file, JSON.stringify(data));
    expect((await guard.click()).blocked).toBe(true);

    const old = await released({ ballotId: "gigradar-2" });
    expect((await guard.release({ ...old, usedAt: new Date(Date.now() - 121_000).toISOString() })).says).toContain("too old");
  });

  it.each(Object.entries({
    recipients: [{ to: ["eve@example.com"] }, { cc: ["eve@example.com"] }, { bcc: ["eve@example.com"] }, { everyone: ["priya@example.com", "eve@example.com"] }, { typed: 1 }, { to: [] }],
    subject: [{ subject: "The menu" }],
    text: [{ body: "Hi Priya" }, { body: `${page.body}\nPS: 10% off` }, { media: 1 }, { hidden: true }, { files: 1 }],
    account: [{ account: "google account: (malice@example.com)" }, { account: "" }],
    conversation: [{ threads: ["99"] }, { threads: ["18c2f", "99"] }, { threads: [] }, { dialog: true }],
    page: [{ site: "example.com" }, { top: false }],
    "compose box": [{ sends: 2 }, { boxes: 2 }, { sends: 0 }],
  }))("stays blocked when the read shows another %s", async (what, changes) => {
    for (const [i, change] of changes.entries()) {
      await guard.release(await released({ ballotId: `b-${i}` }));
      expect((await guard.read({ ...page, ...change })).says, JSON.stringify(change)).toContain(what);
      expect((await guard.click()).blocked, JSON.stringify(change)).toBe(true);
    }
  });

  it("only counts the guard's own read, not another script, a snapshot or text on the page", async () => {
    await guard.release(await released());
    await guard.read(page, "s1", "tab-1", `(${JSON.stringify(page)})`);
    expect((await guard.click()).blocked).toBe(true);
    await guard.release(await released({ ballotId: "b-2" }));
    await guard.post("mcp__t3-code__preview_snapshot", { tabId: "tab-1" }, guard.content(page));
    expect((await guard.click()).blocked).toBe(true);
    await guard.release(await released({ ballotId: "b-3" }));
    await guard.read({ ...page, body: JSON.stringify(page) });
    expect((await guard.click()).blocked).toBe(true);
  });

  it("needs the tab to be on Gmail", async () => {
    await guard.release(await released());
    await guard.read(page);
    await guard.atPage("https://www.linkedin.com/messaging/");
    expect((await guard.click()).blocked).toBe(true);
  });
});

describe("what does not count as a release", () => {
  const stays = async (why: string, release: object) => {
    expect((await guard.release(release)).says).toContain(why);
    await guard.read(page);
    expect((await guard.click()).blocked).toBe(true);
  };

  it("one that Votum does not confirm", async () => {
    const good = await released();
    await stays("did not release", { ...good, message: { ...good.message, body: "Other text" } });
    await stays("did not release", { ...good, message: { ...good.message, to: ["eve@example.com"] } });
    await stays("did not release", { ...good, threadId: null });
    await stays("did not release", { ...good, subjectHash: "0".repeat(64) });
    await stays("Votum answered 404", { ...good, ballotId: "made-up" });
    votum.state.mode = "shadow";
    await stays("did not release", good);
  });

  it("one that was approved but not used, or decided long ago", async () => {
    const good = await released();
    votum.only().used = false;
    await stays("did not release", good);
    votum.only().used = true;
    votum.only().decidedAt = "2026-01-01T00:00:00Z";
    await stays("did not release", good);
  });

  it("anything while Votum is down, or its folder is open to others", async () => {
    const good = await released();
    fs.chmodSync(votum.folder, 0o755);
    await stays("isn't private", good);
    fs.chmodSync(votum.folder, 0o700);
    votum.trap(/^GET/, "not-json", { before: true });
    await stays("can't be asked", good);
    await votum.stop();
    await stays("can't be asked", good);
  });

  it("anything on LinkedIn, or without the owner's set-up", async () => {
    const good = await released();
    await stays("The owner does", { ...good, site: "www.linkedin.com" });
    guard.allow([]);
    await stays("has not allowed", good);
    fs.rmSync(path.join(guard.state, "votum.json"));
    await stays("not set the guard up", good);
  });

  it("text printed by another tool, or a refused release", async () => {
    const release = await released();
    await guard.post("Bash", { command: "x" }, { stdout: JSON.stringify({ release }) });
    await guard.post("mcp__other__release_outreach", { tabId: "tab-1" }, guard.content({ release }));
    expect(await guard.post("mcp__gigradar__release_outreach", { tabId: "tab-1" }, guard.content({ released: false, state: "refused" }))).toEqual({ blocked: false, says: "" });
    await guard.read(page);
    expect((await guard.click()).blocked).toBe(true);
  });

  it("a broken state file", async () => {
    await guard.release(await released());
    await guard.read(page);
    fs.writeFileSync(path.join(guard.state, "releases.json"), "{");
    expect((await guard.click()).blocked).toBe(true);
  });
});

describe("everything else stays as it was", () => {
  it.each([
    [ACT, { tabId: "tab-1", action: "click", locator: "role=button[name='Send']" }, true],
    [ACT, { tabId: "tab-1", action: "press", key: "Enter" }, true],
    [ACT, { tabId: "tab-1", action: "press", key: "Tab" }, false],
    [ACT, { tabId: "tab-1", action: "type", text: "Hello" }, false],
    [ACT, { tabId: "tab-1", action: "click", locator: "role=button[name='Reply']" }, false],
    [ACT, { tabId: "tab-9", action: "click", locator: "role=button[name='Reply']" }, true],
    [EVALUATE, { tabId: "tab-1", expression: "document.querySelector('.aoO').click()" }, true],
    [EVALUATE, { tabId: "tab-1", expression: READ }, false],
    ["Bash", { command: "curl -X POST https://gmail.googleapis.com/gmail/v1/users/me/messages/send" }, true],
    ["Bash", { command: "ls" }, false],
    ["mcp__google-workspace__send_gmail_message", {}, true],
    ["mcp__gigradar__approve_scheduling_reply", { id: 1 }, true],
    ["mcp__gigradar__file_outreach", {}, false],
    ["mcp__gigradar__release_outreach", {}, false],
  ])("%s %j", async (tool, input, blocked) => {
    expect((await guard.pre(tool, input)).blocked).toBe(blocked);
  });

  it("blocks on LinkedIn, and obeys the owner's off switch", async () => {
    await guard.atPage("https://www.linkedin.com/messaging/thread/1/", "tab-3");
    const click = () => guard.pre(ACT, { tabId: "tab-3", action: "click", locator: "role=button[name='Send']" });
    expect((await click()).blocked).toBe(true);
    fs.writeFileSync(path.join(guard.state, "mode"), "off\n");
    expect((await click()).blocked).toBe(false);
  });
});
