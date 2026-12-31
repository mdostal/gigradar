// A partner that keeps to Vulcan's docs/connections.md, on a free port and in
// the list of running apps, for tests. Everything in it is invented.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { register, unregister } from "../../../../vendor/local-names/registry.mjs";

export interface StandIn {
  url: string;
  /** What arrived: method, path, the headers that matter and the body. */
  calls: Array<{ method: string; path: string; appId?: string; authorization?: string; body: unknown }>;
  /** The owner's side. */
  answer: "pending" | "denied" | string[];
  paused: boolean;
  /** An answer that takes the place of the partner's own, for the next calls. */
  broken: { status: number; body?: string; location?: string } | null;
  keys: Map<string, string>;
  stop(): Promise<void>;
}

export async function standInPartner(dir: string, options: { id?: string; name?: string; version?: string; connect?: string | null } = {}): Promise<StandIn> {
  const { id = "stand-in-install", name = "sosia", version = "0.13.0", connect = "/connect" } = options;
  let ask: { id: string; token: string; from: string } | null = null;
  const server = http.createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    const { authorization } = req.headers;
    const appId = req.headers["x-app-id"] as string | undefined;
    partner.calls.push({ method: req.method!, path: req.url!, appId, authorization, body });
    const reply = (status: number, value: unknown) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    if (partner.broken) {
      const { status, body: raw = "", location } = partner.broken;
      return res.writeHead(status, location ? { Location: location } : {}).end(raw);
    }
    const bearer = authorization?.replace(/^Bearer /, "") ?? "";
    if (req.method === "POST" && req.url === "/connect/asks") {
      ask = { id: `ask-${partner.calls.length}`, token: `poll-${partner.calls.length}`, from: body.from.id };
      return reply(202, { ask_id: ask.id, poll_token: ask.token });
    }
    if (ask && req.url === `/connect/asks/${ask.id}` && bearer === ask.token) {
      if (partner.answer === "pending" || partner.answer === "denied") return reply(200, { status: partner.answer });
      const key = `key-${partner.calls.length}`;
      partner.keys.set(key, ask.from);
      ask = null;
      return reply(200, { status: "granted", key, scopes: partner.answer });
    }
    if (req.url?.startsWith("/connect/asks/")) return reply(404, { error: "not_found" });
    if (!req.url?.startsWith("/connect/")) return reply(404, { error: "not_found" });
    if (!appId || partner.keys.get(bearer) !== appId) return reply(401, { error: "not_connected" });
    if (req.url === "/connect/check") return reply(200, { scopes: partner.answer, paused: partner.paused });
    if (req.method === "POST" && req.url === "/connect/end") {
      partner.keys.delete(bearer);
      return reply(200, { ended: true });
    }
    return reply(404, { error: "not_found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const partner: StandIn = {
    url, calls: [], answer: "pending", paused: false, broken: null, keys: new Map(),
    async stop() {
      unregister(name, id, { dir });
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  await register(name, { id, url, version, health: "/healthz", ...(connect ? { connect } : {}) }, { dir });
  return partner;
}
