import { afterEach, expect, it, vi } from "vitest";
import { openIsolatedDb } from "../../store/db.js";
import { cardea } from "../cardea.js";
import { outreach } from "../workflow.js";
import { FunnelRegistry, type Company, type FunnelAdapter, type Outcome } from "../adapter.js";
import { buildPersonHistory } from "../../outreach/history.js";

const target = { opportunityId: "board:1", domain: "example.org", name: "Example", icp: "Engineering" };
const contact = { opportunityId: target.opportunityId, name: "Pat", role: "CTO", phone: "555" };
const sequence = [{ channel: "phone", message: "Discuss the opening" }];
const outcomes = (batchId: string): Outcome[] =>
  (["call", "reply", "screened", "booked", "scam", "rejected"] as const).map(kind => ({
    id: kind, batchId, kind, occurredAt: "2026-01-01T00:00:00Z", detail: "Fixture",
  }));

const db = openIsolatedDb();
afterEach(() => db.exec("DELETE FROM funnel_outcomes; DELETE FROM funnel_batches; DELETE FROM funnel_cursors"));

function fixture() {
  const state = { events: [] as Outcome[], fail: "", contacts: [{ ...contact }] };
  /** The CRM's own tests are in dealframe.test.ts; this one only notes what the workflow asked of it. */
  const calls: string[] = [];
  const note = (name: string) => {
    calls.push(name);
    if (name === state.fail) throw new Error("CRM rejected");
  };
  const crm = {
    upsertCompany: vi.fn(async () => note("company")),
    fetchStakeholderMap: vi.fn(async () => { note("map"); return [{ name: "Pat", role: "CTO" }]; }),
    generateCallList: vi.fn(async (_ids: string[]) => { note("list"); return { contacts: state.contacts, sequence } as never; }),
    upsertProspect: vi.fn(async () => note("prospect")),
    syncPipelineStage: vi.fn(async (_target: Company, _stage: string) => note("stage")),
  } satisfies FunnelAdapter;
  const request = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
    init?.method === "POST" ? new Response(null, { status: 202 })
      : Response.json({ cursor: "page 2", outcomes: state.events }));
  const channel = cardea(new URL("https://example.org/send"), new URL("https://example.org/results"), "fixture", request);
  const registry = new FunnelRegistry().register("dealframe", crm);
  return { state, request, calls, crm, registry, workflow: outreach(db, registry, "dealframe", channel) };
}

it("reviews a target and exact list independently, dispatches and reconciles once", async () => {
  const { state, request, calls, crm, workflow } = fixture();
  const approve = vi.fn(async () => true);
  const batchId = (await workflow.run(target, "sales", approve))!;
  const batch = { batchId, opportunityId: target.opportunityId, contacts: [contact], sequence };
  expect(approve).toHaveBeenNthCalledWith(1, { action: "enrich", target });
  expect(approve).toHaveBeenNthCalledWith(2, {
    action: "dispatch", batch, agent: "sales", stakeholders: [{ name: "Pat", role: "CTO" }],
  });
  expect(calls).toEqual(["company", "map", "list", "prospect"]);
  expect(crm.generateCallList).toHaveBeenCalledWith(["board:1"]);
  expect(JSON.parse(String(request.mock.calls[0]![1]?.body))).toEqual({ cardeaAgentId: "sales", approvedBatch: batch });
  state.events = outcomes(batchId);
  expect(await workflow.sync()).toBe(6);
  expect(await workflow.sync()).toBe(0);
  expect(String(request.mock.calls[2]![0])).toContain("sinceCursor=page+2");
  const stages = crm.syncPipelineStage.mock.calls.map(([, stage]) => stage);
  expect(crm.syncPipelineStage.mock.calls[0]![0]).toEqual(target);
  expect(stages).toEqual(["contacted", "replied", "qualified", "booked", "disqualified", "disqualified"]);
  expect(db.prepare("SELECT stage FROM funnel_outcomes WHERE synced_at IS NOT NULL ORDER BY rowid")
    .all().map(row => row.stage)).toEqual(stages);
});

it("makes no requests before target consent and no outbound transfer on list refusal", async () => {
  const { request, calls, workflow } = fixture();
  await workflow.run(target, "sales", async () => false);
  expect(calls).toEqual([]);
  await workflow.run(target, "sales", async review => review.action === "enrich");
  expect(calls).toEqual(["company", "map", "list"]);
  expect(request).not.toHaveBeenCalled();
});

