// A partner that knows only what its contract file says (contracts/*.json),
// over real HTTP. A call the contract does not have, or one that differs from
// it, is refused and written down, so a test can fail on it.
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

interface Answer { status: number; body: unknown }
type JsonSchema = Parameters<typeof z.fromJSONSchema>[0];

export interface Contract {
  plugin: string;
  /** The partner's release, or for a hosted partner the date its documentation was read. */
  release: string;
  basis: string;
  read: string[];
  calls: Record<string, {
    method: string;
    path: string;
    /** The exact header, or null when the call must carry no key. */
    authorization: string | null;
    appId?: string;
    /** What the body may hold. Without it there must be no body. */
    request?: JsonSchema;
    /** Given in turn; the last one stays. */
    answers: Answer[];
    refusals?: Record<string, Answer>;
  }>;
  mcp?: { path: string; authorization: string; tools: Record<string, JsonSchema> };
}

export const contract = (file: string) =>
  JSON.parse(readFileSync(new URL(`./contracts/${file}.json`, import.meta.url), "utf8")) as Contract;

/** What is wrong with `value` by the contract's schema, or null. */
export function differs(schema: JsonSchema, value: unknown): string | null {
  const read = z.fromJSONSchema(schema).safeParse(value);
  return read.success ? null : z.prettifyError(read.error);
}

export async function serveContract(from: Contract) {
  const made: string[] = [];
  const problems: string[] = [];
  const refusing = new Map<string, Answer>();

  const server = http.createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const reply = ({ status, body }: Answer) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    const refuse = (why: string) => {
      problems.push(`${req.method} ${req.url}: ${why}`);
      reply({ status: 418, body: { error: "outside_the_contract" } });
    };

    if (from.mcp && req.url === from.mcp.path) {
      if (req.headers.authorization !== from.mcp.authorization) return refuse("another key than the contract's");
      if (req.method !== "POST") return void res.writeHead(405).end();
      const message = JSON.parse(text) as { method: string };
      if (!["initialize", "notifications/initialized", "tools/list"].includes(message.method)) return refuse(message.method);
      made.push(`mcp ${message.method}`);
      const mcp = new Server({ name: "contract-stand-in", version: from.release }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: Object.keys(from.mcp!.tools).map((name) => ({ name, inputSchema: { type: "object" as const } })),
      }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await mcp.connect(transport);
      return transport.handleRequest(req, res, message);
    }

    const found = Object.entries(from.calls).find(([, call]) => call.method === req.method && call.path === req.url);
    if (!found) return refuse("not in the contract");
    const [name, call] = found;
    if ((req.headers.authorization ?? null) !== call.authorization) return refuse("another key than the contract's");
    if (req.headers["x-app-id"] !== call.appId) return refuse("another X-App-Id than the contract's");
    if (!call.request && text) return refuse("a body, where the contract has none");
    if (call.request) {
      if (!req.headers["content-type"]?.startsWith("application/json")) return refuse("not sent as JSON");
      const wrong = differs(call.request, JSON.parse(text || "null"));
      if (wrong) return refuse(wrong);
    }
    const times = made.filter((other) => other === name).length;
    made.push(name);
    reply(refusing.get(name) ?? call.answers[Math.min(times, call.answers.length - 1)]!);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** The contract's calls that arrived, in order. */
    made,
    /** What arrived and is not in the contract. */
    problems,
    /** From now on `call` gets one of the refusals the contract lists. */
    refuse(call: string, refusal: string) {
      const answer = from.calls[call]?.refusals?.[refusal];
      if (!answer) throw new Error(`The contract has no refusal "${refusal}" for ${call}`);
      refusing.set(call, answer);
    },
    async stop() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
