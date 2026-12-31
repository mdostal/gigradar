import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { pluginManifest } from "../../plugins/manifest.js";
import { listMcpTools } from "../../plugins/mcp-probe.js";
import { FunnelProblem, plan, stakeholderMap } from "../adapter.js";
import { dealframe, dealframeClient, TOOLS } from "../dealframe.js";
import { standIn } from "./dealframe-stand-in.js";

const target = { opportunityId: "board:1", domain: "example.org", name: "Example", icp: "Engineering" };
const outcome = { id: "1", batchId: "b", kind: "reply" as const, occurredAt: "2026-01-01T00:00:00Z", detail: "Fixture" };

async function walk(crm: ReturnType<typeof dealframe>) {
  await crm.quote!();
  await crm.upsertCompany(target);
  const map = stakeholderMap.parse(await crm.fetchStakeholderMap(target.domain));
  return { map, plan: plan.parse(await crm.generateCallList([target.opportunityId])) };
}

describe("DealFrame adapter (PANT-4914)", () => {
  it("asks the plugins page to check exactly the tools it uses, and none that sends", () => {
    const probe = pluginManifest().plugins.find((p) => p.id === "plugin.funnel.dealframe")!.probe;
    expect(probe.kind === "mcp" && probe.tools).toEqual([...TOOLS]);
    expect(TOOLS.filter((name) => /send|activate|enroll|campaign|cadence|call_|slack/.test(name))).toEqual([]);
  });

  it("quotes balance, steps and prices for free, without naming the target", async () => {
    const df = standIn();
    const cost = await dealframe(df.client).quote!();
    expect(cost).toMatchObject({ balance: 40, prices: ["Invented lookup: 7 actions per person"] });
    expect(cost.steps).toHaveLength(3);
    expect(df.spent()).toEqual([]);
    expect(df.state.calls.map((made) => made.args)).toEqual([{}, {}]);
  });

  it("adds a new company, finds people and drafts for one of them, paying once each", async () => {
    const df = standIn();
    df.state.found.unshift({ name: "Sam", department: "Engineering", email: "sam@example.org" });
    df.state.connections.push({ account_id: "a1", source_contact_id: "c1", target_contact_id: "c2", relationship_type: "reports_to" });
    const crm = dealframe(df.client);
    const result = await walk(crm);
    expect(result.map).toEqual([{ name: "Sam", role: "Engineering", reportsTo: "Pat" }, { name: "Pat", role: "CTO" }]);
    expect(result.plan).toEqual({
      contacts: [{ opportunityId: "board:1", name: "Pat", role: "CTO", email: "pat@example.org" }],
      sequence: [{ channel: "email", message: "Subject: Hello\n\nDiscuss the opening" }],
    });
    expect(df.spent()).toEqual(["create_account", "pull_icp_contacts", "generate_nurture_sequence_ai"]);
    expect(df.state.calls.find((made) => made.name === "pull_icp_contacts")!.args).toEqual({ account_id: "a1", limit: 3, enrich: "email" });
    await crm.upsertProspect(result.plan.contacts[0]!);
    expect(df.names()).not.toContain("create_contact");
    await crm.upsertProspect({ ...result.plan.contacts[0]!, name: "Lee", email: "lee@example.org" });
    expect(df.state.contacts.at(-1)).toMatchObject({ account_id: "a1", name: "Lee", email: "lee@example.org" });
  });

  it("uses a company and people that are already there instead of paying again", async () => {
    const df = standIn();
    // More than one page of near matches comes first.
    for (let i = 0; i < 120; i++) df.state.accounts.push({ id: `x${i}`, name: "Other", website: `https://n${i}.example.org` });
    df.state.accounts.push({ id: "mine", name: "Example Inc", website: "https://www.Example.org/about" });
    df.state.contacts.push({ id: "c9", account_id: "mine", name: "Kim", title: "VP", email: "kim@example.org" });
    expect((await walk(dealframe(df.client))).plan.contacts[0]).toMatchObject({ name: "Kim" });
    expect(df.spent()).toEqual(["generate_nurture_sequence_ai"]);
  });

  it("never spends on what was not quoted, or twice on one quote", async () => {
    const df = standIn();
    const crm = dealframe(df.client);
    await expect(crm.upsertCompany(target)).rejects.toThrow("not been shown");
    await walk(crm);
    await expect(crm.generateCallList([target.opportunityId])).rejects.toThrow("not been shown");
    expect(df.spent()).toHaveLength(3);
    // A tool that was free and now charges is refused as well.
    const charged = standIn();
    charged.state.descriptions.list_accounts = "Metered: spends actions.";
    await expect(walk(dealframe(charged.client))).rejects.toThrow("not been shown");
    expect(charged.names()).not.toContain("list_accounts");
  });

  it.each<[string, (state: ReturnType<typeof standIn>["state"]) => void, string]>([
    ["a missing tool", (s) => { s.hidden = ["pull_icp_contacts"]; }, "pull_icp_contacts"],
    ["no readable price", (s) => { s.usage = { balance: 4 }; }, "what its actions cost"],
    ["no customer profile", (s) => { s.icps = []; }, "ideal customer profile"],
    ["a read-only or empty key", (s) => { s.fail = "create_account"; }, "read-only key"],
    ["a same-named company without a website", (s) => { s.accounts = [{ id: "q", name: "example" }]; }, "without a website"],
    ["a tool now marked as sending", (s) => { s.destructive = ["create_account"]; }, "sends or removes"],
    ["nobody with an email", (s) => { s.found = [{ name: "Pat" }]; }, "nobody with an email"],
    ["an unreadable draft", (s) => { s.draft = { id: "s", steps: [{ subject: "x" }] }; }, "cannot read"],
  ])("stops in plain words on %s", async (_label, change, words) => {
    const df = standIn();
    change(df.state);
    const error = await walk(dealframe(df.client)).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(FunnelProblem);
    expect(String(error)).toContain(words);
    expect(String(error)).not.toContain("provider secret detail");
  });

  it("does not take an unreadable list for an empty one", async () => {
    const df = standIn();
    const client = { ...df.client, callTool: async (request: { name: string }) => request.name === "list_accounts"
      ? { content: [{ type: "text", text: '{"message":"busy"}' }] } : df.client.callTool(request) } as typeof df.client;
    await expect(walk(dealframe(client))).rejects.toThrow("cannot read");
    expect(df.spent()).toEqual([]);
  });

  it("reads a saved draft when the answer holds only its id", async () => {
    const df = standIn();
    df.state.draft = { data: { id: "s1" } };
    expect((await walk(dealframe(df.client))).plan.sequence).toEqual([{ channel: "email", message: "Subject: Saved\n\nSaved text" }]);
  });

  it("moves a stage forward only, in a new process, and leaves the rest alone", async () => {
    const df = standIn();
    df.state.accounts.push({ id: "a1", name: "Example", website: "example.org", stage: "prospect" });
    const move = (stage: Parameters<ReturnType<typeof dealframe>["syncPipelineStage"]>[1]) => dealframe(df.client).syncPipelineStage(target, stage, outcome);
    const stage = () => df.state.accounts[0]!.stage;
    await move("contacted"); await move("replied");
    expect(df.state.calls).toEqual([]);
    await move("qualified"); expect(stage()).toBe("qualified");
    await move("booked"); expect(stage()).toBe("opportunity");
    await move("qualified"); await move("disqualified"); expect(stage()).toBe("opportunity");
    df.state.accounts[0]!.stage = "the owner's own";
    await move("booked"); expect(stage()).toBe("the owner's own");
    df.state.accounts = [];
    await move("booked");
    expect(df.spent()).toEqual([]);
  });
});

