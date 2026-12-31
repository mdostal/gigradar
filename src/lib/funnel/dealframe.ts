// DealFrame over its own MCP server. Tool names, arguments and shapes follow
// its published reference (https://app.dealframe.ai/docs/, read 2026-12-31);
// `npm run dealframe:check` compares them with what the live server lists.
// Only tools in TOOLS can be called. None of them sends a message, enrols
// anybody or buys anything, and one that costs credits needs a spend gate.
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { z } from "zod";
import { FunnelRegistry, plan, type Company, type FunnelAdapter, type Plan } from "./adapter.js";

/** An account's relationship map in DealFrame's own app, as its routes name it (read 2026-12-31; the docs don't). */
export const mapLink = (accountId: string) => `https://app.dealframe.ai/relationships/${encodeURIComponent(accountId)}`;
export const endpoint = "https://api.dealframe.ai/functions/v1/mcp-server";

/** Every tool GigRadar may call, with the arguments it uses. DealFrame calls its credits "actions". */
export const TOOLS = {
  get_action_balance: { metered: false, args: [] },
  list_accounts: { metered: false, args: ["search", "page", "per_page"] },
  list_contacts: { metered: false, args: ["account_id", "page", "per_page"] },
  list_connections: { metered: false, args: ["account_id", "page", "per_page"] },
  list_signals: { metered: false, args: ["kind", "limit"] },
  create_account: { metered: true, args: ["name", "website", "description"] },
  create_contact: { metered: false, args: ["name", "account_id", "title", "email", "phone", "linkedin_url"] },
  update_account: { metered: false, args: ["id", "stage"] },
} as const satisfies Record<string, { metered: boolean; args: readonly string[] }>;
export type ToolName = keyof typeof TOOLS;

/** What GigRadar does with DealFrame, and the tools each needs. */
export const OPERATIONS: Record<string, readonly ToolName[]> = {
  "Take in signals": ["list_signals"],
  "Take in people": ["list_accounts", "list_contacts"],
  "Read the relationship map": ["list_accounts", "list_contacts", "list_connections"],
  "Add a company": ["list_accounts", "create_account"],
  "Add a person": ["list_accounts", "list_contacts", "create_contact"],
  "Move a company's stage": ["list_accounts", "update_account"],
  "Show the balance and prices": ["get_action_balance"],
};

export type DealFrameClient = Pick<Client, "callTool" | "listTools">;
/** Asked before a call that costs credits. Throws, or returns false, to stop it. `actions` is null when no price is published. */
export type SpendGate = (cost: { tool: ToolName; actions: number | null }) => boolean | Promise<boolean>;

const id = z.union([z.string().min(1), z.number()]).transform(String);
const text = z.string().nullish();
const account = z.object({ id, name: z.string(), website: text });
const contact = z.object({ id, name: z.string(), title: text, account_id: id.nullish(), email: text, phone: text, linkedin_url: text, decision_maker: z.boolean().nullish() });
const connection = z.object({ source_contact_id: id, target_contact_id: id, relationship_type: text, connection_source: text });
const rate = z.object({ key: z.string(), label: z.string().nullish(), cost: z.number().nonnegative(), unit: text });
const accountSignal = z.object({
  id, signals: z.array(z.unknown()), signal_citations: z.array(z.string()).nullish(), account: z.object({ id, name: z.string() }).nullish(),
});
const contactSignal = z.object({ id, signals: z.array(z.unknown()), contact: z.object({ id, name: z.string(), title: text, account_id: id.nullish() }).nullish() });

export type DealFrameContact = z.infer<typeof contact>;
const METERED = /\bmetered\b|\b(?:costs?|spends?|uses?)\s+(?!(?:no|0|zero)\b)(?:[\w.-]+\s+){0,3}?actions?\b/i;

