// A scripted IMAP server for tests: a real local socket speaking just the
// commands the reader sends. Every message here is invented.
import net from "node:net";

export interface FakeMail { uid: number; internalDate: string; raw: string }

/** Folders other than INBOX, by name; a moved message gets the folder's next UID. */
export type FakeFolders = Record<string, FakeMail[]>;

export interface FakeImap {
  port: number;
  /** Every command line the client sent, tag removed. */
  commands: string[];
  /** The messages now in each folder ("INBOX" included). */
  folders: FakeFolders;
  connect: () => net.Socket;
  close: () => Promise<void>;
}

export async function startFakeImap(options: {
  user: string;
  password: string;
  mails?: FakeMail[];
  uidValidity?: number;
  /** "plain" answers AUTHENTICATE PLAIN; "login" answers BAD to it, so the client falls back to LOGIN. */
  auth?: "plain" | "login";
  greeting?: string;
  /** What CAPABILITY answers; default "IMAP4rev1 MOVE UIDPLUS". */
  capabilities?: string;
  folders?: FakeFolders;
  /** Commands (by first words, e.g. "UID MOVE") the server answers NO to. */
  refuse?: string[];
}): Promise<FakeImap> {
  const folders: FakeFolders = { ...(options.folders ?? {}), INBOX: options.mails ?? [] };
  const nextUid = (name: string) => Math.max(100, ...folders[name]!.map((m) => m.uid)) + 1;
  const unquote = (value: string) => value.replace(/^"|"$/g, "").replace(/\\(.)/g, "$1");
  const commands: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    socket.write(options.greeting ?? "* OK ready\r\n");
    let pending = "";
    let awaitingPlain: string | undefined;
    let open = "INBOX";
    let readOnly = true;
    socket.on("data", (chunk) => {
      pending += chunk.toString("latin1");
      for (let end = pending.indexOf("\r\n"); end >= 0; end = pending.indexOf("\r\n")) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (awaitingPlain) {
          const tag = awaitingPlain;
          awaitingPlain = undefined;
          commands.push("<sasl response>");
          const [, user, password] = Buffer.from(line, "base64").toString("utf8").split("\0");
          socket.write(user === options.user && password === options.password ? `${tag} OK signed in\r\n` : `${tag} NO [AUTHENTICATIONFAILED] wrong secret-server-text\r\n`);
          continue;
        }
        const space = line.indexOf(" ");
        const tag = line.slice(0, space);
        const command = line.slice(space + 1);
        commands.push(command.startsWith("LOGIN ") ? "LOGIN <redacted>" : command);
        const mails = folders[open] ?? [];
        const uidsIn = (set: string) => new Set(set.split(",").map(Number));
        if (options.refuse?.some((prefix) => command.startsWith(prefix))) {
          socket.write(`${tag} NO refused secret-server-text\r\n`);
          continue;
        }
        if (command === "AUTHENTICATE PLAIN") {
          if (options.auth === "login") socket.write(`${tag} BAD unsupported\r\n`);
          else { awaitingPlain = tag; socket.write("+ \r\n"); }
        } else if (command.startsWith("LOGIN ")) {
          const ok = command === `LOGIN "${options.user}" "${options.password}"`;
          socket.write(ok ? `${tag} OK signed in\r\n` : `${tag} NO wrong\r\n`);
        } else if (command.startsWith("EXAMINE ") || command.startsWith("SELECT ")) {
          const name = unquote(command.slice(command.indexOf(" ") + 1));
          if (!folders[name]) { socket.write(`${tag} NO no such folder\r\n`); continue; }
          open = name;
          readOnly = command.startsWith("EXAMINE ");
          socket.write(`* ${folders[name].length} EXISTS\r\n* OK [UIDVALIDITY ${options.uidValidity ?? 7}] valid\r\n${tag} OK [${readOnly ? "READ-ONLY" : "READ-WRITE"}] done\r\n`);
        } else if (command === "CAPABILITY") {
          socket.write(`* CAPABILITY ${options.capabilities ?? "IMAP4rev1 MOVE UIDPLUS"}\r\n${tag} OK done\r\n`);
        } else if (command.startsWith("STATUS ")) {
          const name = unquote(/^STATUS ("(?:[^"\\]|\\.)*")/.exec(command)![1]!);
          socket.write(folders[name] ? `* STATUS "${name}" (UIDVALIDITY 7)\r\n${tag} OK done\r\n` : `${tag} NO no such folder\r\n`);
        } else if (command.startsWith("CREATE ")) {
          folders[unquote(command.slice(7))] = [];
          socket.write(`${tag} OK created\r\n`);
        } else if (command.startsWith("UID SEARCH HEADER Message-ID ")) {
          const wanted = unquote(command.slice("UID SEARCH HEADER Message-ID ".length));
          const hits = mails.filter((m) => new RegExp(`^Message-ID: ${wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\r?$`, "im").test(m.raw));
          socket.write(`* SEARCH ${hits.map((m) => m.uid).join(" ")}\r\n${tag} OK done\r\n`);
        } else if (command.startsWith("UID SEARCH ")) {
          socket.write(`* SEARCH ${mails.map((m) => m.uid).join(" ")}\r\n${tag} OK done\r\n`);
        } else if (command.startsWith("UID FETCH ") && command.includes("HEADER.FIELDS (MESSAGE-ID)")) {
          const wanted = uidsIn(command.split(" ")[2]!);
          mails.forEach((mail, index) => {
            if (!wanted.has(mail.uid)) return;
            const header = Buffer.from(`${/^Message-ID:.*$/im.exec(mail.raw)?.[0]?.trim() ?? ""}\r\n\r\n`.replace(/^\r\n\r\n$/, "\r\n"), "latin1");
            socket.write(`* ${index + 1} FETCH (UID ${mail.uid} BODY[HEADER.FIELDS (MESSAGE-ID)] {${header.length}}\r\n`);
            socket.write(header);
            socket.write(")\r\n");
          });
          socket.write(`${tag} OK done\r\n`);
        } else if (command.startsWith("UID MOVE ") || command.startsWith("UID COPY ")) {
          const [, , set, ...rest] = command.split(" ");
          const target = unquote(rest.join(" "));
          const move = command.startsWith("UID MOVE ");
          if ((move && readOnly) || !folders[target]) { socket.write(`${tag} NO cannot\r\n`); continue; }
          for (const mail of mails.filter((m) => uidsIn(set!).has(m.uid))) {
            folders[target]!.push({ ...mail, uid: nextUid(target) });
            if (move) mails.splice(mails.indexOf(mail), 1);
          }
          socket.write(`${tag} OK done\r\n`);
        } else if (command.startsWith("UID STORE ")) {
          const [, , set] = command.split(" ");
          if (readOnly) { socket.write(`${tag} NO read-only\r\n`); continue; }
          for (const mail of mails) if (uidsIn(set!).has(mail.uid)) (mail as FakeMail & { deleted?: boolean }).deleted = true;
          socket.write(`${tag} OK done\r\n`);
        } else if (command.startsWith("UID EXPUNGE ")) {
          const wanted = uidsIn(command.split(" ")[2]!);
          for (const mail of [...mails]) if (wanted.has(mail.uid) && (mail as FakeMail & { deleted?: boolean }).deleted) mails.splice(mails.indexOf(mail), 1);
          socket.write(`${tag} OK done\r\n`);
        } else if (command.startsWith("UID FETCH ")) {
          const wanted = new Set(command.split(" ")[2]!.split(",").map(Number));
          const cap = Number(/<0\.(\d+)>/.exec(command)![1]);
          let seq = 0;
          for (const mail of mails) {
            seq++;
            if (!wanted.has(mail.uid)) continue;
            const body = Buffer.from(mail.raw, "latin1").subarray(0, cap);
            socket.write(`* ${seq} FETCH (UID ${mail.uid} INTERNALDATE "${mail.internalDate}" BODY[]<0> {${body.length}}\r\n`);
            socket.write(body);
            socket.write(")\r\n");
          }
          socket.write(`${tag} OK done\r\n`);
        } else if (command === "LOGOUT") {
          socket.write(`* BYE\r\n${tag} OK bye\r\n`);
        } else {
          socket.write(`${tag} BAD unknown\r\n`);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    commands,
    folders,
    connect: () => net.connect({ host: "127.0.0.1", port }),
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}
