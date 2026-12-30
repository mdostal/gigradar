// A stand-in for Votum on a real Unix socket, for tests only. It follows
// docs/contracts/message-send.md in github.com/mdostal/votum; the client also
// runs against the real one in real-votum.test.ts when GIGRADAR_VOTUM_REPO is set.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { canonicalJson, sha256, type OutgoingMessage } from "../client.js";

interface Ballot {
  id: string;
  /** The whole call that opened it. */
  opened: Record<string, any>;
  message: OutgoingMessage;
  threadId: string | null;
  threadState: string;
  subject: { action: string; id: string; revision: string };
  subjectHash: string;
  answer: "approve" | "reject" | null;
  reason: string;
  used: boolean;
  over: string | null;
  /** A check fails: `check-failed`, or `evidence-failed` when the policy requires it. */
  failing: string | null;
  result: { outcome: string } | null;
  asked: number;
  decidedAt: string | null;
}

type Reply = { status: number; json: unknown } | "hang-up" | "not-json" | "silent";

export async function fakeVotum(options: { mode?: "live" | "shadow" } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gr-votum-"));
  const folder = path.join(root, "log.service");
  fs.mkdirSync(folder, { mode: 0o700 });
  const socket = path.join(folder, "votum.sock");
  const openerFile = path.join(root, "opener.token");
  fs.writeFileSync(openerFile, "fake-opener-token\n", { mode: 0o600 });

  const ballots = new Map<string, Ballot>();
  const calls: string[] = [];
  const state = { mode: options.mode ?? "live", stopped: false };
  /** Runs instead of, or right after, the real handling of a matching call. */
  let trap: { match: RegExp; after: boolean; reply: Reply; run?: () => void } | null = null;

  const refuse = (status: number, code: string) => ({ status, json: { error: { code, message: code } } });

  function resultOf(ballot: Ballot) {
    const reasons: { code: string; message: string }[] = [];
    let outcome: boolean | null = null;
    if (ballot.over) { outcome = false; reasons.push({ code: ballot.over, message: "" }); }
    else if (ballot.used) { outcome = false; reasons.push({ code: "already-used", message: "" }); }
    else if (ballot.answer === "approve" && ballot.failing) { outcome = false; reasons.push({ code: ballot.failing, message: "" }); }
    else if (ballot.answer) outcome = ballot.answer === "approve";
    return {
      ballotId: ballot.id, subject: ballot.subject, subjectHash: ballot.subjectHash, mode: state.mode,
      verdict: outcome === null ? "pending" : ballot.answer === "approve" ? "approved" : "rejected",
      state: outcome === null ? "pending" : "decided", outcome, reasons, closedAt: ballot.decidedAt,
      votes: ballot.answer ? [{ seat: "owner", voter: "alice@example.com", choice: ballot.answer === "approve" ? "for" : "against", rationale: ballot.reason }] : [],
    };
  }

  function handle(method: string, url: string, body: Record<string, any>): { status: number; json: unknown } {
    if (url === "/health") return { status: 200, json: { status: "ok" } };
    if (method === "POST" && url === "/v1/ballots") {
      const old = ballots.get(body.ballotId);
      if (old) return { status: 201, json: resultOf(old) };
      const said: { from: string; at: string; text: string }[] = body.thread?.messages ?? [];
      const tooLong = body.about.why.length > 2_000 || said.length > 1_000 || said.reduce((sum, { from, at, text }) => sum + from.length + at.length + text.length, 0) > 40_000;
      const { why } = body.about;
      if (/[^\P{Cc}\n]|[\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(why) || said.some(({ from, at }) => /[\p{Cc}\p{Zl}\p{Zp}\p{Cs}]/u.test(from + at))) return refuse(400, "invalid-input");
      if (tooLong || said.some(({ from, at, text }) => from.length > 320 || at.length > 40 || !text.trim() || /\p{Cs}/u.test(text))) return refuse(400, "invalid-input");
      const threadId = body.thread?.id ?? null;
      const subject = { ...body.subject, revision: sha256(canonicalJson({ message: body.message, threadId })) };
      for (const other of ballots.values()) if (other.subject.id === subject.id && !other.used) other.over = "superseded";
      const ballot: Ballot = {
        id: body.ballotId, opened: body, message: body.message, threadId, threadState: body.thread?.state ?? "none", subject,
        subjectHash: sha256(canonicalJson(subject)), answer: null, reason: "", used: false, over: null, failing: null, result: null, asked: 0, decidedAt: null,
      };
      ballots.set(ballot.id, ballot);
      return { status: 201, json: resultOf(ballot) };
    }
    const [, id, action] = /^\/v1\/ballots\/([^/?]+)(?:\/([a-z-]+))?/.exec(url) ?? [];
    const ballot = ballots.get(decodeURIComponent(id ?? ""));
    if (!ballot) return refuse(404, "ballot-not-found");
    if (action === "human-requests") { ballot.asked += 1; return { status: 201, json: { requestHash: "0".repeat(64), request: {} } }; }
    if (action === "use") {
      if (state.mode !== "live") return refuse(409, "shadow-mode");
      if (ballot.used) return refuse(409, "already-used");
      if (state.stopped) return refuse(409, "stopped");
      if (ballot.over || ballot.answer !== "approve") return refuse(409, ballot.over === "approval-expired" || ballot.over === "thread-changed" ? ballot.over : "not-approved");
      if (ballot.failing) return refuse(409, "check-failed");
      if (body.threadState !== ballot.threadState) { ballot.over = "thread-changed"; return refuse(409, "thread-changed"); }
      ballot.used = true;
      return { status: 200, json: { message: ballot.message, threadId: ballot.threadId, usedAt: new Date().toISOString() } };
    }
    if (action === "result") {
      if (!ballot.used) return refuse(409, "not-used");
      if (ballot.result) return refuse(409, "has-result");
      ballot.result = body as Ballot["result"];
      return { status: 200, json: body };
    }
    return { status: 200, json: resultOf(ballot) };
  }

  const server = http.createServer((req, res) => {
    let text = "";
    req.setEncoding("utf8"); // An emoji can be split over two chunks.
    req.on("data", (chunk) => { text += chunk; });
    req.on("end", () => {
      const call = `${req.method} ${req.url}`;
      calls.push(call);
      const now = trap?.match.test(call) ? trap : null;
      if (now) trap = null;
      let reply: Reply | null = now && !now.after ? now.reply : null;
      if (!reply) {
        if (req.url !== "/health" && !/^Bearer fake-/.test(req.headers.authorization ?? "")) reply = refuse(401, "unauthorized");
        else reply = handle(req.method!, req.url!, text ? JSON.parse(text) : {});
      }
      if (now?.after) reply = now.reply;
      now?.run?.();
      if (reply === "silent") return;
      if (reply === "hang-up") { req.socket.destroy(); return; }
      if (reply === "not-json") { res.end("<html>"); return; }
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.json));
    });
  });
  const listen = () => new Promise<void>((resolve) => server.listen(socket, resolve));
  await listen();
  fs.chmodSync(socket, 0o600);
  const stop = async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  };

  return {
    settings: { socket, openerFile }, folder, root, ballots, calls, state, stop,
    start: listen,
    only: () => { if (ballots.size !== 1) throw new Error(`${ballots.size} ballots`); return [...ballots.values()][0]!; },
    answer(answer: "approve" | "reject", reason = "", ballot: Ballot = [...ballots.values()].at(-1)!) {
      Object.assign(ballot, { answer, reason, decidedAt: new Date().toISOString() });
    },
    /** The next call that matches gets `reply`, after it took effect unless `before` is set. */
    trap(match: RegExp, reply: Reply, more: { before?: boolean; run?: () => void } = {}) { trap = { match, reply, after: !more.before, run: more.run }; },
    async close() { await stop(); fs.rmSync(root, { recursive: true, force: true }); },
  };
}

export type FakeVotum = Awaited<ReturnType<typeof fakeVotum>>;