/** The host of a website, without "www." */
export function hostOf(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value.trim()}`).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

async function listed(client: DealFrameClient) {
  const tools: Awaited<ReturnType<DealFrameClient["listTools"]>>["tools"] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const result = await client.listTools(cursor ? { cursor } : undefined);
    tools.push(...result.tools);
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  return tools;
}

/** The typed calls. Error text of the provider is never passed on: it can hold a key or somebody's data. */
export function dealframeCalls(client: DealFrameClient, spend?: SpendGate) {
  let live: Promise<Map<string, boolean>> | undefined;
  let prices: Promise<Map<string, number>> | undefined;

  async function raw(tool: ToolName, args: Record<string, unknown>): Promise<unknown> {
    const result = await client.callTool({ name: tool, arguments: args });
    if (result.isError) throw new Error(`DealFrame rejected ${tool}`);
    if (result.structuredContent) return result.structuredContent;
    const block = z.array(z.object({ type: z.literal("text"), text: z.string() })).length(1).safeParse(result.content);
    try {
      if (block.success) return JSON.parse(block.data[0]!.text) as unknown;
    } catch { /* below */ }
    throw new Error(`DealFrame answered ${tool} in a form GigRadar does not know`);
  }
  function shape<T>(tool: ToolName, schema: z.ZodType<T>, value: unknown): T {
    // Lists come as { data, meta }, or as the bare value.
    const inner = value !== null && typeof value === "object" && "data" in value ? value.data : value;
    const parsed = schema.safeParse(inner);
    if (!parsed.success) throw new Error(`DealFrame answered ${tool} in a form GigRadar does not know`);
    return parsed.data;
  }
  async function rates() {
    return shape("get_action_balance", z.object({ balance: z.number().nullish(), rate_card: z.array(rate) }), await raw("get_action_balance", {}));
  }
  async function call<T>(tool: ToolName, args: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> {
    // What the server says now decides whether a tool costs credits, also when that changed since the docs were read.
    live ??= listed(client).then((tools) => new Map(tools.map((item) => [item.name, METERED.test(item.description ?? "")])));
    const costs = (await live).get(tool);
    if (costs === undefined) throw new Error(`DealFrame does not offer ${tool} to this key`);
    if (costs || TOOLS[tool].metered) {
      prices ??= rates().then((card) => new Map(card.rate_card.map((entry) => [entry.key, entry.cost])), () => new Map<string, number>());
      const actions = (await prices).get(tool) ?? null;
      if (!spend || !(await spend({ tool, actions }))) throw new Error(`${tool} costs DealFrame credits (${actions ?? "price not published"}) and was not allowed`);
    }
    return shape(tool, schema, await raw(tool, args));
  }
  async function pages<T>(tool: ToolName, args: Record<string, unknown>, item: z.ZodType<T>): Promise<T[]> {
    const rows: T[] = [];
    for (let page = 1; page <= 20; page += 1) {
      const batch = await call(tool, { ...args, page, per_page: 100 }, z.array(item));
      rows.push(...batch);
      if (batch.length < 100) return rows;
    }
    throw new Error(`DealFrame has more rows for ${tool} than GigRadar reads`);
  }

  return {
    rates,
    async findAccount(target: { domain?: string; name: string }) {
      const domain = hostOf(target.domain);
      const same = (value: string) => value.trim().toLowerCase() === target.name.trim().toLowerCase();
      for (const search of [...(domain ? [domain] : []), target.name]) {
        const found = await pages("list_accounts", { search }, account);
        const match = found.filter((row) => (domain ? hostOf(row.website) === domain : same(row.name)));
        // Two accounts with one domain: writing to a guess would change the wrong one.
        if (match.length > 1) throw new Error("DealFrame has this company more than once");
        if (match[0]) return match[0];
      }
      return null;
    },
    contacts: (accountId: string) => pages("list_contacts", { account_id: accountId }, contact),
    connections: (accountId: string) => pages("list_connections", { account_id: accountId }, connection),
    signals: (limit = 100) => call("list_signals", { kind: "all", limit }, z.object({ account_signals: z.array(accountSignal).default([]), contact_signals: z.array(contactSignal).default([]) })),
    write: (tool: "create_account" | "create_contact" | "update_account", args: Record<string, unknown>) => call(tool, args, z.unknown()),
  };
}

export interface DealFrameOptions {
  /** The company behind an opportunity, as the owner approved it. DealFrame has no field for our id. */
  targetOf: (opportunityId: string) => Pick<Company, "domain" | "name"> | null;
  /** The words to send, from the owner. DealFrame has no tool that returns a drafted sequence. */
  sequence?: Plan["sequence"];
  spend?: SpendGate;
}

// DealFrame's default stages. "Contacted" and "replied" do not move a card there.
const STAGES: Record<string, string> = { qualified: "qualified", booked: "opportunity", disqualified: "inactive" };

export function dealframe(client: DealFrameClient, options: DealFrameOptions): FunnelAdapter {
  const calls = dealframeCalls(client, options.spend);
  const accountOf = async (target: { domain: string; name: string } | null) => {
    const found = target && await calls.findAccount(target);
    if (!found) throw new Error("This company is not in DealFrame");
    return found;
  };
  return {
    async upsertCompany(company) {
      if (await calls.findAccount(company)) return;
      await calls.write("create_account", { name: company.name, website: `https://${company.domain}`, description: company.icp });
    },
    async upsertProspect(person) {
      const { id: accountId } = await accountOf(options.targetOf(person.opportunityId));
      const same = (a?: string | null, b?: string | null) => Boolean(a && b && a.trim().toLowerCase().replace(/\/+$/, "") === b.trim().toLowerCase().replace(/\/+$/, ""));
      const known = (await calls.contacts(accountId)).some((row) => same(row.email, person.email) || same(row.linkedin_url, person.linkedin) || same(row.name, person.name));
      if (known) return;
      await calls.write("create_contact", {
        account_id: accountId, name: person.name, title: person.role,
        ...(person.email ? { email: person.email } : {}), ...(person.phone ? { phone: person.phone } : {}), ...(person.linkedin ? { linkedin_url: person.linkedin } : {}),
      });
    },
    async fetchStakeholderMap(companyDomain) {
      const { id: accountId } = await accountOf({ domain: companyDomain, name: companyDomain });
      const people = await calls.contacts(accountId);
      return relationshipMap(people, await calls.connections(accountId));
    },
    async generateCallList(approvedTargetIds) {
      if (!options.sequence?.length) throw new Error("Give the words to send: DealFrame has no tool that returns them");
      const contacts: Plan["contacts"] = [];
      for (const opportunityId of approvedTargetIds) {
        const { id: accountId } = await accountOf(options.targetOf(opportunityId));
        for (const row of await calls.contacts(accountId)) {
          const reach = { phone: row.phone, email: row.email, linkedin: row.linkedin_url };
          if (!row.title?.trim() || options.sequence.some((step) => !reach[step.channel]?.trim())) continue;
          contacts.push({ opportunityId, name: row.name, role: row.title, ...Object.fromEntries(Object.entries(reach).filter(([, value]) => value?.trim())) });
        }
      }
      return plan.parse({ contacts, sequence: options.sequence });
    },
    async syncPipelineStage(opportunityId, stage) {
      const next = STAGES[stage];
      if (!next) return;
      const { id: accountId } = await accountOf(options.targetOf(opportunityId));
      await calls.write("update_account", { id: accountId, stage: next });
    },
  };
}

