// A minimal IMAP client (#294) for mailboxes without an OAuth client: sign
// in with an app password, open INBOX read-only (EXAMINE), search, and
// fetch messages without marking them read (BODY.PEEK). Reading a mailbox
// sends nothing else.
//
// Receipt filing (#295) is the one writer, and only for a mailbox whose
// owner turned it on: it opens a folder read-write (SELECT), creates the
// label's folder (CREATE) and moves named messages between the inbox and
// that folder (UID MOVE, or UID COPY + \Deleted + UID EXPUNGE of exactly
// those UIDs). It never deletes a message, never sends one, and never
// changes a flag other than on a message it has just copied.
//
// The password is written to the socket and nowhere else. No error from
// this module carries it, nor any text the server sent back.
import net from "node:net";
import tls from "node:tls";

export interface ImapConnection {
  host: string;
  port: number;
  user: string;
  password: string;
  /** Milliseconds to wait for any one server response. */
  timeoutMs?: number;
  /** Test seam: opens the socket instead of `tls.connect`. */
  connect?: () => net.Socket;
}

/** The server refused the sign-in: the grant (app password) is wrong, revoked or expired. */
export class ImapSignInError extends Error {}

/** The server has no way to move one message without touching others (neither MOVE nor UIDPLUS). */
export class ImapCannotMoveError extends Error {}

export interface ImapMessage {
  uid: number;
  /** When the server received the message (INTERNALDATE), epoch ms; undefined when unreadable. */
  internalDate: number | undefined;
  /** The raw message, cut at the fetch's byte cap. */
  raw: Buffer;
}

export interface ImapSession {
  /** Opens a folder read-only. */
  examine(folder: string): Promise<{ exists: number; uidValidity: number }>;
  /** UIDs matching an IMAP SEARCH key string, ascending. */
  search(criteria: string): Promise<number[]>;
  /** Fetches whole messages (up to `maxBytes` each) without setting \Seen. */
  fetch(uids: readonly number[], maxBytes: number): Promise<ImapMessage[]>;
  /** Opens a folder read-write. Only receipt filing (#295) calls this and the methods below. */
  select(folder: string): Promise<{ exists: number; uidValidity: number }>;
  /** The Message-ID header of each of these messages in the open folder; a UID that is gone, or has no Message-ID, is absent. */
  messageIds(uids: readonly number[]): Promise<Map<number, string>>;
  /** UIDs in the open folder whose Message-ID header is exactly `messageId`. */
  findByMessageId(messageId: string): Promise<number[]>;
  /** Creates a folder unless it exists. */
  ensureFolder(folder: string): Promise<void>;
  /** Moves messages from the open folder (opened with `select`) to another. Throws `ImapCannotMoveError` when the server cannot move just these. */
  move(uids: readonly number[], folder: string): Promise<void>;
}

interface Response {
  text: string;
  literals: Buffer[];
}

const MAX_LITERAL = 8 * 1024 * 1024;

function quoted(value: string): string {
  if (/[^\x20-\x7e]/.test(value)) throw new Error("gigradar imap: this value has characters the server's LOGIN command cannot carry.");
  return `"${value.replace(/[\\"]/g, "\\$&")}"`;
}

