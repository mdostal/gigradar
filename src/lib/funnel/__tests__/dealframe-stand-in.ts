import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { TOOLS, type DealframeClient } from "../dealframe.js";

/**
 * An invented DealFrame, written from its public tool page (read 2026-12-31).
 * Nobody has compared it with the live service yet. All data here is made up.
 */
export type Row = Record<string, unknown>;
const METERED = ["create_account", "pull_icp_contacts", "generate_nurture_sequence_ai"];

export function standIn() {
  const state = {
    accounts: [] as Row[], contacts: [] as Row[], connections: [] as Row[], icps: [{ id: "icp1", name: "Leaders" }] as Row[],
    /** Whom a paid search finds. */
    found: [{ name: "Pat", title: "CTO", email: "pat@example.org", decision_maker: true }] as Row[],
    usage: { balance: 40, rate_card: [{ key: "a", label: "Invented lookup", cost: 7, unit: "per person" }] } as Row,
    descriptions: {} as Record<string, string>, hidden: [] as string[], destructive: [] as string[], fail: "",
    draft: { success: true, steps: [{ step_number: 1, subject: "Hello", body: "Discuss the opening" }] } as Row,
    calls: [] as { name: string; args: Row }[],
  };
  const add = (list: Row[], prefix: string, row: Row) => { const made = { id: `${prefix}${list.length + 1}`, ...row }; list.push(made); return made; };
  const paged = (list: Row[], args: Row) => {
    const page = Number(args.page ?? 1), size = Number(args.per_page ?? 25);
    return { data: list.slice((page - 1) * size, page * size), meta: { page, per_page: size, total: list.length } };
  };
  const at = (list: Row[], args: Row) => list.filter((row) => !args.account_id || row.account_id === args.account_id);

  function answer(name: string, args: Row): unknown {
    switch (name) {
      case "get_action_balance": return { data: state.usage };
      case "list_icps": return { data: state.icps };
      case "list_accounts": return paged(state.accounts.filter((row) => `${row.name} ${row.website}`.toLowerCase().includes(String(args.search ?? "").toLowerCase())), args);
      case "create_account": return { data: add(state.accounts, "a", { stage: "prospect", ...args }) };
      case "update_account": return { data: Object.assign(state.accounts.find((row) => row.id === args.id)!, args) };
      case "pull_icp_contacts": for (const row of state.found) add(state.contacts, "c", { account_id: args.account_id, ...row }); return { data: { added: state.found.length } };
      case "list_contacts": return paged(at(state.contacts, args), args);
      case "create_contact": return { data: add(state.contacts, "c", args) };
      case "list_connections": return paged(at(state.connections, args), args);
      case "generate_nurture_sequence_ai": return state.draft;
      case "get_nurture_sequence": return { data: { id: args.id, nurture_steps: [{ step_number: 1, subject: "Saved", body: "Saved text" }] } };
      default: throw new Error(`Not a tool the stand-in has: ${name}`);
    }
  }
  const list = () => ({
    tools: TOOLS.filter((name) => !state.hidden.includes(name)).map((name) => ({
      name, inputSchema: { type: "object" as const },
      description: state.descriptions[name] ?? (METERED.includes(name) ? "Costs actions. Invented." : "Free."),
      annotations: { readOnlyHint: /^(get|list)_/.test(name), destructiveHint: state.destructive.includes(name) },
    })),
  });
  const call = (name: string, args: Row) => {
    state.calls.push({ name, args });
    if (name === state.fail) return { isError: true, content: [{ type: "text" as const, text: "provider secret detail" }] };
    return { content: [{ type: "text" as const, text: JSON.stringify(answer(name, args)) }] };
  };
  const client = {
    listTools: async () => list(),
    callTool: async ({ name, arguments: args }: { name: string; arguments?: Row }) => call(name, args ?? {}),
  } as unknown as DealframeClient;

  /**
   * The same stand-in over real HTTP on this computer. Like the live service
   * (seen 2026-12-31) it lists its tools for any key; only a call needs `key`.
   */
  async function serve(key: string) {
    const http = createServer(async (req, res) => {
      const known = req.headers.authorization === `Bearer ${key}`;
      if (req.method !== "POST") { res.writeHead(405).end(); return; }
      const server = new Server({ name: "dealframe-stand-in", version: "1.0.0" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => list());
      server.setRequestHandler(CallToolRequestSchema, async ({ params }) => known ? call(params.name, params.arguments ?? {})
        : { isError: true, content: [{ type: "text" as const, text: "UNAUTHORIZED" }] });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    });
    await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
    return {
      url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/functions/v1/mcp-server`,
      close: () => new Promise<void>((done) => { http.close(() => done()); http.closeAllConnections(); }),
    };
  }
  const names = () => state.calls.map((made) => made.name);
  return { state, client, serve, names, spent: () => names().filter((name) => METERED.includes(name)) };
}