/** Contacts and "reports to" lines, in our shape. People without a role are left out: they answer nothing about who owns a problem. */
export function relationshipMap(people: DealFrameContact[], lines: Array<z.infer<typeof connection>>) {
  const byId = new Map(people.map((row) => [row.id, row.name]));
  return people.filter((row) => row.title?.trim() && row.name.trim()).map((row) => {
    const boss = lines.find((line) => line.relationship_type === "reports_to" && line.source_contact_id === row.id);
    const reportsTo = boss && byId.get(boss.target_contact_id)?.trim();
    return { name: row.name, role: row.title!, ...(reportsTo ? { reportsTo } : {}) };
  });
}

export function defaultRegistry(...args: Parameters<typeof dealframe>) {
  return new FunnelRegistry().register("dealframe", dealframe(...args));
}

export interface ToolCheck {
  total: number;
  operations: Array<{ operation: string; fits: boolean; tools: Array<{ tool: ToolName; problem: string | null; metered: boolean; price: number | null }> }>;
  balance: number | null;
  names: string[];
}

/** Read-only: lists the server's tools and says which of our operations fit. Calls nothing that costs credits. */
export async function checkTools(client: DealFrameClient): Promise<ToolCheck> {
  const tools = new Map((await listed(client)).map((tool) => [tool.name, tool]));
  const card = tools.has("get_action_balance") && !METERED.test(tools.get("get_action_balance")!.description ?? "")
    ? await dealframeCalls(client).rates().catch(() => null) : null;
  const look = (name: ToolName) => {
    const tool = tools.get(name);
    const metered = TOOLS[name].metered || METERED.test(tool?.description ?? "");
    const known = Object.keys(tool?.inputSchema.properties ?? {});
    const missing = TOOLS[name].args.filter((arg) => !known.includes(arg));
    const extra = (tool?.inputSchema.required ?? []).filter((arg) => !(TOOLS[name].args as readonly string[]).includes(arg));
    const problem = !tool ? "not offered to this key"
      : missing.length ? `does not take ${missing.join(", ")}`
      : extra.length ? `also needs ${extra.join(", ")}` : null;
    return { tool: name, problem, metered, price: card?.rate_card.find((entry) => entry.key === name)?.cost ?? null };
  };
  const operations = Object.entries(OPERATIONS).map(([operation, names]) => {
    const parts = names.map(look);
    return { operation, fits: parts.every((part) => part.problem === null), tools: parts };
  });
  return { total: tools.size, operations, balance: card?.balance ?? null, names: [...tools.keys()].sort() };
}
