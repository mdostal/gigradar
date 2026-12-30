// The one client of Votum, the service that holds the owner's passkey
// approvals (PANT-3743). It talks over Votum's Unix socket only. Contract:
// docs/contracts/message-send.md in github.com/mdostal/votum.
//
// Every failure is a VotumError, and every failure means: do not send.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { Seen } from "../outreach/history.js";
import path from "node:path";

export interface VotumSettings {
  /** Votum's socket, `<log>.service/votum.sock`. */
  socket: string;
  /** A file only the owner can read, holding a token with the scope `opener`. */
  openerFile: string;
}

export interface OutgoingMessage {
  channel: string;
  account: string;
  to: string[];
  cc?: string[];
  subject?: string;
  body: string;
}

export interface Conversation {
  id: string;
  /** Changes whenever the conversation does. */
  state: string;
  /** The owner wrote last and nobody has answered. */
  unanswered: boolean;
  messages: { from: string; at: string; text: string; mine: boolean }[];
  /** What `messages` leaves out or cuts. Votum has no field for it, so the owner reads it below the reason. At most 300 characters. */
  note?: string;
}

export const CONTACT_TYPES = ["existing-client", "lead", "peer", "vendor", "personal", "other"] as const;
export type ContactType = (typeof CONTACT_TYPES)[number];

export interface MessageOpening {
  ballotId: string;
  /** Names the decision. A new round with the same name ends the one before. */
  subjectId: string;
  message: OutgoingMessage;
  /** Null: the app looked and there is no conversation yet. */
  thread: Conversation | null;
  contactType: ContactType;
  why: string;
  /** What the history behind `why` was made from. Kept to see whether there is anything new, never sent. */
  seen?: Seen;
}

export interface Approver {
  person: string;
  seat: string;
}

export type ApprovalState =
  /** With `reason`: the person said yes, but a check fails now. A later pass lifts that. */
  | { state: "waiting"; reason?: "check-failed" }
  | { state: "approved" }
  | { state: "refused"; reason: string }
  | { state: "ended"; reason: string };

/**
 * `refused`: Votum said no, with `code`. `unreachable`: the call never got to
 * Votum. `unknown`: it may have, but there is no answer to trust.
 */
export class VotumError extends Error {
  constructor(readonly kind: "refused" | "unreachable" | "unknown", readonly code: string, message: string) {
    super(message);
    this.name = "VotumError";
  }
}

/** How long the reason can be, so that a conversation's `note` still fits below it. Votum refuses more than 2,000 characters. */
export const MAX_WHY = 1_650;
const TIMEOUT_MS = 15_000;
const MAX_ANSWER_BYTES = 1024 * 1024;
/** The thread state of a conversation that does not exist yet. */
export const NO_THREAD = "none";

/** Keys sorted, no spaces: the text both sides hash. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");

function unreachable(code: string, message: string) {
  return new VotumError("unreachable", code, message);
}

/** Refuses a path that another user, apart from root, could change or swap. */
function refuseShared(start: string): void {
  const me = process.getuid?.();
  for (let at = start; ; at = path.dirname(at)) {
    const { uid, mode } = fs.statSync(at);
    const sticky = at !== start && (mode & 0o1000) !== 0;
    if ((uid !== me && uid !== 0) || ((mode & 0o022) !== 0 && !sticky)) {
      throw unreachable("shared-path", `Votum is not used: another user could change ${at}.`);
    }
    if (at === path.dirname(at)) return;
  }
}

/** Only this user can get into the folder, so only they can be listening there. */
function requirePrivateSocket(socket: string): void {
  try {
    const folder = path.dirname(socket);
    const dir = fs.lstatSync(folder);
    if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0) {
      throw unreachable("shared-path", `Votum is not used: ${folder} must be a real folder that only you can open (chmod 700).`);
    }
    for (const start of new Set([fs.realpathSync(folder), fs.realpathSync(path.dirname(folder))])) refuseShared(start);
    const stats = fs.lstatSync(socket);
    if (!stats.isSocket() || stats.uid !== process.getuid?.() || (stats.mode & 0o022) !== 0) {
      throw unreachable("shared-path", `Votum is not used: ${socket} is not a socket that only you can write to.`);
    }
  } catch (e) {
    if (e instanceof VotumError) throw e;
    throw unreachable("no-service", `Votum can't be reached: there is no service at ${socket}.`);
  }
}

