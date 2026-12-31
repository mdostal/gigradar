/**
 * DealFrame as a FunnelAdapter (PANT-4914), over its hosted MCP server.
 *
 * - Every tool is looked up in the server's own list before it is called, so
 *   nobody types tool names, and a renamed tool stops with a plain sentence.
 * - Reading is free; some tools spend the workspace's "actions". `quote()`
 *   reads the balance and prices first, and only what it announced may spend,
 *   once each. A tool that starts to charge is refused, not run.
 * - An account or contact that is already there is used again, never bought twice.
 * - Tools that send or start messages are not in `TOOLS`; one the server
 *   marks as destructive is refused as well.
 *
 * Written from DealFrame's public docs; the shape of its answers is not
 * documented for MCP, so reading them is tolerant and an unreadable list is an
 * error, never "nothing there" (that would buy the same company again).
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { safeForKey } from "../plugins/mcp-probe.js";
import { FunnelProblem, FunnelRegistry, type Cost, type FunnelAdapter, type Prospect } from "./adapter.js";

/** Every DealFrame tool GigRadar uses. The plugins page checks that the key can see them (plugins.manifest.json). */
export const TOOLS = [
  "get_action_balance", "list_icps", "list_accounts", "create_account", "update_account", "pull_icp_contacts",
  "list_contacts", "create_contact", "list_connections", "generate_nurture_sequence_ai", "get_nurture_sequence",
] as const;
type Tool = (typeof TOOLS)[number];

/** How many people one run may add to a company. Each one costs an email lookup. */
const PEOPLE = 3;
const CALL_TIMEOUT_MS = 120_000;
const PER_PAGE = 100;
const MAX_PAGES = 20;

const STEPS: Partial<Record<Tool, string>> = {
  create_account: "Add the company, if DealFrame does not have it yet. DealFrame may then research it by itself.",
  pull_icp_contacts: `Find up to ${PEOPLE} people who fit your ideal customer profile, with an email lookup for each. Skipped if DealFrame already has someone there with an email address.`,
  generate_nurture_sequence_ai: "Draft an email sequence for one person.",
};

export type DealframeClient = Pick<Client, "callTool" | "listTools">;
type Row = Record<string, unknown>;

const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const unreadable = (tool: Tool) => new FunnelProblem(`DealFrame answered ${tool} in a form GigRadar cannot read. Nothing more was run.`);

/** The object inside `{data: …}`, or the value itself. */
const inner = (value: unknown): unknown => (isRow(value) && value.data !== undefined && value.data !== null ? value.data : value);

/** The rows of a list answer: the array itself, or the only array in the object. */
function rows(tool: Tool, value: unknown): Row[] {
  const body = inner(value);
  const lists = Array.isArray(body) ? [body] : isRow(body) ? Object.values(body).filter(Array.isArray) : [];
  if (lists.length !== 1 || !lists[0]!.every(isRow)) throw unreadable(tool);
  return lists[0] as Row[];
}

/** The one record in an answer, which must have an id: the object itself, or one object nested in it. */
function one(tool: Tool, value: unknown): Row & { id: string } {
  const body = inner(value);
  const found = isRow(body) ? [body, ...Object.values(body).filter(isRow)].find((row) => str(row.id)) : undefined;
  if (!found) throw unreadable(tool);
  return found as Row & { id: string };
}

function host(website: unknown): string | undefined {
  const text = str(website);
  if (!text) return undefined;
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return undefined;
  }
}

function sequenceSteps(value: unknown): Row[] | undefined {
  const body = inner(value);
  if (!isRow(body)) return undefined;
  for (const holder of [body, ...Object.values(body).filter(isRow)]) {
    const steps = holder.steps ?? holder.nurture_steps;
    if (Array.isArray(steps) && steps.length > 0 && steps.every(isRow)) return steps;
  }
  return undefined;
}

