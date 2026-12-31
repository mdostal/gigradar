// Hot reload through the real Next.js: `start.test.ts` uses a stand-in app, so
// it cannot see whether Next answers the upgrade GigRadar's server passes on.
// Runs a one-page project in its own process, because Next changes the folder.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

const REPO = path.resolve(__dirname, "../..");
let root: string;
let child: ChildProcess;
let port: number;

/** First line of the answer to a real WebSocket handshake. */
function handshake(host: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.setTimeout(20_000, () => socket.destroy(new Error(`no answer to the upgrade for ${host}`)));
    socket.on("error", reject);
    socket.once("data", (d) => { socket.destroy(); resolve(String(d).split("\r\n")[0]); });
    socket.write([
      "GET /_next/webpack-hmr HTTP/1.1", `host: ${host}`, `origin: http://${host}`, "upgrade: websocket", "connection: Upgrade",
      "sec-websocket-version: 13", "sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==", "", "",
    ].join("\r\n"));
  });
}

beforeAll(async () => {
  root = fs.mkdtempSync("/tmp/gr-next-");
  const site = path.join(root, "site");
  fs.mkdirSync(path.join(site, "pages"), { recursive: true });
  fs.writeFileSync(path.join(site, "package.json"), "{}");
  fs.writeFileSync(path.join(site, "pages/index.js"), "export default function Page() { return null; }\n");
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(site, "node_modules"));
  const script = `
    import { nextHandlers, startDashboard } from ${JSON.stringify(pathToFileURL(path.join(REPO, "server/start.mjs")).href)};
    const app = await startDashboard({ prepare: nextHandlers(true, ${JSON.stringify(site)}), frontDoor: false });
    console.log("PORT=" + app.port + ";");
  `;
  child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: {
      PATH: process.env.PATH, HOME: root, XDG_DATA_HOME: path.join(root, "data"),
      LOCAL_NAMES_DIR: path.join(root, "names"), NEXT_TELEMETRY_DISABLED: "1", NODE_ENV: "development",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  port = await new Promise<number>((resolve, reject) => {
    let out = "";
    const read = (d: Buffer) => {
      out += d;
      const found = /PORT=(\d+);/.exec(out);
      if (found) resolve(Number(found[1]));
    };
    child.stdout!.on("data", read);
    child.stderr!.on("data", read);
    child.on("exit", (code) => reject(new Error(`the server ended with ${code}:\n${out}`)));
  });
}, 90_000);

afterAll(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const ended = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await ended;
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

it("answers hot reload at the direct address and by name, and refuses other hosts", async () => {
  expect(await handshake(`127.0.0.1:${port}`)).toContain("101");
  expect(await handshake("gigradar.localhost")).toContain("101");
  expect(await handshake("evil.example")).toContain("421");
}, 90_000);
