import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkMessage, openMessage, reportMessage, useMessage, votumHealth, waitForMessage, VotumError, type MessageOpening } from "../client.js";
import { fakeVotum, type FakeVotum } from "../testing/fake-votum.js";

const approver = { person: "alice@example.com", seat: "owner" };
const opening: MessageOpening = {
  ballotId: "b-1", subjectId: "gigradar:draft:1", contactType: "peer", why: "Priya asked for the menu on Tuesday.",
  message: { channel: "email", account: "alice@example.com", to: ["priya@example.com"], subject: "The menu", body: "Hi Priya, here it is." },
  thread: { id: "t-7", state: "s1", unanswered: false, messages: [{ from: "priya@example.com", at: "2026-01-01T09:00:00Z", text: "The menu?", mine: false }] },
};
const expected = { message: opening.message, threadId: "t-7" };

let votum: FakeVotum;
beforeEach(async () => { votum = await fakeVotum(); });
afterEach(() => votum.close());

const open = () => openMessage(votum.settings, opening, approver);
const kindOf = (work: Promise<unknown>) => work.then(() => "no error", (e: unknown) => e instanceof VotumError ? `${e.kind}:${e.code}` : String(e));

describe("the Votum client", () => {
  it("opens, waits, uses once and records the result", async () => {
    const { subjectHash, live } = await open();
    expect(live).toBe(true);
    expect(await checkMessage(votum.settings, "b-1", subjectHash)).toEqual({ state: "waiting" });
    expect(await kindOf(useMessage(votum.settings, "b-1", subjectHash, "s1", expected))).toBe("refused:not-approved");
    setTimeout(() => votum.answer("approve"), 30);
    expect(await waitForMessage(votum.settings, "b-1", subjectHash, 5_000, 10)).toEqual({ state: "approved" });
    expect(await useMessage(votum.settings, "b-1", subjectHash, "s1", expected)).toMatchObject(expected);
    expect(await kindOf(useMessage(votum.settings, "b-1", subjectHash, "s1", expected))).toBe("refused:already-used");
    await reportMessage(votum.settings, "b-1", { outcome: "sent", reference: "m-1" });
    expect(votum.only().result).toMatchObject({ outcome: "sent" });
  });

  it("gives the owner's reason, and ends when nobody answered in time", async () => {
    const { subjectHash } = await open();
    votum.answer("reject", "Too long");
    expect(await checkMessage(votum.settings, "b-1", subjectHash)).toEqual({ state: "refused", reason: "Too long" });
    votum.only().over = "approval-expired";
    votum.answer("approve");
    expect(await checkMessage(votum.settings, "b-1", subjectHash)).toEqual({ state: "ended", reason: "approval-expired" });
  });

  it("never calls a shadow answer approved", async () => {
    votum.state.mode = "shadow";
    const { subjectHash, live } = await open();
    votum.answer("approve");
    expect(live).toBe(false);
    expect(await checkMessage(votum.settings, "b-1", subjectHash)).toEqual({ state: "ended", reason: "shadow-mode" });
    expect(await kindOf(useMessage(votum.settings, "b-1", subjectHash, "s1", expected))).toBe("refused:shadow-mode");
  });

  it("ends the approval when the conversation changed", async () => {
    const { subjectHash } = await open();
    votum.answer("approve");
    expect(await kindOf(useMessage(votum.settings, "b-1", subjectHash, "s2", expected))).toBe("refused:thread-changed");
    expect(await kindOf(useMessage(votum.settings, "b-1", subjectHash, "s1", expected))).toBe("refused:thread-changed");
  });

  it("calls every lost or strange answer to a use unknown", async () => {
    const { subjectHash } = await open();
    votum.answer("approve");
    const released = { message: opening.message, threadId: "t-7", usedAt: "2026-01-01T10:00:00Z" };
    for (const reply of [
      "hang-up" as const, "not-json" as const,
      { status: 500, json: { error: { code: "write-failed" } } },
      { status: 503, json: { error: { code: "busy" } } },
      { status: 200, json: {} },
      { status: 201, json: released },
      { status: 302, json: released },
      { status: 200, json: { ...released, message: { ...opening.message, body: "Other text" } } },
      { status: 200, json: { ...released, threadId: null } },
      { status: 409, json: "no" },
    ]) {
      votum.trap(/use$/, reply, { before: true });
      expect(await kindOf(useMessage(votum.settings, "b-1", subjectHash, "s1", expected)), JSON.stringify(reply)).toMatch(/^unknown:/);
    }
  });

  it("does not take an answer about another ballot, or a state it doesn't know", async () => {
    const { subjectHash } = await open();
    const good = { ballotId: "b-1", subjectHash, mode: "live", state: "decided", outcome: true };
    for (const json of [{ ...good, ballotId: "b-2" }, { ...good, subjectHash: "f".repeat(64) }, { ...good, state: "error" }, { ...good, outcome: "true" }, null]) {
      votum.trap(/^GET/, { status: 200, json });
      expect(await kindOf(checkMessage(votum.settings, "b-1", subjectHash))).toBe("unknown:bad-answer");
    }
  });

  it("is unreachable when Votum is down, and sends no token", async () => {
    await votum.stop();
    expect(await kindOf(open())).toMatch(/^unreachable:/);
    expect(await votumHealth(votum.settings.socket)).toMatchObject({ ok: false });
  });

  it("refuses a folder, socket or token file that others could use", async () => {
    expect(await votumHealth(votum.settings.socket)).toEqual({ ok: true });
    fs.chmodSync(votum.folder, 0o755);
    expect(await kindOf(open())).toBe("unreachable:shared-path");
    fs.chmodSync(votum.folder, 0o700);

    const link = path.join(votum.root, "link.service");
    fs.symlinkSync(votum.folder, link);
    expect(await kindOf(openMessage({ ...votum.settings, socket: path.join(link, "votum.sock") }, opening, approver))).toBe("unreachable:shared-path");

    fs.chmodSync(votum.root, 0o777);
    expect(await kindOf(open())).toBe("unreachable:shared-path");
    fs.chmodSync(votum.root, 0o700);

    fs.chmodSync(votum.settings.socket, 0o666);
    expect(await kindOf(open())).toBe("unreachable:shared-path");
    fs.chmodSync(votum.settings.socket, 0o600);

    fs.chmodSync(votum.settings.openerFile, 0o644);
    expect(await kindOf(open())).toBe("unreachable:bad-token-file");
    expect(votum.calls).toEqual(["GET /health"]);
  });
});
