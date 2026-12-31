// The calls GigRadar makes to each partner, held against that partner's
// contract for the release GigRadar pins (PANT-4914, slice 5). GigRadar's own
// client code runs here; only the partner is a stand-in.
import { afterEach, describe, expect, it } from "vitest";
import { standIn } from "../../funnel/__tests__/dealframe-stand-in.js";
import { dealframe } from "../../funnel/dealframe.js";
import { endLesson, sayInLesson, startPracticeLesson, type PracticeSetup } from "../../practice/lesson.js";
import { askPartner, checkConnection, collectAnswer, endConnection } from "../connect.js";
import { checkPlugin, realProbes } from "../manager.js";
import { pluginManifest } from "../manifest.js";
import { listMcpTools } from "../mcp-probe.js";
import { contract, differs, serveContract, type Contract } from "./contract-stand-in.js";

const files = { sosia: contract("sosia-0.13.0"), cardea: contract("cardea-0.1.0"), kuebiko: contract("kuebiko-0.4.0"), dealframe: contract("dealframe-2026-12-31") };
const entry = (id: string) => pluginManifest().plugins.find((p) => p.id === id)!;

const open: Array<Awaited<ReturnType<typeof serveContract>>> = [];
async function serve(from: Contract) {
  const partner = await serveContract(from);
  open.push(partner);
  return partner;
}
afterEach(async () => {
  await Promise.all(open.splice(0).map((partner) => partner.stop()));
});
/** Every call of the contract was made, and nothing else. */
function keptTo(partner: Awaited<ReturnType<typeof serveContract>>, from: Contract) {
  expect(partner.problems).toEqual([]);
  expect(new Set(partner.made.filter((name) => !name.startsWith("mcp ")))).toEqual(new Set(Object.keys(from.calls)));
}

