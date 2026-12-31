import { expect, it, vi } from "vitest";
import { checkTools, dealframe, dealframeCalls, relationshipMap, TOOLS, type DealFrameClient } from "../dealframe.js";
import { dealframeSignals, kindOf, statedDay } from "../../two-today/provider.js";

const target = { opportunityId: "x", domain: "example.org", name: "Example", icp: "Engineering" };
function server(answers: Record<string, unknown>, change: Record<string, { description?: string; args?: string[]; required?: string[] } | null> = {}) {
  const callTool = vi.fn(async ({ name }: { name: string; arguments?: Record<string, unknown> }) => ({ content: [{ type: "text" as const, text: JSON.stringify(answers[name] ?? { data: [] }) }] }));
  const listTools = async () => ({ tools: Object.entries(TOOLS).flatMap(([name, tool]) => {
    const own = change[name];
    if (own === null) return [];
    return [{ name, description: own?.description ?? (tool.metered ? "Metered." : "Free."), inputSchema: { type: "object" as const, required: own?.required ?? [], properties: Object.fromEntries((own?.args ?? tool.args).map((arg) => [arg, {}])) } }];
  }) });
  return { client: { callTool, listTools } as unknown as DealFrameClient, callTool, names: () => callTool.mock.calls.map(([call]) => call.name) };
}
const options = { targetOf: () => target };

it("refuses a paid call without a gate, without a price, or when the gate says no", async () => {
  const priced = { get_action_balance: { data: { balance: 50, rate_card: [{ key: "create_account", label: "Add", cost: 2 }] } } };
  const none = server(priced);
  await expect(dealframe(none.client, options).upsertCompany(target)).rejects.toThrow("costs DealFrame credits (2)");
  const spend = vi.fn(() => false);
  await expect(dealframe(none.client, { ...options, spend }).upsertCompany(target)).rejects.toThrow("not allowed");
  expect(spend).toHaveBeenCalledWith({ tool: "create_account", actions: 2 });
  const unknown = server({ get_action_balance: { rate_card: [{ key: "signals.account", cost: 1 }] } });
  const ask = vi.fn(({ actions }: { actions: number | null }) => actions !== null);
  await expect(dealframe(unknown.client, { ...options, spend: ask }).upsertCompany(target)).rejects.toThrow("price not published");
  expect([...none.names(), ...unknown.names()]).not.toContain("create_account");
  await dealframe(none.client, { ...options, spend: () => true }).upsertCompany(target);
  expect(none.names()).toContain("create_account");
});

it.each(["Costs actions per row.", "Costs 5 actions.", "Uses 1 enrichment action."])("treats a tool as paid when the live server says so: %s", async (description) => {
  const { client, names } = server({}, { list_signals: { description } });
  await expect(dealframeCalls(client).signals()).rejects.toThrow("costs DealFrame credits");
  expect(names()).toEqual(["get_action_balance"]);
});

it("says which operations fit, and spends nothing to find out", async () => {
  const { client, names } = server({ get_action_balance: { data: { balance: 9, rate_card: [{ key: "create_account", cost: 3 }] } } }, { list_connections: null, update_account: { args: ["id"], required: ["id", "reason"] } });
  const result = await checkTools(client);
  expect(result.operations.filter((item) => !item.fits).map((item) => item.operation)).toEqual(["Read the relationship map", "Move a company's stage"]);
  expect(result.operations.flatMap((item) => item.tools).filter((tool) => tool.problem)).toEqual([
    expect.objectContaining({ tool: "list_connections", problem: "not offered to this key" }), expect.objectContaining({ tool: "update_account", problem: "does not take stage" })]);
  expect(result.operations.flatMap((item) => item.tools).find((tool) => tool.tool === "create_account")).toMatchObject({ metered: true, price: 3 });
  expect(names()).toEqual(["get_action_balance"]);
});