function readToken(file: string): string {
  let token: string;
  try {
    const { mode } = fs.statSync(file);
    if ((mode & 0o077) !== 0) throw unreachable("bad-token-file", `Other users can open the Votum token file ${file}. Run chmod 600 on it.`);
    token = fs.readFileSync(file, "utf8").trim();
  } catch (e) {
    if (e instanceof VotumError) throw e;
    throw unreachable("bad-token-file", `Can't read the Votum token file ${file}.`);
  }
  if (!/^[\x21-\x7e]+$/.test(token)) throw unreachable("bad-token-file", `${file} does not hold one Votum token.`);
  return token;
}

interface Call {
  method: "GET" | "POST";
  path: string;
  token?: string;
  body?: unknown;
  idempotencyKey?: string;
  timeoutMs?: number;
}

/** One request, never repeated here. */
function request(socket: string, call: Call): Promise<{ status: number; json: unknown }> {
  requirePrivateSocket(socket);
  const body = call.body === undefined ? undefined : JSON.stringify(call.body);
  return new Promise((resolve, reject) => {
    let connected = false;
    const fail = (why: string) => reject(connected
      ? new VotumError("unknown", "no-answer", `Votum gave no answer that can be trusted: ${why}.`)
      : unreachable("no-service", `Votum can't be reached: ${why}.`));
    const req = http.request({
      socketPath: socket, method: call.method, path: call.path, agent: false,
      signal: AbortSignal.timeout(call.timeoutMs ?? TIMEOUT_MS),
      headers: {
        host: "localhost",
        // Without an agent each socket is closed after the answer anyway. With
        // "connection: close" a Node server on macOS hangs up while some request
        // sizes are still being written, and the answer is lost to EPIPE.
        connection: "keep-alive",
        ...(call.token ? { authorization: `Bearer ${call.token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(body) }),
        ...(call.idempotencyKey ? { "idempotency-key": call.idempotencyKey } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_ANSWER_BYTES) res.destroy(new Error("the answer is too long"));
        else chunks.push(chunk);
      });
      res.on("error", () => fail("the connection broke"));
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        } catch {
          fail("it was not JSON");
        }
      });
    });
    req.on("socket", (s) => s.once("connect", () => { connected = true; }));
    req.on("error", (e: NodeJS.ErrnoException) => fail(e.name === "AbortError" || e.name === "TimeoutError" ? "it took too long" : e.code ?? "the connection broke"));
    req.end(body);
  });
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function ask(settings: VotumSettings, call: Omit<Call, "token">, expected: number): Promise<Record<string, unknown>> {
  const { status, json } = await request(settings.socket, { ...call, token: readToken(settings.openerFile) });
  if (status === expected) return record(json);
  const { code, message } = record(record(json).error);
  // A 5xx can come after the event was written, so it says nothing for sure.
  if (status >= 400 && status < 500 && typeof code === "string") {
    throw new VotumError("refused", code, `Votum refused (${code}): ${typeof message === "string" ? message : "no reason given"}`);
  }
  throw new VotumError("unknown", typeof code === "string" ? code : "bad-answer", `Votum gave no answer that can be trusted (HTTP ${status}).`);
}

const ballotPath = (id: string) => `/v1/ballots/${encodeURIComponent(id)}`;
const badAnswer = () => new VotumError("unknown", "bad-answer", "Votum answered with something this version does not know.");

/** Opens the message and asks the person. Repeating it with the same opening gives the same request. */
export async function openMessage(settings: VotumSettings, opening: MessageOpening, approver: Approver): Promise<{ subjectHash: string; live: boolean }> {
  const { ballotId, subjectId, message, contactType } = opening;
  const { note, ...thread } = opening.thread ?? {};
  const why = note ? `${opening.why}\nNOT SHOWN IN FULL: ${note}` : opening.why;
  const opened = await ask(settings, {
    method: "POST", path: "/v1/ballots", idempotencyKey: `${ballotId}-open`,
    body: {
      ballotId, subject: { action: "message.send", id: subjectId }, message,
      ...(opening.thread ? { thread } : { newConversation: true }),
      contactType, about: { why, askedBy: { name: "GigRadar" } },
    },
  }, 201);
  const { subjectHash, mode } = opened;
  if (opened.ballotId !== ballotId || typeof subjectHash !== "string" || !/^[0-9a-f]{64}$/.test(subjectHash)) throw badAnswer();
  await ask(settings, {
    method: "POST", path: `${ballotPath(ballotId)}/human-requests`, idempotencyKey: `${ballotId}-ask`,
    body: { person: approver.person, seat: approver.seat },
  }, 201);
  return { subjectHash, live: mode === "live" };
}

/** What the person has answered so far. `approved` alone allows nothing: only `useMessage` does. */
export async function checkMessage(settings: VotumSettings, ballotId: string, subjectHash: string): Promise<ApprovalState> {
  const result = await ask(settings, { method: "GET", path: `${ballotPath(ballotId)}?subjectHash=${subjectHash}` }, 200);
  if (result.ballotId !== ballotId || result.subjectHash !== subjectHash) throw badAnswer();
  if (result.state === "pending" && result.outcome === null) return { state: "waiting" };
  if (result.state !== "decided") throw badAnswer();
  if (result.outcome === true) return result.mode === "live" ? { state: "approved" } : { state: "ended", reason: "shadow-mode" };
  if (result.outcome !== false) throw badAnswer();
  const reasons = (Array.isArray(result.reasons) ? result.reasons : []).map((item) => record(item).code);
  const last = reasons.at(-1);
  // `evidence-failed`: a check the policy requires. Before the person's yes it rejects the ballot for good.
  if (last === "check-failed" || (last === "evidence-failed" && (result.verdict === "approved" || reasons.includes("overruled")))) {
    return { state: "waiting", reason: "check-failed" };
  }
  const no = (Array.isArray(result.votes) ? result.votes : []).map(record).filter((vote) => vote.choice === "against").at(-1);
  if (no) return { state: "refused", reason: typeof no.rationale === "string" && no.rationale ? no.rationale : "No reason given." };
  return { state: "ended", reason: typeof last === "string" ? last : "not-approved" };
}

/** Asks again until there is an answer or the time is up. */
export async function waitForMessage(settings: VotumSettings, ballotId: string, subjectHash: string, waitMs: number, everyMs = 2_000): Promise<ApprovalState> {
  const until = Date.now() + waitMs;
  for (;;) {
    const answer = await checkMessage(settings, ballotId, subjectHash);
    const left = until - Date.now();
    if (answer.state !== "waiting" || left <= 0) return answer;
    await new Promise((resolve) => setTimeout(resolve, Math.min(everyMs, left)));
  }
}

/**
 * The permission to send, once. Returns only when Votum released exactly
 * `expected`. Never call it again after a VotumError of the kind `unknown`.
 */
export async function useMessage(settings: VotumSettings, ballotId: string, subjectHash: string, threadState: string,
  expected: { message: OutgoingMessage; threadId: string | null }): Promise<{ message: OutgoingMessage; threadId: string | null; usedAt: string }> {
  const answer = await ask(settings, { method: "POST", path: `${ballotPath(ballotId)}/use`, body: { subjectHash, threadState } }, 200);
  const { message, threadId, usedAt } = answer;
  if (typeof usedAt !== "string" || canonicalJson({ message, threadId }) !== canonicalJson(expected)) throw badAnswer();
  return { message: message as OutgoingMessage, threadId: threadId as string | null, usedAt };
}

/** Records what came of a use. Repeating it with the same values is safe. */
export async function reportMessage(settings: VotumSettings, ballotId: string,
  result: { outcome: "sent" | "failed" | "unknown"; reference?: string; note?: string }): Promise<void> {
  await ask(settings, { method: "POST", path: `${ballotPath(ballotId)}/result`, idempotencyKey: `${ballotId}-result`, body: result }, 200);
}

/** Whether Votum answers. Needs no token and never throws. */
export async function votumHealth(socket: string, timeoutMs = 1_500): Promise<{ ok: true } | { ok: false; why: string }> {
  try {
    const { status, json } = await request(socket, { method: "GET", path: "/health", timeoutMs });
    return status === 200 && record(json).status === "ok" ? { ok: true } : { ok: false, why: `Votum answered HTTP ${status} to /health.` };
  } catch (e) {
    return { ok: false, why: e instanceof Error ? e.message : "Votum can't be reached." };
  }
}