describe("partner contracts", () => {
  it("has one for the release each installed partner is pinned to", () => {
    for (const held of [files.sosia, files.cardea, files.kuebiko]) {
      // Moving a pin means reading the new release and writing its contract.
      expect(`${held.plugin} ${held.release}`).toBe(`${held.plugin} ${entry(held.plugin).pinned}`);
    }
    expect(entry(files.dealframe.plugin).pinned).toBeUndefined();
  });

  it("refuses and writes down a call that is not in the contract", async () => {
    const partner = await serve(files.kuebiko);
    const post = (path: string, body: unknown, headers = {}) =>
      fetch(`${partner.url}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
    const good = { purpose: "teach", concepts: ["Example topic"], carrier: "external" };
    expect((await post("/api/v1/sessions", good)).status).toBe(201);
    for (const [path, body, headers] of [
      ["/api/v2/sessions", good, {}],
      ["/api/v1/sessions", { ...good, purpose: "chat" }, {}],
      ["/api/v1/sessions", { ...good, owner: "someone" }, {}],
      ["/api/v1/sessions", good, { Authorization: "Bearer example" }],
    ] as const) expect((await post(path, body, headers)).status).toBe(418);
    expect(partner.problems).toHaveLength(4);
    expect(partner.made).toEqual(["sessions.start"]);
  });
});

describe("Sosia", () => {
  const own = { id: "example-install", name: "gigradar", version: "0.0.0" };
  const probe = entry(files.sosia.plugin).probe;
  const asks = probe.kind === "mcp" ? probe.connect!.asks : [];
  const app = (url: string) => ({ id: "sosia-install", name: "sosia", url, version: files.sosia.release, connect: "/connect" });

  it("is asked, answers, is checked and is let go the way its release does it", async () => {
    const partner = await serve(files.sosia);
    const at = app(partner.url);
    const asked = await askPartner(at, own, asks);
    if (asked.outcome !== "asked") throw new Error(asked.outcome);
    expect(await collectAnswer(at, own.id, asked.askId, asked.pollToken)).toEqual({ outcome: "waiting" });
    const granted = await collectAnswer(at, own.id, asked.askId, asked.pollToken);
    if (granted.outcome !== "granted") throw new Error(granted.outcome);
    const held = { app: { id: at.id, name: at.name }, as: own.id, key: granted.key };
    expect(await checkConnection(at, held)).toEqual({ outcome: "connected", scopes: asks.map((ask) => ask.scope) });
    expect(await endConnection(at, held)).toBe(true);
    keptTo(partner, files.sosia);
  });

  it("is understood when it refuses", async () => {
    const partner = await serve(files.sosia);
    const at = app(partner.url);
    const held = { app: { id: at.id, name: at.name }, as: own.id, key: "example-connection-key" };
    for (const [refusal, outcome] of [["code_required", "unknown-app"], ["busy", "busy"]] as const) {
      partner.refuse("asks", refusal);
      expect(await askPartner(at, own, asks)).toEqual({ outcome });
    }
    for (const [refusal, outcome] of [["denied", "denied"], ["not_found", "gone"]] as const) {
      partner.refuse("asks.collect", refusal);
      expect(await collectAnswer(at, own.id, "ask-example", "example-poll-token")).toEqual({ outcome });
    }
    for (const [refusal, outcome] of [["paused", "paused"], ["not_connected", "ended"]] as const) {
      partner.refuse("check", refusal);
      expect(await checkConnection(at, held)).toEqual({ outcome });
    }
    expect(partner.problems).toEqual([]);
  });

  it("lists its tools for a pasted key", async () => {
    const partner = await serve(files.sosia);
    expect(await listMcpTools(`${partner.url}/mcp`, "example-neighbour-token")).toEqual({ outcome: "tools", version: files.sosia.release, tools: ["twin_prove"] });
    expect(partner.problems).toEqual([]);
  });
});

describe("Kuebiko and Cardea", () => {
  async function both() {
    const [kuebiko, cardea] = await Promise.all([serve(files.kuebiko), serve(files.cardea)]);
    const setup: PracticeSetup = { kuebikoUrl: kuebiko.url, cardeaUrl: cardea.url, receptionist: "practice-desk", token: "example-operator-token" };
    return { kuebiko, cardea, setup };
  }

  it("are checked and hold a lesson from start to end", async () => {
    const { kuebiko, cardea, setup } = await both();
    for (const [held, partner] of [[files.kuebiko, kuebiko], [files.cardea, cardea]] as const) {
      const state = await checkPlugin(entry(held.plugin), { plugins: { [held.plugin]: { url: partner.url } } },
        { env: {}, probes: { ...realProbes, cli: async () => ({ ok: false, output: "" }) } });
      expect(state).toMatchObject({ status: "connected", installed: held.release });
    }
    const started = await startPracticeLesson(setup, "Example topic");
    if (!started.ok) throw new Error(started.reason);
    expect(started.value.openingLine).toBe("Shall we begin?");
    const { cardeaSessionId, kuebikoSessionId } = started.value;
    expect(await sayInLesson(setup, cardeaSessionId, "An answer")).toEqual({ ok: true, value: { replies: ["Go on.", "What comes next?"], ended: false } });
    expect(await sayInLesson(setup, cardeaSessionId, "Another")).toEqual({ ok: true, value: { replies: ["Well done."], ended: true } });
    expect(await endLesson(setup, cardeaSessionId, kuebikoSessionId)).toEqual({ ok: true, value: null });
    keptTo(kuebiko, files.kuebiko);
    keptTo(cardea, files.cardea);
  });

  it.each([
    ["kuebiko", "sessions.start", "not_found", "no concept"],
    ["kuebiko", "sessions.start", "carrier_busy", "already holding a lesson"],
    ["kuebiko", "sessions.start", "no_learner", "no learner yet"],
    ["cardea", "talk.start", "unauthorized", "did not accept the token"],
    ["cardea", "talk.start", "forbidden", "write scope"],
    ["cardea", "talk.start", "rate_limited", "Try again shortly"],
    ["cardea", "talk.start", "pending_approval", "Approve it in Cardea"],
  ] as const)("say in plain words what is left to do: %s %s %s", async (who, call, refusal, words) => {
    const partners = await both();
    partners[who].refuse(call, refusal);
    const started = await startPracticeLesson(partners.setup, "Example topic");
    expect(started).toMatchObject({ ok: false, reason: expect.stringContaining(words) });
    // Kuebiko is left free for the next try.
    if (who === "cardea") expect(partners.kuebiko.made).toEqual(["sessions.start", "sessions.end"]);
    expect([...partners.kuebiko.problems, ...partners.cardea.problems]).toEqual([]);
  });
});

describe("DealFrame", () => {
  it("gets only tools and arguments its documentation has, and every one of them is used", async () => {
    const df = standIn();
    df.state.draft = { data: { id: "s1" } };
    const crm = dealframe(df.client);
    const target = { opportunityId: "board:1", domain: "example.org", name: "Example", icp: "Engineering" };
    await crm.quote!();
    await crm.upsertCompany(target);
    await crm.fetchStakeholderMap(target.domain);
    await crm.generateCallList([target.opportunityId]);
    await crm.upsertProspect({ opportunityId: target.opportunityId, name: "Lee", role: "VP", email: "lee@example.org", phone: "000", linkedin: "https://example.org/lee" });
    await crm.syncPipelineStage(target, "qualified", {} as never);

    const { tools } = files.dealframe.mcp!;
    for (const { name, args } of df.state.calls) {
      expect(tools, name).toHaveProperty(name);
      expect(differs(tools[name]!, args), name).toBeNull();
    }
    expect(new Set(df.names())).toEqual(new Set(Object.keys(tools)));
    const probe = entry(files.dealframe.plugin).probe;
    expect(probe.kind === "mcp" && new Set(probe.tools)).toEqual(new Set(Object.keys(tools)));
  });

  it("is looked for at the documented path", () => {
    const probe = entry(files.dealframe.plugin).probe;
    expect(JSON.stringify(probe)).toContain(files.dealframe.mcp!.path);
  });
});