export function dealframe(client: DealframeClient): FunnelAdapter {
  let offered: Promise<Map<string, { spends: boolean; destructive: boolean }>> | undefined;
  /** Metered tools the owner has been shown the cost of and that have not run yet. */
  const announced = new Set<Tool>();
  const accounts = new Map<string, string>();
  const objectives = new Map<string, string>();

  async function readTools() {
    const found = new Map<string, { spends: boolean; destructive: boolean }>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await client.listTools(cursor ? { cursor } : undefined);
      for (const tool of result.tools) {
        found.set(tool.name, {
          // DealFrame's documented markers for a tool that draws from the balance.
          spends: /^\s*costs actions|metered:\s*spends actions/i.test(tool.description ?? ""),
          destructive: tool.annotations?.destructiveHint === true,
        });
      }
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return found;
  }

  async function lookUp(tool: Tool) {
    offered ??= readTools();
    const info = (await offered).get(tool);
    if (!info) throw new FunnelProblem(`DealFrame does not offer "${tool}" to this key. Check the key's access in DealFrame, or update GigRadar.`);
    return info;
  }

  async function call(tool: Tool, args: Record<string, unknown> = {}): Promise<unknown> {
    const { spends, destructive } = await lookUp(tool);
    if (destructive) throw new FunnelProblem(`DealFrame now marks "${tool}" as one that sends or removes something. GigRadar did not run it.`);
    if ((spends || STEPS[tool]) && !announced.delete(tool)) {
      throw new FunnelProblem(`"${tool}" would spend DealFrame actions you have not been shown. GigRadar did not run it.`);
    }
    const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS });
    // The provider's own error text can hold anything, so only the tool is named.
    if (result.isError) {
      throw new FunnelProblem(`DealFrame refused ${tool}. Common reasons: a read-only key, a used-up balance, or the key's daily limit.`);
    }
    if (result.structuredContent) return result.structuredContent;
    for (const block of Array.isArray(result.content) ? result.content : []) {
      if (block.type !== "text") continue;
      try {
        return JSON.parse(block.text) as unknown;
      } catch {
        // A sentence next to the JSON is not the answer.
      }
    }
    throw unreadable(tool);
  }

  async function all(tool: Tool, args: Record<string, unknown>): Promise<Row[]> {
    const found: Row[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const batch = rows(tool, await call(tool, { ...args, page, per_page: PER_PAGE }));
      found.push(...batch);
      if (batch.length < PER_PAGE) return found;
    }
    throw new FunnelProblem(`DealFrame lists too many rows for ${tool} to search them all. Nothing more was run.`);
  }

  async function findAccount(domain: string, name?: string): Promise<(Row & { id: string }) | undefined> {
    const wanted = host(domain);
    for (const search of [domain, name]) {
      if (!search) continue;
      const match = (await all("list_accounts", { search })).find((row) => str(row.id) && host(row.website) === wanted);
      if (match) return match as Row & { id: string };
    }
    return undefined;
  }

  const people = (account: string) => all("list_contacts", { account_id: account });
  const emailOf = (row: Row) => z.email().safeParse(str(row.email)).data;
  const roleOf = (row: Row) => str(row.title) ?? str(row.department) ?? "Role not listed";

  function accountOf(key: string): string {
    const id = accounts.get(key);
    if (!id) throw new FunnelProblem("This company was not opened in DealFrame first.");
    return id;
  }

  return {
    async quote(): Promise<Cost> {
      announced.clear();
      for (const tool of TOOLS) await lookUp(tool);
      const usage = inner(await call("get_action_balance"));
      const rates = isRow(usage) ? usage.rate_card : undefined;
      const balance = isRow(usage) && typeof usage.balance === "number" ? usage.balance : undefined;
      const prices = (Array.isArray(rates) ? rates : []).filter(isRow).flatMap((rate) => {
        const label = str(rate.label) ?? str(rate.key);
        return label && typeof rate.cost === "number" ? [`${label}: ${rate.cost} ${[rate.cost === 1 ? "action" : "actions", str(rate.unit)].filter(Boolean).join(" ")}`] : [];
      });
      if (balance === undefined || prices.length === 0) {
        throw new FunnelProblem("DealFrame did not say what its actions cost, so GigRadar ran nothing.");
      }
      if (rows("list_icps", await call("list_icps")).length === 0) {
        throw new FunnelProblem("DealFrame has no ideal customer profile yet. Add one there first; without it, a search for people finds nobody.");
      }
      const steps = Object.entries(STEPS);
      for (const [tool] of steps) announced.add(tool as Tool);
      return { balance, steps: steps.map(([, step]) => step), prices };
    },

    async upsertCompany(company) {
      let account = await findAccount(company.domain, company.name);
      if (!account && (await all("list_accounts", { search: company.name }))
        .some((row) => !str(row.website) && str(row.name)?.toLowerCase() === company.name.toLowerCase())) {
        throw new FunnelProblem(`DealFrame already has a company called "${company.name}" without a website. Add its website there, so GigRadar can tell whether it is the same one.`);
      }
      account ??= one("create_account", await call("create_account", { name: company.name, website: `https://${company.domain}` }));
      accounts.set(company.opportunityId, account.id);
      accounts.set(company.domain, account.id);
      objectives.set(company.opportunityId, `Start a conversation with ${company.name} about: ${company.icp}`);
    },

    async fetchStakeholderMap(companyDomain) {
      const account = accountOf(companyDomain);
      let contacts = await people(account);
      if (!contacts.some(emailOf)) {
        await call("pull_icp_contacts", { account_id: account, limit: PEOPLE, enrich: "email" });
        contacts = await people(account);
      }
      const names = new Map(contacts.map((row) => [str(row.id), str(row.name)]));
      const boss = new Map((await all("list_connections", { account_id: account }))
        .filter((edge) => edge.relationship_type === "reports_to")
        .map((edge) => [str(edge.source_contact_id), names.get(str(edge.target_contact_id))]));
      return contacts.flatMap((row) => {
        const name = str(row.name);
        const reportsTo = boss.get(str(row.id));
        return name ? [{ name, role: roleOf(row), ...(reportsTo ? { reportsTo } : {}) }] : [];
      });
    },

    /** One person per opportunity: DealFrame writes each sequence to one person by name, so it must not go to another. */
    async generateCallList([opportunityId, ...others]) {
      if (!opportunityId || others.length > 0) throw new FunnelProblem("DealFrame plans one opportunity at a time.");
      const reachable = (await people(accountOf(opportunityId))).filter((row) => str(row.id) && str(row.name) && emailOf(row));
      const person = reachable.find((row) => row.decision_maker === true) ?? reachable[0];
      if (!person) throw new FunnelProblem("DealFrame has nobody with an email address at this company, so there is no one to write to.");
      const draft = await call("generate_nurture_sequence_ai", { contact_id: person.id, objective: objectives.get(opportunityId) });
      const steps = sequenceSteps(draft)
        ?? sequenceSteps(await call("get_nurture_sequence", { id: one("generate_nurture_sequence_ai", draft).id }));
      const sequence = (steps ?? []).map((step) => {
        const body = str(step.body);
        if (!body) throw unreadable("generate_nurture_sequence_ai");
        const subject = str(step.subject);
        return { channel: "email" as const, message: subject ? `Subject: ${subject}\n\n${body}` : body };
      });
      if (sequence.length === 0) throw unreadable("generate_nurture_sequence_ai");
      const phone = str(person.phone);
      const linkedin = z.url().safeParse(str(person.linkedin_url)).data;
      const contact: Prospect = {
        opportunityId, name: str(person.name)!, role: roleOf(person), email: emailOf(person)!,
        ...(phone ? { phone } : {}), ...(linkedin ? { linkedin } : {}),
      };
      return { contacts: [contact], sequence };
    },

    async upsertProspect(contact) {
      const account = accountOf(contact.opportunityId);
      const email = contact.email?.toLowerCase();
      const known = (await people(account)).some((row) => (email ? emailOf(row)?.toLowerCase() === email : str(row.name) === contact.name));
      if (known) return;
      await call("create_contact", {
        account_id: account, name: contact.name, title: contact.role,
        ...(contact.email ? { email: contact.email } : {}), ...(contact.phone ? { phone: contact.phone } : {}),
        ...(contact.linkedin ? { linkedin_url: contact.linkedin } : {}),
      });
    },

    /**
     * Moves the account forward only, along DealFrame's default stages. A
     * first contact or a plain reply is not a stage there, and an account on
     * a stage of the owner's own, or gone from DealFrame, is left alone.
     */
    async syncPipelineStage(target, stage) {
      const next = { qualified: "qualified", booked: "opportunity", disqualified: "inactive" }[stage];
      if (!next) return;
      const account = await findAccount(target.domain, target.name);
      if (!account) return;
      const from = { qualified: ["prospect"], opportunity: ["prospect", "qualified"], inactive: ["prospect", "qualified"] }[next]!;
      if (!from.includes(str(account.stage) ?? "")) return;
      await call("update_account", { id: account.id, stage: next });
    },
  };
}

/** A client that connects on the first call. The key goes only to https or this computer, never past a redirect. */
export function dealframeClient(url: string, key: string): DealframeClient & { close(): Promise<void> } {
  if (!safeForKey(url)) throw new FunnelProblem("GigRadar sends the DealFrame key only to an https address, or one on this computer.");
  const client = new Client({ name: "gigradar", version: "1.0.0" });
  let connected: Promise<void> | undefined;
  const connect = () => (connected ??= client.connect(new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${key}` }, redirect: "error" },
  })));
  return {
    callTool: async (...args) => { await connect(); return client.callTool(...args); },
    listTools: async (...args) => { await connect(); return client.listTools(...args); },
    close: () => client.close(),
  };
}

export function defaultRegistry(client: DealframeClient) {
  return new FunnelRegistry().register("dealframe", dealframe(client));
}