it("does not guess between two accounts and does not repeat the provider's error text", async () => {
  const twice = server({ list_accounts: [{ id: 1, name: "Example", website: "example.org" }, { id: 2, name: "Example EU", website: "https://www.example.org/eu" }] });
  await expect(dealframe(twice.client, options).fetchStakeholderMap("example.org")).rejects.toThrow("more than once");
  const callTool = vi.fn(async () => ({ isError: true, content: [{ type: "text", text: "bad key df_live_abc" }] }));
  await expect(dealframeCalls({ ...twice.client, callTool } as unknown as DealFrameClient).signals()).rejects.toThrow(/^DealFrame rejected list_signals$/);
});

it("reads the relationship map in our own shape", () => {
  expect(relationshipMap(
    [{ id: "1", name: "Pat", title: "CTO" }, { id: "2", name: "Sam", title: "Head of Data" }, { id: "3", name: "Lee", title: null }],
    [{ source_contact_id: "2", target_contact_id: "1", relationship_type: "reports_to" }, { source_contact_id: "1", target_contact_id: "2", relationship_type: "knows" }],
  )).toEqual([{ name: "Pat", role: "CTO" }, { name: "Sam", role: "Head of Data", reportsTo: "Pat" }]);
});

it("takes a signal's link and day only when they surely belong to it", async () => {
  const row = (id: string, signals: unknown[], signal_citations: string[]) => ({ id, signals, signal_citations, account: { id: "a", name: "Example" } });
  const one = JSON.stringify({ signal: "Example raised a Series B", reason: "Announced on March 3, 2026." });
  const { client } = server({ list_signals: { data: { account_signals: [row("s1", [one], ["https://news.example/1"]), row("s2", [one, "Hiring ten engineers"], ["https://news.example/2"])], contact_signals: [] } } });
  const signals = await dealframeSignals(client).signals();
  expect(signals.map(({ kind, sourceUrl, occurredOn }) => [kind, sourceUrl, occurredOn])).toEqual([
    ["funding", "https://news.example/1", "2026-03-03"], ["funding", null, "2026-03-03"], ["hiring", null, null]]);
  expect(signals[0]!.quote).toContain("Announced on March 3, 2026.");
});

it("reads one stated day, never a guess", () => {
  expect(["On 2026-02-30", "3 March 2026", "Sept 4th, 2026", "2026-01-01 and 2026-01-02", "last week", "March 2026"].map(statedDay)).toEqual([null, "2026-03-03", "2026-09-04", null, null, null]);
  expect(["Names new CTO", "Launches an API", "Acquires Other", "We are hiring", "Nice weather"].map(kindOf)).toEqual(["leadership", "launch", "change", "hiring", "other"]);
});

it("reads the chart of a company by contact, with guessed lines and the link to its map", async () => {
  const person = (id: string, name: string, title: string | null, decision_maker = false) => ({ id, account_id: "acc 1", name, title, decision_maker, linkedin_url: null });
  const line = (source: string, target: string, connection_source: string | null) => ({ source_contact_id: source, target_contact_id: target, relationship_type: "reports_to", connection_source });
  const { client, names } = server({
    list_accounts: { data: [{ id: "acc 1", name: "Example" }] },
    list_contacts: { data: [person("1", "Eve Top", "CEO", true), person("2", "Al Twin", "CTO"), person("3", "Al Twin", null), person("4", "Bo Two", "Developer"), person("5", "Cy Six", null)] },
    list_connections: { data: [line("2", "1", "manual"), line("3", "2", "ai_inferred"), line("4", "2", null), line("4", "3", null), line("5", "1", null)] },
  });
  const { mapUrl, people } = await dealframeSignals(client).people("Example");
  expect(mapUrl).toBe("https://app.dealframe.ai/relationships/acc%201");
  expect(people.map((row) => [row.ref, row.role, row.reportsTo, row.reportsToGuessed, row.decides])).toEqual([
    ["1", "CEO", null, false, true], ["2", "CTO", "1", false, false], ["3", null, "2", true, false], ["4", "Developer", null, false, false], ["5", null, "1", true, false]]);
  expect(names().every((name) => name.startsWith("list_"))).toBe(true);
});
