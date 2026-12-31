// How the desktop window learns where its server is. Free of any "electron"
// import, so the suite can test it without a real Electron process. main.ts
// wires it to the spawned `npm run start`.
//
// The server picks its own port (server/start.mjs) and prints one line on
// stdout once it can answer. Picking a port here first would mean guessing
// which one the server ends up on, and maybe showing another program's page.
import type { Readable } from "node:stream";
import { READY_PREFIX } from "../server/start.mjs";

export { READY_PREFIX };

/** Thrown when the server printed no address in time, so main.ts can tell
 * "never came up" apart from "the process ended". */
export class ServerReadyTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`gigradar's server was not ready within ${timeoutMs / 1000} seconds.`);
    this.name = "ServerReadyTimeoutError";
  }
}

/** The direct address in a ready line, or null for any other line. Only an
 * address on this computer counts: the window opens whatever this returns. */
export function parseReadyLine(line: string): string | null {
  if (!line.startsWith(READY_PREFIX)) return null;
  try {
    const { direct } = JSON.parse(line.slice(READY_PREFIX.length)) as { direct?: unknown };
    return typeof direct === "string" && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(direct) ? direct : null;
  } catch {
    return null;
  }
}

/** Resolves with the server's direct address (a window needs no local name),
 * read from its stdout. Rejects after `timeoutMs`. Keeps the stream flowing
 * afterwards, so other listeners still get every line. */
export function waitForReadyLine(stdout: Readable, timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let rest = "";
    const finish = () => {
      clearTimeout(timer);
      stdout.off("data", onData);
    };
    const onData = (chunk: Buffer | string) => {
      const lines = (rest + chunk.toString()).split(/\r?\n/);
      rest = lines.pop() ?? "";
      for (const line of lines) {
        const direct = parseReadyLine(line);
        if (!direct) continue;
        finish();
        resolve(direct);
        return;
      }
    };
    const timer = setTimeout(() => {
      finish();
      reject(new ServerReadyTimeoutError(timeoutMs));
    }, timeoutMs);
    stdout.on("data", onData);
  });
}
