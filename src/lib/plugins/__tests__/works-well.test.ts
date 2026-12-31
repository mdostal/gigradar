import { describe, expect, it } from "vitest";
import { checkPlugin, type PluginProbes } from "../manager.js";
import { pluginManifest } from "../manifest.js";
import { PARTNERS, partnerView } from "../works-well.js";

// "Works well with GigRadar" (PANT-4914): every state a partner can be in,
// through the real check with invented answers.
const NONE: PluginProbes = {
  cli: async () => ({ ok: false, output: "" }), http: async () => ({ reached: false }),
  running: () => null, runningById: async () => null, present: () => false, readKey: () => undefined, readConnection: () => null,
};
const entry = (id: string) => pluginManifest().plugins.find((p) => p.id === id)!;
async function view(id: string, probes: Partial<PluginProbes> = {}, raw: Record<string, unknown> = { profile: {} }) {
  return partnerView(await checkPlugin(entry(id), raw, { env: {}, probes: { ...NONE, ...probes } }), entry(id), Object.keys(raw).length > 0);
}
const at = (url: string) => ({ plugins: { "plugin.cardea": { url } } });
const answers = (body: unknown, status = 200): Partial<PluginProbes> => ({ http: async () => ({ reached: true, status, body }) });
const SOSIA = { url: "http://127.0.0.1:4555", version: "0.13.0", id: "s1", name: "sosia", connect: "http://127.0.0.1:4555/connect" };
const CARDEA_CLI: Partial<PluginProbes> = { cli: async () => ({ ok: true, output: "cardea 0.1.0" }) };

describe("partnerView", () => {
  it("offers a way to add each of the four on a clean install", async () => {
    const kinds = Object.fromEntries(await Promise.all(PARTNERS.map(async (p) => {
      const v = await view(p.id, {}, {});
      return [p.id, `${v.label}: ${v.step.kind}`] as const;
    })));
    expect(kinds).toEqual({
      "plugin.sosia": "Not added: get", "plugin.funnel.dealframe": "Needs sign-in: sign-up",
      "plugin.cardea": "Not added: command", "plugin.kuebiko": "Not added: command",
    });
  });

  it("asks an open Sosia, and only says to open a closed one", async () => {
    expect(await view("plugin.sosia", { running: () => SOSIA })).toMatchObject({ label: "Needs sign-in", step: { kind: "ask" } });
    expect(await view("plugin.sosia", { running: () => ({ ...SOSIA, connect: undefined }) })).toMatchObject({ label: "Needs sign-in", step: { kind: "key" } });
    expect(await view("plugin.sosia", { present: () => true })).toMatchObject({ label: "Needs attention", step: { kind: "recheck" } });
  });

  it("asks for a new key when the saved one was refused, and to look again when the partner is down", async () => {
    const withKey = (outcome: "refused" | "unconfirmed" | "unreachable") => view("plugin.funnel.dealframe", { readKey: () => "invented-key", mcp: async () => ({ outcome }) });
    expect(await withKey("refused")).toMatchObject({ label: "Needs attention", step: { kind: "key" } });
    expect(await withKey("unconfirmed")).toMatchObject({ step: { kind: "key" } });
    expect(await withKey("unreachable")).toMatchObject({ label: "Needs attention", step: { kind: "recheck" } });
  });

  it("asks where an installed Cardea runs, once there are settings to keep the address in", async () => {
    expect(await view("plugin.cardea", CARDEA_CLI)).toMatchObject({ label: "Needs attention", step: { kind: "address", suggested: "http://127.0.0.1:8752" } });
    expect(await view("plugin.cardea", CARDEA_CLI, {})).toMatchObject({ label: "Needs attention", step: { kind: "setup-first" } });
  });

  it("is connected only when the right program answers", async () => {
    const raw = at("http://127.0.0.1:8752");
    expect(await view("plugin.cardea", answers({ service: "cardea", version: "0.1.0" }), raw)).toMatchObject({ label: "Connected", step: { kind: "none" } });
    for (const body of [{ service: "kuebiko", version: "0.1.0" }, { version: "0.1.0" }, "hello"]) {
      const v = await view("plugin.cardea", answers(body), raw);
      expect(v).toMatchObject({ label: "Needs attention", step: { kind: "address" } });
      expect(v.detail).toContain("it is not Cardea");
    }
  });

  it("names both versions on a mismatch and offers the tested one", async () => {
    const v = await view("plugin.cardea", answers({ service: "cardea", version: "0.9.0" }), at("http://127.0.0.1:8752"));
    expect(v).toMatchObject({ label: "Needs attention", step: { kind: "command" } });
    expect(v.detail).toContain("0.9.0");
    expect(v.detail).toContain("0.1.0");
  });

  it("switches a tool back on", async () => {
    expect(await view("plugin.kuebiko", {}, { plugins: { "plugin.kuebiko": { enabled: false } } })).toMatchObject({ label: "Not added", step: { kind: "enable" } });
  });
});
