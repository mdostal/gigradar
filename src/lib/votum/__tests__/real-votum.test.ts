// The client, the drafts and the guard against the real Votum. Runs only with
//   GIGRADAR_VOTUM_REPO=<a checkout of mdostal/votum> npx vitest run src/lib/votum
// It starts that Votum on a free port with its own store and policy in a new
// temp folder, and a stand-in for the passkey check. Everyone here is invented.
import { spawn, type ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { guardIn } from "../../../../guard/__tests__/harness.js";
import { getOutreach } from "../../outreach/approval.js";
import { fileDraft, readDraft, recordDraftResult, releaseDraft, type DraftInput } from "../../outreach/drafts.js";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import type { Config } from "../../types.js";
import { canonicalJson, sha256, useMessage, votumHealth } from "../client.js";

const repo = process.env.GIGRADAR_VOTUM_REPO;
const PERSON = "alice@example.com";
const temp = useTempDb("real-votum");

describe.skipIf(!repo)("against the real Votum", () => {
  let dir: string, config: Config, server: ChildProcess, guard: ReturnType<typeof guardIn>, relayToken: string;
  const socket = () => path.join(dir, "ledger.jsonl.service", "votum.sock");
  const env = () => ({ ...process.env, NODE_OPTIONS: "", VOTUM_STORE: path.join(dir, "ledger.jsonl"), VOTUM_POLICIES: path.join(dir, "policies") });
  const cli = (...args: string[]) => execFileSync(process.execPath, [path.join(repo!, "src/cli/votum.ts"), ...args], { env: env(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const token = (scope: string) => {
    const file = path.join(dir, `${scope}.token`);
    fs.writeFileSync(file, cli("token", "issue", "--scope", scope, "--expires-in", "3600"), { mode: 0o600 });
    return file;
  };
  const policy = (mode: string) => fs.writeFileSync(path.join(dir, "policies", "message-send.json"), JSON.stringify({
    ...JSON.parse(fs.readFileSync(path.join(repo!, "policies/message-send.json"), "utf8")), mode,
    seats: [{ id: "owner", holder: "person", rule: "must-approve", voter: PERSON }], overruleBy: [PERSON],
  }));
  const start = async () => {
    server = spawn(process.execPath, [path.join(repo!, "src/cli/votum.ts"), "serve", "--port", "0"], { env: env(), stdio: "ignore" });
    for (let i = 0; i < 200 && !(await votumHealth(socket())).ok; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  };
  const stop = async () => { const gone = new Promise((resolve) => server.once("exit", resolve)); server.kill("SIGTERM"); await gone; };

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(process.env.GIGRADAR_VOTUM_DIR ?? os.tmpdir(), "run-"));
    fs.mkdirSync(path.join(dir, "policies"));
    policy("live");
    // Says yes only to exactly what was signed, as a passkey does.
    const verifier = path.join(dir, "verifier.cjs");
    fs.writeFileSync(verifier, `const q = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
if (q.proof.signed !== q.payloadHash) process.exit(1);
console.log(JSON.stringify({ verified: true, payloadHash: q.payloadHash, person: q.person, userVerified: true }));`);
    fs.writeFileSync(path.join(dir, "verifiers.json"), JSON.stringify({ fake: { command: [process.execPath, verifier] } }), { mode: 0o600 });
    const openerFile = token("opener");
    relayToken = fs.readFileSync(token("relay"), "utf8");
    guard = guardIn({ socket: socket(), openerFile: token("reader") });
    config = { sources: [], groups: [], profile: { name: "Alice", roles: [], skills: [], timezone: "UTC" }, outreachApproval: { enabled: true, person: PERSON, socket: socket(), openerFile } };
    await start();
  }, 60_000);
  afterAll(async () => { if (!repo) return; await stop(); guard.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const relay = (method: string, url: string, body?: unknown, bearer = relayToken) => new Promise<any>((resolve, reject) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ socketPath: socket(), method, path: url, headers: { host: "localhost", authorization: `Bearer ${bearer}`, ...(text ? { "content-type": "application/json", "content-length": Buffer.byteLength(text) } : {}) } }, (res) => {
      let answer = "";
      res.setEncoding("utf8"); // An emoji can be split over two chunks.
      res.on("data", (chunk) => { answer += chunk; });
      res.on("end", () => (res.statusCode === 200 ? resolve(JSON.parse(answer)) : reject(new Error(answer))));
    });
    req.on("error", reject);
    req.end(text);
  });
  /** What Human Review does after the owner used their passkey. */
  async function person(choice: "approve" | "reject", reason?: string) {
    const { requests } = await relay("GET", "/v1/human-requests");
    const { requestHash, request } = await relay("GET", `/v1/human-requests/${requests.at(-1).requestHash}`);
    expect(requestHash).toBe(sha256(canonicalJson(request)));
    const signed = { requestHash, choice, person: PERSON, ...(reason ? { reason } : {}) };
    await relay("POST", "/v1/human-decisions", { format: "votum.human-decision/1", ...signed, decidedAt: new Date().toISOString(), proof: { type: "fake", signed: sha256(canonicalJson(signed)) } });
    return request;
  }

  const conversation = { id: "18c2f", messages: [{ from: "Priya <priya@example.com>", at: "2026-01-01 9:00", text: "Can you send the menu? – P", mine: false }] };
  const draft = (n: number, more: Partial<DraftInput> = {}): DraftInput => ({
    channel: "gmail", account: PERSON, to: [`priya${n}@example.com`], subject: "Re: The menu", body: `Hi Priya,\n\n"Menu" ${n} – here it is. 🍰\n\nAlice`,
    why: "Priya asked for the menu on Tuesday.", contactType: "existing-client", company: null, conversation: { ...conversation, id: `18c2f${n}` }, ...more,
  });
  const opts = () => ({ db: temp.db(), readGmail: vi.fn(async () => undefined) });
  const release = (id: number, now: DraftInput["conversation"], tabId = "tab-1") => releaseDraft(() => config, id, { conversation: now, tabId }, opts());

  it("asks, releases once, lets the guard check it, and records the result", async () => {
    const input = draft(1);
    const { id, state } = await fileDraft(config, input, opts());
    expect(state).toBe("waiting");
    expect((await fileDraft(config, input, opts())).id).toBe(id);
    expect(await release(id, input.conversation)).toMatchObject({ released: false, state: "waiting" });
    expect(await person("approve")).toMatchObject({ format: "votum.human-request/2", message: { body: input.body }, warnings: [] });

    const answer = await release(id, input.conversation);
    if (!answer.released) throw new Error(JSON.stringify(answer));
    expect(answer.release.message).toEqual({ channel: "gmail", account: PERSON, to: input.to, subject: input.subject, body: input.body });
    expect(await release(id, input.conversation)).toMatchObject({ released: false, state: "released" });

    await guard.atPage("https://mail.google.com/mail/u/0/");
    expect((await guard.release({ ...answer.release, message: { ...answer.release.message, body: "Other text" } })).says).toContain("did not release");
    expect((await guard.release(answer.release)).says).toBe("");
    expect((await guard.read({
      gigradarCompose: 1, site: "mail.google.com", top: true, sends: 1, boxes: 1, to: input.to, cc: [], bcc: [], everyone: input.to, typed: 0,
      subject: input.subject, body: input.body, media: 0, hidden: false, files: 0, account: `google account: (${PERSON})`, dialog: false, threads: ["18c2f1"],
    })).says).toBe("");
    expect((await guard.click()).blocked).toBe(false);
    expect((await guard.click()).blocked).toBe(true);

    expect(await recordDraftResult(config, id, "sent", { reference: "m-1" }, opts())).toMatchObject({ state: "sent" });
    const { items } = await relay("GET", "/v1/history?limit=1");
    expect(items[0]).toMatchObject({ state: "used", result: { outcome: "sent", reference: "m-1" } });
  });

  it("brings the refusal's reason back, and takes changed text as a new request", async () => {
    const input = draft(2, { conversation: null });
    const { id } = await fileDraft(config, input, opts());
    expect((await person("reject", "No menu yet")).newConversation).toBe(true);
    expect(await readDraft(config, id, opts())).toMatchObject({ state: "refused", reason: "No menu yet" });
    expect(await release(id, null)).toMatchObject({ released: false, state: "refused" });
    const next = await fileDraft(config, { ...input, body: "Hi Priya, the menu follows." }, opts());
    expect(next.state).toBe("waiting");
    await person("approve");
    expect(await release(next.id, null)).toMatchObject({ released: true, release: { threadId: null } });
  });

  it("takes a conversation that had to be cut, and shows what is missing", async () => {
    const messages = Array.from({ length: 1_100 }, (_, n) => ({ from: n ? `Priya ${"\u00e9".repeat(400)} <priya@example.com>` : "Bob", at: `2026-01-01 ${n}`, text: n % 50 ? "\ud83c\udf70 cake" : "\ud83c\udf70".repeat(20_000), mine: false }));
    await fileDraft(config, draft(5, { why: "w".repeat(1_000), conversation: { id: "18c2f5", messages } }), opts());
    const request = await person("reject", "Too long");
    expect(request.why).toMatch(/NOT SHOWN IN FULL: \d+ earlier messages of this conversation are not shown\./);
    expect(request.thread.messages[0].text).toMatch(/^\[GigRadar: \d+ earlier messages of this conversation are not shown: from "Bob" \(1\)/);
  });

  it("takes names with hidden characters, written out, and sends to the exact address", async () => {
    const names = ["\u{1F469}\u200d\u{1F4BB} Priya", "Pri\u200bya", "\u202eayirP", "Priya\u3164\u00a0", "\u2764\ufe0f\u0007 Priya", `${"\u200b".repeat(5_000)}Priya`];
    for (const [n, name] of names.entries()) {
      const conversation = { id: `18c2f5${n}`, messages: [{ from: `${name} <priya@example.com>`, at: "9:00\u202fPM\u200e", text: "I have a mandate for you.", mine: false }] };
      const input = draft(50 + n, { to: ["priya@example.com"], conversation, company: name.slice(0, 200), why: `${name.slice(0, 20)} asked for the menu.` });
      const { id } = await fileDraft(config, input, opts());
      const request = await person("approve");
      expect(request.warnings).not.toContain("hidden-characters");
      expect(request.thread.messages[0].from).toMatch(/\[U\+[0-9A-F]{4,6}\].*<priya@example\.com>$/u);
      expect(request.why).toMatch(/Last message: .*\[U\+[0-9A-F]{4,6}\]/u);
      expect(await release(id, conversation)).toMatchObject({ released: true, release: { message: { to: input.to } } });
    }
  });

  it("takes a joined emoji in a subject, exactly, and files anew what it refused before", async () => {
    const subject = "Re: \u{1F469}\u200d\u{1F4BB} The menu";
    const input = draft(70, { subject });
    // Stored by a version that didn't write out hidden characters: Votum refuses it.
    await expect(fileDraft({ ...config, outreachApproval: { ...config.outreachApproval!, socket: `${socket()}.none` } }, input, opts())).rejects.toThrow();
    temp.db().prepare("UPDATE outreach_messages SET opening = json_set(opening, '$.why', ?) WHERE id = (SELECT MAX(id) FROM outreach_messages)").run("Pri\u200bya asked for the menu.");
    const { id } = await fileDraft(config, input, opts());
    expect(getOutreach(id - 1, { db: temp.db() })).toMatchObject({ state: "ended", reason: "invalid-input" });
    const request = await person("approve");
    expect(request.message.subject).toBe(subject);
    expect(request.why).toContain("written out: Re: \u{1F469}[U+200D]\u{1F4BB} The menu");
    const released = await release(id, input.conversation);
    expect(released).toMatchObject({ released: true, release: { message: { subject } } });
  });

  it("ends an approval when the conversation changed or a newer text replaced it", async () => {
    const input = draft(3);
    const { id } = await fileDraft(config, input, opts());
    await person("approve");
    const changed = { ...input.conversation!, messages: [...conversation.messages, { from: "Priya", at: "now", text: "Never mind", mine: false }] };
    expect(await release(id, changed)).toMatchObject({ released: false, reason: "thread-changed" });
    expect(await release(id, input.conversation)).toMatchObject({ released: false, reason: "thread-changed" });

    const other = draft(4);
    const first = await fileDraft(config, other, opts());
    await person("approve");
    await fileDraft(config, { ...other, body: "Hi Priya, newer text." }, opts());
    expect(await release(first.id, other.conversation)).toMatchObject({ released: false, state: "ended", reason: "superseded" });
  });

  it("keeps the approval while a check fails, and releases once it passes", async () => {
    const input = draft(7);
    const { id } = await fileDraft(config, input, opts());
    await person("approve");
    const { ballotId, subjectHash } = temp.db().prepare("SELECT json_extract(opening, '$.ballotId') AS ballotId, subject_hash AS subjectHash FROM outreach_messages WHERE id = ?").get(id) as { ballotId: string; subjectHash: string };
    const check = async (status: "pass" | "fail") => {
      const url = `/v1/ballots/${ballotId}/evidence`;
      await relay("POST", url, { subjectHash, kind: "tone", status }, fs.readFileSync(config.outreachApproval!.openerFile, "utf8").trim());
    };
    await check("fail");
    expect(await release(id, input.conversation)).toMatchObject({ released: false, state: "waiting", reason: "check-failed" });
    await expect(useMessage(config.outreachApproval!, ballotId, subjectHash, "s", {} as any)).rejects.toMatchObject({ kind: "refused", code: "check-failed" });
    await check("pass");
    expect(await release(id, input.conversation)).toMatchObject({ released: true });
  });

  it("releases nothing while Votum is stopped, down or in shadow mode", async () => {
    const input = draft(5);
    const { id } = await fileDraft(config, input, opts());
    await person("approve");
    await relay("POST", "/v1/stop", {});
    expect(await release(id, input.conversation)).toMatchObject({ released: false, reason: "stopped" });
    cli("resume");
    await stop();
    await expect(release(id, input.conversation)).rejects.toThrow("can't be reached");
    await start();
    expect(await release(id, input.conversation)).toMatchObject({ released: true });

    policy("shadow");
    const quiet = draft(6);
    const shadow = await fileDraft(config, quiet, opts());
    await person("approve");
    expect(await release(shadow.id, quiet.conversation)).toMatchObject({ released: false, state: "ended", reason: "shadow-mode" });
    policy("live");
  }, 60_000);
});