it("shows what a CRM will spend before asking, and does nothing when it cannot say", async () => {
  const { crm, calls, registry, request } = fixture();
  const cost = { balance: 9, steps: ["Draft"], prices: ["Draft: 2 actions"] };
  const quote = vi.fn(async () => cost);
  registry.register("paid", { ...crm, quote });
  const paid = outreach(db, registry, "paid", cardea(new URL("https://example.org/send"), new URL("https://example.org/results"), "fixture", request));
  const approve = vi.fn(async () => false);
  await paid.run(target, "sales", approve);
  expect(approve).toHaveBeenCalledWith({ action: "enrich", target, cost });
  quote.mockRejectedValueOnce(new Error("no price"));
  await expect(paid.run(target, "sales", async () => true)).rejects.toThrow("no price");
  expect(calls).toEqual([]);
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
  await expect(workflow.sync()).rejects.toThrow("CRM rejected");
  expect(db.prepare("SELECT * FROM funnel_cursors").get()).toBeUndefined();
  expect(db.prepare("SELECT synced_at FROM funnel_outcomes").get()?.synced_at).toBeNull();
  state.fail = "";
  expect(await workflow.sync()).toBe(1);
  expect(db.prepare("SELECT * FROM funnel_outcomes").all()).toHaveLength(1);
  state.events[0]!.detail = "different";
  await expect(workflow.sync()).rejects.toThrow("Conflicting");
});

it("rejects feedback for unknown and unconfirmed dispatches", async () => {
  const { state, workflow, request, calls } = fixture();
  state.events = outcomes("unknown");
  await expect(workflow.sync()).rejects.toThrow("dispatched");
  request.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(workflow.run(target, "sales", async () => true)).rejects.toThrow("503");
  state.events = outcomes(String(db.prepare("SELECT id FROM funnel_batches").get()?.id));
  await expect(workflow.sync()).rejects.toThrow("dispatched");
  expect(calls.includes("stage")).toBe(false);
});

it("reads each contact's history first, skips who needs no message and passes the rest to Cardea (#671)", async () => {
  const { state, request, registry, calls } = fixture();
  state.contacts.push({ ...contact, name: "Sam", phone: "556" });
  const channel = cardea(new URL("https://example.org/send"), new URL("https://example.org/results"), "fixture", request);
  const historyOf = vi.fn(async ({ name }: { name: string }) => buildPersonHistory(name === "Pat"
    ? [{ channel: "email", account: "owner@example.com", messages: [{ channel: "email", account: "owner@example.com", from: "Pat <pat@example.org>", at: "2026-11-01T10:00:00Z", text: "Can we talk next week?", mine: false }] }]
    : [{ channel: "linkedin", account: null, messages: [{ channel: "linkedin", account: null, from: "Owner", at: "2026-11-01T10:00:00Z", text: "Would a call on Monday suit?", mine: true }] }],
  [{ channel: "linkedin", account: null }]));
  const approve = vi.fn(async (_review: unknown) => true);
  const batchId = (await outreach(db, registry, "dealframe", channel, historyOf).run(target, "sales", approve))!;
  expect(historyOf).toHaveBeenCalledTimes(2);
  const review = approve.mock.calls[1]![0] as { batch: { contacts: { name: string }[] }; skipped: { contact: string; assessment: { verdict: string } }[] };
  expect(review.batch.contacts.map(({ name }) => name)).toEqual(["Pat"]);
  expect(review.skipped).toEqual([{ contact: "Sam", assessment: expect.objectContaining({ verdict: "wait" }) }]);
  const body = JSON.parse(String(request.mock.calls[0]![1]?.body));
  expect(body.approvedBatch).toMatchObject({ batchId, contacts: [{ name: "Pat" }] });
  expect(body.contexts).toEqual([{ contact: "Pat", history: expect.objectContaining({
    lastSpoke: expect.objectContaining({ who: "them", channel: "email" }), verdict: "reply", status: "incomplete",
    unread: [{ channel: "linkedin", account: null, reason: "Nobody read this channel." }],
  }) }]);
  expect(calls.filter(name => name === "prospect")).toHaveLength(1);

  // Nobody left to write to: nothing is sent and nothing asked.
  const none = vi.fn(async () => true);
  expect(await outreach(db, registry, "dealframe", channel, async () => buildPersonHistory([{ channel: "linkedin", account: null, messages: [
    { channel: "linkedin", account: null, from: "Owner", at: "2026-11-01T10:00:00Z", text: "Following up.", mine: true }] }])).run(target, "sales", none)).toBeNull();
  expect(none).toHaveBeenCalledTimes(2);
  expect(none).toHaveBeenLastCalledWith({ action: "skip", agent: "sales", opportunityId: target.opportunityId,
    skipped: [{ contact: "Pat", assessment: expect.objectContaining({ verdict: "wait" }) }, { contact: "Sam", assessment: expect.objectContaining({ verdict: "wait" }) }] });
  expect(request).toHaveBeenCalledTimes(1);
});