/** An IMAP date ("5-Dec-2026") for a SEARCH SINCE key. */
export function imapDate(epochMs: number): string {
  const d = new Date(epochMs);
  return `${d.getUTCDate()}-${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}

/**
 * Signs in, runs `use`, and logs out. Throws `ImapSignInError` when the
 * server refuses the user or password, and a plain Error (naming the host,
 * never the password) for anything else.
 */
export async function withImap<T>(connection: ImapConnection, use: (session: ImapSession) => Promise<T>): Promise<T> {
  const where = `${connection.host}:${connection.port}`;
  const timeoutMs = connection.timeoutMs ?? 30_000;
  const socket = connection.connect?.() ?? tls.connect({ host: connection.host, port: connection.port, servername: connection.host });

  let buffer: Buffer = Buffer.alloc(0);
  let failure: Error | undefined;
  let wake: (() => void) | undefined;
  socket.on("data", (chunk: Buffer) => { buffer = Buffer.concat([buffer, chunk]); wake?.(); });
  socket.on("error", () => { failure ??= new Error(`gigradar imap: could not reach ${where}.`); wake?.(); });
  socket.on("close", () => { failure ??= new Error(`gigradar imap: ${where} closed the connection.`); wake?.(); });

  /** One complete response line, literals included, or undefined when more bytes are needed. */
  function take(): Response | undefined {
    let pos = 0;
    let text = "";
    const literals: Buffer[] = [];
    for (;;) {
      const end = buffer.indexOf("\r\n", pos);
      if (end < 0) return undefined;
      const line = buffer.toString("latin1", pos, end);
      text += line;
      const literal = /\{(\d+)\}$/.exec(line);
      if (!literal) {
        buffer = buffer.subarray(end + 2);
        return { text, literals };
      }
      const size = Number(literal[1]);
      if (size > MAX_LITERAL) throw new Error(`gigradar imap: ${where} sent a part larger than this reader accepts.`);
      if (buffer.length < end + 2 + size) return undefined;
      literals.push(Buffer.from(buffer.subarray(end + 2, end + 2 + size)));
      pos = end + 2 + size;
    }
  }

  async function read(): Promise<Response> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const response = take();
      if (response) return response;
      if (failure) throw failure;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`gigradar imap: ${where} did not answer in time.`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        wake = () => { clearTimeout(timer); resolve(); };
      });
      wake = undefined;
    }
  }

  let counter = 0;
  /** Sends one command and collects its untagged responses. `onContinue` answers a "+" request. */
  async function command(line: string, onContinue?: () => string): Promise<{ status: "OK" | "NO" | "BAD"; untagged: Response[] }> {
    const tag = `G${++counter}`;
    socket.write(`${tag} ${line}\r\n`);
    const untagged: Response[] = [];
    for (;;) {
      const response = await read();
      if (response.text.startsWith("+")) {
        socket.write(`${onContinue?.() ?? "*"}\r\n`);
      } else if (response.text.startsWith(`${tag} `)) {
        const status = /^\S+ (OK|NO|BAD)\b/i.exec(response.text)?.[1]?.toUpperCase();
        if (status !== "OK" && status !== "NO" && status !== "BAD") throw new Error(`gigradar imap: ${where} sent a reply this reader does not understand.`);
        return { status, untagged };
      } else {
        untagged.push(response);
      }
    }
  }

  async function expectOk(line: string, what: string): Promise<Response[]> {
    const { status, untagged } = await command(line);
    if (status !== "OK") throw new Error(`gigradar imap: ${where} refused to ${what}.`);
    return untagged;
  }

  try {
    const greeting = await read();
    if (!/^\* (OK|PREAUTH)\b/i.test(greeting.text)) throw new Error(`gigradar imap: ${where} is not accepting connections.`);
    if (!/^\* PREAUTH\b/i.test(greeting.text)) {
      const refused = () => new ImapSignInError(
        `gigradar imap: ${connection.host} refused the sign-in for "${connection.user}". Create a new app password and update its env var.`,
      );
      const plain = await command("AUTHENTICATE PLAIN", () => Buffer.from(`\0${connection.user}\0${connection.password}`, "utf8").toString("base64"));
      if (plain.status === "NO") throw refused();
      if (plain.status === "BAD") {
        // A server without SASL PLAIN: fall back to the LOGIN command.
        const login = await command(`LOGIN ${quoted(connection.user)} ${quoted(connection.password)}`);
        if (login.status !== "OK") throw refused();
      }
    }

    const opened = (untagged: Response[]) => {
      const find = (pattern: RegExp) => Number(untagged.map((r) => pattern.exec(r.text)?.[1]).find((v) => v !== undefined) ?? 0);
      return { exists: find(/^\* (\d+) EXISTS/i), uidValidity: find(/\[UIDVALIDITY (\d+)\]/i) };
    };
    const uidSet = (uids: readonly number[]) => {
      if (uids.length === 0 || uids.some((uid) => !Number.isSafeInteger(uid) || uid <= 0)) throw new Error("gigradar imap: not a message number.");
      return uids.join(",");
    };
    let capabilities: Set<string> | undefined;

    const session: ImapSession = {
      async examine(folder) {
        return opened(await expectOk(`EXAMINE ${quoted(folder)}`, `open ${folder}`));
      },
      async select(folder) {
        return opened(await expectOk(`SELECT ${quoted(folder)}`, `open ${folder} for changes`));
      },
      async messageIds(uids) {
        const found = new Map<number, string>();
        if (uids.length === 0) return found;
        const untagged = await expectOk(`UID FETCH ${uidSet(uids)} (UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])`, "read message headers");
        for (const response of untagged) {
          if (!/^\* \d+ FETCH\b/i.test(response.text) || response.literals.length === 0) continue;
          const uid = Number(/\bUID (\d+)/i.exec(response.text)?.[1]);
          const value = /^message-id:((?:.*)(?:\r?\n[ \t].*)*)/im.exec(response.literals[0]!.toString("latin1"))?.[1]?.replace(/\s+/g, " ").trim();
          if (Number.isSafeInteger(uid) && value) found.set(uid, value);
        }
        return found;
      },
      findByMessageId(messageId) {
        return session.search(`HEADER Message-ID ${quoted(messageId)}`);
      },
      async ensureFolder(folder) {
        if ((await command(`STATUS ${quoted(folder)} (UIDVALIDITY)`)).status === "OK") return;
        await expectOk(`CREATE ${quoted(folder)}`, `create the folder ${folder}`);
      },
      async move(uids, folder) {
        if (uids.length === 0) return;
        if (!capabilities) {
          const untagged = await expectOk("CAPABILITY", "list what it supports");
          capabilities = new Set(untagged.flatMap((r) => /^\* CAPABILITY\b(.*)$/i.exec(r.text)?.[1]?.trim().toUpperCase().split(/\s+/) ?? []));
        }
        const set = uidSet(uids);
        if (capabilities.has("MOVE")) {
          await expectOk(`UID MOVE ${set} ${quoted(folder)}`, `move a message to ${folder}`);
        } else if (capabilities.has("UIDPLUS")) {
          // UID EXPUNGE removes only the named messages; a plain EXPUNGE would
          // also remove whatever else the owner had marked deleted.
          await expectOk(`UID COPY ${set} ${quoted(folder)}`, `copy a message to ${folder}`);
          await expectOk(`UID STORE ${set} +FLAGS.SILENT (\\Deleted)`, "take a copied message out of its folder");
          await expectOk(`UID EXPUNGE ${set}`, "take a copied message out of its folder");
        } else {
          throw new ImapCannotMoveError(`gigradar imap: ${where} cannot move a single message (it supports neither MOVE nor UIDPLUS), so nothing was moved.`);
        }
      },
      async search(criteria) {
        const untagged = await expectOk(`UID SEARCH ${criteria}`, "search the mailbox");
        const uids = untagged.flatMap((r) => /^\* SEARCH\b(.*)$/i.exec(r.text)?.[1]?.trim().split(/\s+/).filter(Boolean).map(Number) ?? []);
        return [...new Set(uids.filter((uid) => Number.isSafeInteger(uid) && uid > 0))].sort((a, b) => a - b);
      },
      async fetch(uids, maxBytes) {
        if (uids.length === 0) return [];
        const untagged = await expectOk(`UID FETCH ${uids.join(",")} (UID INTERNALDATE BODY.PEEK[]<0.${maxBytes}>)`, "read messages");
        const messages: ImapMessage[] = [];
        for (const response of untagged) {
          if (!/^\* \d+ FETCH\b/i.test(response.text) || response.literals.length === 0) continue;
          const uid = Number(/\bUID (\d+)/i.exec(response.text)?.[1]);
          if (!Number.isSafeInteger(uid)) continue;
          // "17-Jul-2026 02:44:25 -0700" reads as a date once the first dashes are spaces.
          const stamp = /INTERNALDATE "\s?(\d{1,2})-(\w{3})-(\d{4}) ([\d:]+) ([+-]\d{4})"/i.exec(response.text);
          const internalDate = stamp ? Date.parse(`${stamp[1]} ${stamp[2]} ${stamp[3]} ${stamp[4]} ${stamp[5]}`) : NaN;
          messages.push({ uid, internalDate: Number.isFinite(internalDate) ? internalDate : undefined, raw: response.literals[0]! });
        }
        return messages;
      },
    };
    const result = await use(session);
    await command("LOGOUT").catch(() => undefined);
    return result;
  } finally {
    socket.destroy();
  }
}
