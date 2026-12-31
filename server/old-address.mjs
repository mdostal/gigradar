// The address an install had before it took a local name (PANT-4783).
//
// Until then GigRadar claimed a fixed port: 3000, or 3917 under systemd. A
// bookmark to that address, and the redirect address registered with a Google
// "Web application" client, keep working through this small server, which only
// sends the browser on to the new address.
import http from "node:http";
import net from "node:net";
import { hostAllowed } from "../vendor/local-names/registry.mjs";

/**
 * True when something answers on `port` of this computer. Connecting first
 * matters: on macOS a second program can bind a port another one is already
 * listening on, and would take its traffic.
 * @param {number} port
 */
export async function portInUse(port) {
  const answers = await Promise.all(["127.0.0.1", "::1"].map((host) => new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (/** @type {boolean} */ used) => { socket.destroy(); resolve(used); };
    socket.setTimeout(1000, () => done(true));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  })));
  return answers.includes(true);
}

/**
 * Chrome, Edge and Firefox open every *.localhost name themselves; Safari
 * asks the system, which may not know it.
 * @param {string | undefined} userAgent
 */
export function browserOpensLocalNames(userAgent) {
  return /\b(Chrome|Chromium|Edg|Firefox)\//.test(userAgent ?? "");
}

/**
 * Listen on `port` and redirect every request, path and query kept. Returns
 * null, and touches nothing, when another program has the port.
 * @param {{ port: number, name: () => string | null, target: (userAgent: string | undefined) => string }} options
 * @returns {Promise<{ close: () => void } | null>}
 */
export async function openOldAddress({ port, name, target }) {
  if (await portInUse(port)) return null;
  const server = http.createServer((req, res) => {
    const allowed = hostAllowed(req.headers.host, { name: name(), port });
    if (!allowed) {
      res.writeHead(421, { "content-type": "text/plain; charset=utf-8" }).end("Wrong host for this app.\n");
      return;
    }
    // "/..." only, so the request can never name another server.
    const to = target(req.headers["user-agent"]) + (req.url?.startsWith("/") ? req.url : "/");
    res.writeHead(307, { location: to, "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" });
    res.end(`GigRadar moved to ${to}\n`);
  });
  server.on("upgrade", (_req, socket) => socket.destroy());
  const open = await new Promise((resolve) => {
    server.once("error", () => resolve(false));
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => resolve(true));
  });
  if (!open) return null;
  server.on("error", () => {});
  return { close: () => { server.close(); server.closeAllConnections(); } };
}
