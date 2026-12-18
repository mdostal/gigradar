import { afterEach, expect, it, vi } from "vitest";
import { openIsolatedDb } from "../../store/db.js";
import { cardea } from "../cardea.js";
import { defaultRegistry } from "../dealframe.js";
import { outreach } from "../workflow.js";
import type { Outcome } from "../adapter.js";

const target = { opportunityId: "board:1", domain: "example.org", name: "Example", icp: "Engineering" };
const contact = { opportunityId: target.opportunityId, name: "Pat", role: "CTO", phone: "555" };
const sequence = [{ channel: "phone", message: "Discuss the opening" }];
const tools = {
  upsertCompany: "company", upsertProspect: "prospect", fetchStakeholderMap: "map",
  generateCallList: "list", syncPipelineStage: "stage",
};
const outcomes = (batchId: string): Outcome[] =>
  (["call", "reply", "screened", "booked", "scam", "rejected"] as const).map(kind => ({
    id: kind, batchId, kind, occurredAt: "2026-01-01T00:00:00Z", detail: "Fixture",
  }));

const db = openIsolatedDb();
afterEach(() => db.exec("DELETE FROM funnel_outcomes; DELETE FROM funnel_batches; DELETE FROM funnel_cursors"));

function fixture() {
  const state = { events: [] as Outcome[], fail: "", contacts: [{ ...contact }] };
  const callTool = vi.fn(async ({ name }: { name: string; arguments?: Record<string, unknown> }) => {
    if (name === state.fail) return { isError: true, content: [] };
    const value = name === "map" ? { stakeholders: [{ name: "Pat", role: "CTO" }] }
      : name === "list" ? { contacts: state.contacts, sequence } : { ok: true };
    return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
  });
  const request = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
    init?.method === "POST" ? new Response(null, { status: 202 })
      : Response.json({ cursor: "page 2", outcomes: state.events }));
  const channel = cardea(new URL("https://example.org/send"), new URL("https://example.org/results"), "fixture", request);
  const registry = defaultRegistry({ callTool }, tools);
  return { state, request, callTool, registry, workflow: outreach(db, registry, "dealframe", channel) };
}

it("reviews a target and exact list independently, dispatches and reconciles once", async () => {
  const { state, request, callTool, workflow } = fixture();
  const approve = vi.fn(async () => true);
  const batchId = (await workflow.run(target, "sales", approve))!;
  const batch = { batchId, opportunityId: target.opportunityId, contacts: [contact], sequence };
  expect(approve).toHaveBeenNthCalledWith(1, { action: "enrich", target });
  expect(approve).toHaveBeenNthCalledWith(2, {
    action: "dispatch", batch, agent: "sales", stakeholders: [{ name: "Pat", role: "CTO" }],
  });
  expect(callTool.mock.calls.map(([c]) => c.name)).toEqual(["company", "map", "list", "prospect"]);
  expect(callTool).toHaveBeenNthCalledWith(3, { name: "list", arguments: { approvedTargetIds: ["board:1"] } });
  expect(JSON.parse(String(request.mock.calls[0]![1]?.body))).toEqual({ cardeaAgentId: "sales", approvedBatch: batch });
  state.events = outcomes(batchId);
  expect(await workflow.sync()).toBe(6);
  expect(await workflow.sync()).toBe(0);
  expect(String(request.mock.calls[2]![0])).toContain("sinceCursor=page+2");
  const stages = callTool.mock.calls.slice(4).map(([c]) => c.arguments?.stage);
  expect(stages).toEqual(["contacted", "replied", "qualified", "booked", "disqualified", "disqualified"]);
  expect(db.prepare("SELECT stage FROM funnel_outcomes WHERE synced_at IS NOT NULL ORDER BY rowid")
    .all().map(row => row.stage)).toEqual(stages);
});

it("makes no requests before target consent and no outbound transfer on list refusal", async () => {
  const { request, callTool, workflow } = fixture();
  await workflow.run(target, "sales", async () => false);
  expect(callTool).not.toHaveBeenCalled();
  await workflow.run(target, "sales", async review => review.action === "enrich");
  expect(callTool.mock.calls.map(([c]) => c.name)).toEqual(["company", "map", "list"]);
  expect(request).not.toHaveBeenCalled();
});

it("fails closed on a mixed list or an unconfigured CRM", async () => {
  const { state, registry, request, workflow } = fixture();
  for (const name of ["hubspot", "lavender", "local"]) expect(() => registry.resolve(name)).toThrow();
  state.contacts.push({ ...contact, opportunityId: "another" });
  await expect(workflow.run(target, "sales", async () => true)).rejects.toThrow("Unapproved");
  expect(request).not.toHaveBeenCalled();
});

it("retries a pending stage without losing the cursor or duplicating the ledger", async () => {
  const { state, workflow } = fixture();
  state.events = outcomes((await workflow.run(target, "sales", async () => true))!).slice(0, 1);
  state.fail = "stage";
  await expect(workflow.sync()).rejects.toThrow("DealFrame rejected");
  expect(db.prepare("SELECT * FROM funnel_cursors").get()).toBeUndefined();
  expect(db.prepare("SELECT synced_at FROM funnel_outcomes").get()?.synced_at).toBeNull();
  state.fail = "";
  expect(await workflow.sync()).toBe(1);
  expect(db.prepare("SELECT * FROM funnel_outcomes").all()).toHaveLength(1);
  state.events[0]!.detail = "different";
  await expect(workflow.sync()).rejects.toThrow("Conflicting");
});

it("rejects feedback for unknown and unconfirmed dispatches", async () => {
  const { state, workflow, request, callTool } = fixture();
  state.events = outcomes("unknown");
  await expect(workflow.sync()).rejects.toThrow("dispatched");
  request.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(workflow.run(target, "sales", async () => true)).rejects.toThrow("503");
  state.events = outcomes(String(db.prepare("SELECT id FROM funnel_batches").get()?.id));
  await expect(workflow.sync()).rejects.toThrow("dispatched");
  expect(callTool.mock.calls.some(([c]) => c.name === "stage")).toBe(false);
});
