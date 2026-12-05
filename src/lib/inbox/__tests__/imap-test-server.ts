// A scripted IMAP server for tests: a real local socket speaking just the
// commands the reader sends. Every message here is invented.
import net from "node:net";

export interface FakeMail { uid: number; internalDate: string; raw: string }

export interface FakeImap {
  port: number;
  /** Every command line the client sent, tag removed. */
  commands: string[];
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
}): Promise<FakeImap> {
  const mails = options.mails ?? [];
  const commands: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    socket.write(options.greeting ?? "* OK ready\r\n");
    let pending = "";
    let awaitingPlain: string | undefined;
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
        if (command === "AUTHENTICATE PLAIN") {
          if (options.auth === "login") socket.write(`${tag} BAD unsupported\r\n`);
          else { awaitingPlain = tag; socket.write("+ \r\n"); }
        } else if (command.startsWith("LOGIN ")) {
          const ok = command === `LOGIN "${options.user}" "${options.password}"`;
          socket.write(ok ? `${tag} OK signed in\r\n` : `${tag} NO wrong\r\n`);
        } else if (command.startsWith("EXAMINE ")) {
          socket.write(`* ${mails.length} EXISTS\r\n* OK [UIDVALIDITY ${options.uidValidity ?? 7}] valid\r\n${tag} OK [READ-ONLY] done\r\n`);
        } else if (command.startsWith("UID SEARCH ")) {
          socket.write(`* SEARCH ${mails.map((m) => m.uid).join(" ")}\r\n${tag} OK done\r\n`);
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
    connect: () => net.connect({ host: "127.0.0.1", port }),
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}
