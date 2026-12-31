import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { listMcpTools, safeForKey } from "../mcp-probe.js";

// A stand-in partner on this computer (PANT-4914); no live service is called.
const KEY = "invented-key-123";
let server: http.Server | undefined;
afterEach(() => new Promise<void>((done) => {
  if (!server) return done();
  server.closeAllConnections();
  server.close(() => done());
  server = undefined;
}));

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;
async function serve(handler: Handler): Promise<string> {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => handler(req, res, body));
  });
  await new Promise<void>((ready) => server!.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/mcp`;
}

function mcp(pages: string[][], methods: string[] = []): Handler {
  return (req, res, body) => {
    if (req.headers.authorization !== `Bearer ${KEY}`) return void res.writeHead(401).end(`bad key ${req.headers.authorization}`);
    if (req.method !== "POST") return void res.writeHead(405).end();
    const message = JSON.parse(body) as { id?: number; method: string; params?: { cursor?: string } };
    methods.push(message.method);
    if (message.id === undefined) return void res.writeHead(202).end();
    const page = Number(message.params?.cursor ?? 0);
    const result = message.method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stand-in", version: "0.13.0" } }
      : { tools: pages[page]!.map((name) => ({ name, inputSchema: { type: "object" } })), ...(page + 1 < pages.length ? { nextCursor: String(page + 1) } : {}) };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  };
}

describe("listMcpTools (PANT-4914)", () => {
  it("lists every page of tools and calls none of them", async () => {
    const methods: string[] = [];
    const url = await serve(mcp([["twin_find"], ["twin_open"]], methods));
    expect(await listMcpTools(url, KEY)).toEqual({ outcome: "tools", version: "0.13.0", tools: ["twin_find", "twin_open"] });
    expect(new Set(methods)).toEqual(new Set(["initialize", "notifications/initialized", "tools/list"]));
  });

  it("reports a refused key without repeating the partner's words", async () => {
    const url = await serve(mcp([[]]));
    expect(await listMcpTools(url, "wrong-key")).toEqual({ outcome: "refused" });
  });

  it("tells a closed port from an answer that is not MCP", async () => {
    const url = await serve((_req, res) => void res.writeHead(500).end("secret text"));
    expect(await listMcpTools(url, KEY)).toEqual({ outcome: "failed", status: 500 });
    await new Promise<void>((done) => { server!.closeAllConnections(); server!.close(() => done()); });
    server = undefined;
    expect(await listMcpTools(url, KEY)).toEqual({ outcome: "unreachable" });
  });

  it("does not follow a redirect with the key", async () => {
    const seen: string[] = [];
    const url = await serve((req, res) => {
      seen.push(req.url!);
      res.writeHead(307, { location: "/elsewhere" }).end();
    });
    expect((await listMcpTools(url, KEY)).outcome).not.toBe("tools");
    expect(seen).not.toContain("/elsewhere");
  });

  it("gives up on a partner that never answers", async () => {
    const url = await serve(() => undefined);
    expect((await listMcpTools(url, KEY, undefined, 200)).outcome).toBe("unreachable");
  });

  it.each([
    ["https://partner.example.test/mcp", true], ["http://127.0.0.1:1/mcp", true], ["http://localhost:1", true], ["http://[::1]:1", true],
    ["http://partner.example.test/mcp", false], ["http://127.0.0.1.example.test", false], ["https://u:p@partner.example.test", false], ["ftp://localhost", false], ["nope", false],
  ])("safeForKey(%s) is %s", (url, safe) => {
    expect(safeForKey(url)).toBe(safe);
  });
});