describe("DealFrame over HTTP", () => {
  it("connects with the key, and the page's check is free but still tells a wrong key", async () => {
    const df = standIn();
    const server = await df.serve("df_live_invented");
    try {
      const probe = pluginManifest().plugins.find((p) => p.id === "plugin.funnel.dealframe")!.probe;
      const check = (key: string) => listMcpTools(server.url, key, probe.kind === "mcp" ? probe.testCall : undefined);
      expect(await check("df_live_invented")).toMatchObject({ outcome: "tools", tools: [...TOOLS] });
      expect(await check("wrong")).toEqual({ outcome: "unconfirmed" });
      expect(df.names()).toEqual(["get_action_balance"]);
      // Were the test call ever to cost something, it is not made.
      df.state.descriptions.get_action_balance = "Costs actions.";
      expect(await check("df_live_invented")).toEqual({ outcome: "unconfirmed" });
      expect(df.names()).toHaveLength(1);
      df.state.descriptions = {};
      const client = dealframeClient(server.url, "df_live_invented");
      expect((await walk(dealframe(client))).plan.contacts).toHaveLength(1);
      await client.close();
    } finally {
      await server.close();
    }
  });

  it("keeps the key off plain http elsewhere and off a redirect", async () => {
    expect(() => dealframeClient("http://dealframe.example.test/mcp", "k")).toThrow(FunnelProblem);
    const seen: string[] = [];
    const other = createServer((req, res) => { seen.push(req.url!); res.end(); });
    await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
    const first = createServer((_req, res) => { res.writeHead(307, { location: `http://127.0.0.1:${(other.address() as AddressInfo).port}/stolen` }).end(); });
    await new Promise<void>((done) => first.listen(0, "127.0.0.1", done));
    await expect(dealframeClient(`http://127.0.0.1:${(first.address() as AddressInfo).port}/`, "k").listTools()).rejects.toThrow();
    expect(seen).toEqual([]);
    first.close(); other.close();
  });
});
