import { describe, expect, it, vi } from "vitest";
import { programPresent } from "../local-app.js";
import { checkPlugin, partnerAccess, startupWarnings, type PluginProbes } from "../manager.js";
import { pluginManifest } from "../manifest.js";
import type { McpAnswer } from "../mcp-probe.js";
import { keyProblem, keyVariable } from "../partner-key.js";

const sosia = pluginManifest().plugins.find((p) => p.id === "plugin.sosia")!;
const KEY = "invented-key-123";
const TOOLS: McpAnswer = { outcome: "tools", version: "0.13.0", tools: ["twin_find", "twin_open"] };

function probes(over: Partial<PluginProbes> = {}) {
  return {
    cli: async () => ({ ok: false, output: "" }),
    http: async () => ({ reached: false }),
    running: () => ({ url: "http://127.0.0.1:4555", version: "0.13.0" }),
    present: () => false,
    readKey: () => KEY as string | undefined,
    ...over,
    mcp: vi.fn(over.mcp ?? (async (): Promise<McpAnswer> => TOOLS)),
  };
}
const check = (p: PluginProbes, raw: Record<string, unknown> = {}, env = {}) => checkPlugin(sosia, raw, { env, probes: p });

describe("a partner reached with a key (PANT-4914)", () => {
  it("is connected once it accepts the key and lists its tools", async () => {
    const p = probes();
    expect(await check(p)).toMatchObject({ status: "connected", installed: "0.13.0", endpoint: "http://127.0.0.1:4555", key: { saved: true } });
    expect(p.mcp).toHaveBeenCalledWith("http://127.0.0.1:4555/mcp", KEY, undefined);
  });

  it("says what is left to do when it is absent, closed or has no key", async () => {
    expect(await check(probes({ running: () => null }))).toMatchObject({ status: "not-installed", detail: expect.stringContaining("Install it") });
    expect(await check(probes({ running: () => null, present: () => true }))).toMatchObject({ status: "installed", detail: expect.stringContaining("Open it") });
    const p = probes({ readKey: () => undefined });
    const state = await check(p);
    expect(state).toMatchObject({ status: "needs-key", key: { saved: false } });
    expect(p.mcp).not.toHaveBeenCalled();
    expect(startupWarnings({ plugins: [state], checkedAt: "" })).toEqual([]);
  });

  it.each<[string, McpAnswer, string]>([
    ["a refused key", { outcome: "refused" }, "did not accept"],
    ["a key that was listed tools but not confirmed", { outcome: "unconfirmed" }, "did not confirm"],
    ["nothing answering", { outcome: "unreachable" }, "does not answer"],
    ["another service", { outcome: "failed", status: 500 }, "HTTP 500"],
    ["no tool allowed", { outcome: "tools", version: "0.13.0", tools: [] }, "use nothing yet"],
  ])("needs attention: %s", async (_label, answer, words) => {
    const state = await check(probes({ mcp: async () => answer }));
    expect(state.status).toBe("error");
    expect(state.detail).toContain(words);
    expect(JSON.stringify(state)).not.toContain(KEY);
  });

  it("does not send the key to a version outside the tested range", async () => {
    const p = probes({ running: () => ({ url: "http://127.0.0.1:4555", version: "0.12.0" }) });
    expect((await check(p)).status).toBe("version-mismatch");
    expect(p.mcp).not.toHaveBeenCalled();
  });

  it("uses a set address first, with its path only once, and never a plain http one elsewhere", async () => {
    const p = probes();
    await check(p, { plugins: { "plugin.sosia": { url: "https://sosia.example.test/mcp" } } }, { SOSIA_URL: "http://127.0.0.1:1" });
    expect(p.mcp).toHaveBeenLastCalledWith("https://sosia.example.test/mcp", KEY, undefined);
    await check(p, {}, { SOSIA_URL: "http://127.0.0.1:1" });
    expect(p.mcp).toHaveBeenLastCalledWith("http://127.0.0.1:1/mcp", KEY, undefined);
    p.mcp.mockClear();
    expect((await check(p, { plugins: { "plugin.sosia": { url: "http://sosia.example.test" } } })).status).toBe("error");
    expect(p.mcp).not.toHaveBeenCalled();
  });

  it("reads the key from the variable the config names", async () => {
    const readKey = vi.fn(() => KEY);
    await check(probes({ readKey }), { plugins: { "plugin.sosia": { token: "env:OTHER_NAME" } } });
    expect(readKey).toHaveBeenCalledWith("OTHER_NAME");
    expect(keyVariable(undefined, "FALLBACK")).toBe("FALLBACK");
    expect(keyVariable("raw-value", "FALLBACK")).toBe("FALLBACK");
  });

  it("is not probed while switched off", async () => {
    const p = probes();
    expect((await check(p, { plugins: { "plugin.sosia": { enabled: false } } })).status).toBe("disabled");
    expect(p.mcp).not.toHaveBeenCalled();
  });

  it("refuses text that cannot be a key", () => {
    expect(keyProblem(KEY)).toBeNull();
    for (const bad of ["", "two words", "line\nbreak", 'quo"te', "a#b", "x".repeat(4097)]) expect(keyProblem(bad)).toBeTruthy();
  });

  it("finds a program on the PATH without running it", () => {
    expect(programPresent(["nothing-by-this-name"], { PATH: "/nonexistent" })).toBe(false);
    expect(programPresent([process.execPath.split("/").pop()!], { PATH: process.execPath.replace(/\/[^/]+$/, "") })).toBe(true);
  });
});

describe("a hosted partner, DealFrame (PANT-4914)", () => {
  const dealframe = pluginManifest().plugins.find((p) => p.id === "plugin.funnel.dealframe")!;
  const tools = dealframe.probe.kind === "mcp" ? dealframe.probe.tools! : [];
  const look = (p: PluginProbes) => checkPlugin(dealframe, {}, { env: {}, probes: p });

  it("asks for a key and says where to sign up, then connects without a version", async () => {
    const without = probes({ readKey: () => undefined });
    expect(await look(without)).toMatchObject({ status: "needs-key", hosted: true, signUp: expect.stringMatching(/^https:/) });
    expect(without.mcp).not.toHaveBeenCalled();
    const p = probes({ mcp: async () => ({ outcome: "tools", version: null, tools: [...tools, "another"] }) });
    expect((await look(p)).status).toBe("connected");
    expect(p.mcp).toHaveBeenCalledWith("https://api.dealframe.ai/functions/v1/mcp-server", KEY, "get_action_balance");
  });

  it("is not connected when the key cannot use everything GigRadar needs", async () => {
    const state = await look(probes({ mcp: async () => ({ outcome: "tools", version: null, tools: tools.slice(1) }) }));
    expect(state).toMatchObject({ status: "error", detail: expect.stringContaining(tools[0]!) });
  });

  it("gives the feature the same address and key as the page, and nothing when off or without a key", () => {
    const id = "plugin.funnel.dealframe";
    process.env.INVENTED_DF_KEY = KEY;
    try {
      const plugin = { token: "env:INVENTED_DF_KEY", url: "http://127.0.0.1:5999" };
      expect(partnerAccess(id, () => ({ plugins: { [id]: plugin } }))).toEqual({ url: "http://127.0.0.1:5999/functions/v1/mcp-server", key: KEY });
      expect(partnerAccess(id, () => ({ plugins: { [id]: { ...plugin, enabled: false } } }))).toBeNull();
      expect(partnerAccess(id, () => ({ plugins: { [id]: { token: "env:INVENTED_MISSING" } } }))).toBeNull();
    } finally {
      delete process.env.INVENTED_DF_KEY;
    }
  });
});
