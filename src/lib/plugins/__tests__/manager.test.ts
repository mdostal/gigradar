import { describe, expect, it, vi } from "vitest";
import { checkPlugin, checkPlugins, checkPluginsOnStartup, pluginBaseUrl, pluginEnabled, portunusSwitchedOn, startupWarnings, type PluginProbes } from "../manager.js";
import { pluginManifest } from "../manifest.js";

const entry = (id: string) => pluginManifest().plugins.find((p) => p.id === id)!;

/** Probes that answer from a table: command → output (missing = not installed), url → health answer (missing = refused). */
function fakeProbes(cli: Record<string, string>, http: Record<string, { status: number; body: unknown }>): PluginProbes & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    cli: async (command) => {
      calls.push(command);
      return command in cli ? { ok: true, output: cli[command]! } : { ok: false, output: "" };
    },
    http: async (url) => {
      calls.push(url);
      const answer = http[url];
      return answer ? { reached: true, ...answer } : { reached: false };
    },
    running: () => null,
    present: () => false,
    readKey: () => undefined,
  };
}

const cardeaRuns = (name: string) => (name === "cardea" ? { url: "http://127.0.0.1:41001", version: null } : null);

describe("partners by name, not port (PANT-4914)", () => {
  const cardea = entry("plugin.cardea");

  it("no default address of a partner is a port", () => {
    for (const id of ["plugin.cardea", "plugin.kuebiko", "plugin.sosia", "plugin.funnel.dealframe"]) {
      const { probe } = entry(id);
      expect("defaultUrl" in probe ? probe.defaultUrl ?? "" : "", id).not.toMatch(/:\d+/);
    }
  });

  it("finds a running partner wherever it listens", async () => {
    const probes = { ...fakeProbes({}, { "http://127.0.0.1:41001/health": { status: 200, body: { service: "cardea", version: "0.1.0" } } }), running: cardeaRuns };
    expect(await checkPlugin(cardea, {}, { env: {}, probes })).toMatchObject({ status: "connected", endpoint: "http://127.0.0.1:41001" });
  });

  it("asks nobody when no running app holds the name, and says what to do", async () => {
    const probes = fakeProbes({ cardea: "cardea 0.1.0" }, {});
    const s = await checkPlugin(cardea, {}, { env: {}, probes });
    expect(s).toMatchObject({ status: "installed", endpoint: null });
    expect(s.detail).toContain("Address to check");
    expect(probes.calls).toEqual(["cardea"]);
    expect((await checkPlugin(cardea, {}, { env: {}, probes: fakeProbes({}, {}) })).status).toBe("not-installed");
  });

  it("a set address wins; a name in it is looked up, and used as it is when no app holds it", () => {
    const set = (url: string) => ({ plugins: { "plugin.cardea": { url } } });
    expect(pluginBaseUrl(cardea, set("http://127.0.0.1:8752"), {}, cardeaRuns)).toBe("http://127.0.0.1:8752");
    expect(pluginBaseUrl(cardea, set("http://cardea.localhost:47080/"), {}, cardeaRuns)).toBe("http://127.0.0.1:41001");
    expect(pluginBaseUrl(cardea, set("http://cardea.localhost/base"), {}, cardeaRuns)).toBe("http://127.0.0.1:41001/base");
    expect(pluginBaseUrl(cardea, set("http://desk.localhost:9000"), {}, cardeaRuns)).toBe("http://desk.localhost:9000");
    expect(pluginBaseUrl(cardea, {}, { CARDEA_API_URL: "http://cardea.localhost" }, cardeaRuns)).toBe("http://127.0.0.1:41001");
    expect(pluginBaseUrl(cardea, set("https://cardea.localhost"), {}, cardeaRuns)).toBe("https://cardea.localhost");
  });

  it("sends no key to a set name that no running app holds", async () => {
    const mcp = vi.fn();
    const probes = { ...fakeProbes({}, {}), mcp, readKey: () => "made-up-key" };
    const s = await checkPlugin(entry("plugin.sosia"), { plugins: { "plugin.sosia": { url: "http://sosia.localhost" } } }, { env: {}, probes });
    expect(s).toMatchObject({ status: "error", detail: expect.stringContaining("has the name sosia") });
    expect(mcp).not.toHaveBeenCalled();
  });
});

describe("plugin status (PANT-3931)", () => {
  it("cli plugin: connected inside the range", async () => {
    const s = await checkPlugin(entry("plugin.portunus"), {}, { probes: fakeProbes({ portunus: "portunus 0.34.0" }, {}) });
    expect(s).toMatchObject({ status: "connected", installed: "0.34.0", pinned: "0.34.0" });
  });

  it("cli plugin: a version outside the range is a mismatch carrying the pin command", async () => {
    const s = await checkPlugin(entry("plugin.portunus"), {}, { probes: fakeProbes({ portunus: "portunus 0.12.0" }, {}) });
    expect(s.status).toBe("version-mismatch");
    expect(s.installed).toBe("0.12.0");
    expect(s.pinCommand).toContain("@v0.34.0");
    expect(s.detail).toContain(">=0.19.0 <1.0.0");
  });

  it("cli plugin: missing is not-installed; no version printed is an error", async () => {
    expect((await checkPlugin(entry("plugin.portunus"), {}, { probes: fakeProbes({}, {}) })).status).toBe("not-installed");
    expect((await checkPlugin(entry("plugin.portunus"), {}, { probes: fakeProbes({ portunus: "hello" }, {}) })).status).toBe("error");
  });

  it("http plugin: answering with a version is connected", async () => {
    const probes = fakeProbes({}, { "http://127.0.0.1:4180/v1/health": { status: 200, body: { ok: true, version: "0.5.0" } } });
    const s = await checkPlugin(entry("plugin.rolodex"), {}, { env: {}, probes });
    expect(s).toMatchObject({ status: "connected", installed: "0.5.0", endpoint: "http://127.0.0.1:4180" });
  });

  it("http plugin: CLI found but service down is installed; nothing at all is not-installed", async () => {
    const installed = await checkPlugin(entry("plugin.mnemosyne"), {}, { env: {}, probes: fakeProbes({ mnemosyne: "mnemosyne v0.16.0" }, {}) });
    expect(installed).toMatchObject({ status: "installed", installed: "0.16.0" });
    const absent = await checkPlugin(entry("plugin.mnemosyne"), {}, { env: {}, probes: fakeProbes({}, {}) });
    expect(absent.status).toBe("not-installed");
  });

  it("http plugin: an old version is a mismatch even when the service answers", async () => {
    const probes = fakeProbes({}, { "http://127.0.0.1:41001/health": { status: 200, body: { service: "cardea", status: "ok", version: "0.0.9" } } });
    probes.running = cardeaRuns;
    expect((await checkPlugin(entry("plugin.cardea"), {}, { env: {}, probes })).status).toBe("version-mismatch");
  });

  it("http plugin: an HTTP error is an error", async () => {
    const probes = fakeProbes({}, { "http://127.0.0.1:41001/health": { status: 503, body: "down" } });
    probes.running = cardeaRuns;
    expect((await checkPlugin(entry("plugin.cardea"), {}, { env: {}, probes })).status).toBe("error");
  });

  it("planned is not-installed, with no probe run", async () => {
    const probes = fakeProbes({}, {});
    expect((await checkPlugin(entry("plugin.funnel.hubspot"), {}, { probes })).status).toBe("not-installed");
    expect(probes.calls).toEqual([]);
  });

  it("a plugin switched off is disabled and never probed", async () => {
    const probes = fakeProbes({ portunus: "portunus 0.34.0" }, {});
    const raw = { plugins: { "plugin.portunus": { enabled: false } } };
    const s = await checkPlugin(entry("plugin.portunus"), raw, { probes });
    expect(s).toMatchObject({ status: "disabled", enabled: false });
    expect(probes.calls).toEqual([]);
  });

  it("a probe that throws becomes an error state, not a thrown page", async () => {
    const probes: PluginProbes = { cli: async () => { throw new Error("boom"); }, http: async () => ({ reached: false }) };
    expect((await checkPlugin(entry("plugin.portunus"), {}, { probes })).status).toBe("error");
  });

  it("the address comes from config, then the env var, then the default", () => {
    const rolodex = entry("plugin.rolodex");
    expect(pluginBaseUrl(rolodex, { plugins: { "plugin.rolodex": { url: "http://rolodex.example.test:9000" } } }, { ROLODEX_URL: "http://env.example.test" }))
      .toBe("http://rolodex.example.test:9000");
    expect(pluginBaseUrl(rolodex, {}, { ROLODEX_URL: "http://env.example.test" })).toBe("http://env.example.test");
    expect(pluginBaseUrl(rolodex, {}, { ROLODEX_URL: "env:NOT_A_URL" })).toBe("http://127.0.0.1:4180");
    expect(pluginBaseUrl(rolodex, {}, {})).toBe("http://127.0.0.1:4180");
  });

  it("never shows credentials in an address", async () => {
    const probes = fakeProbes({}, {});
    const s = await checkPlugin(entry("plugin.rolodex"), {}, { env: { ROLODEX_URL: "http://user:hunter2@rolodex.example.test" }, probes });
    expect(s.endpoint).toBe("http://rolodex.example.test");
    expect(JSON.stringify(s)).not.toContain("hunter2");
  });

  it("never shows a query or fragment token in an address", async () => {
    const probes = fakeProbes({}, {});
    const s = await checkPlugin(entry("plugin.rolodex"), {}, { env: { ROLODEX_URL: "http://rolodex.example.test/?token=fake-token#fake-frag" }, probes });
    expect(s.endpoint).toBe("http://rolodex.example.test");
    expect(JSON.stringify(s)).not.toMatch(/fake-token|fake-frag/);
  });

  it("absent means on", () => {
    expect(pluginEnabled("plugin.cardea", {})).toBe(true);
    expect(pluginEnabled("plugin.cardea", { plugins: { "plugin.cardea": {} } })).toBe(true);
    expect(pluginEnabled("plugin.cardea", { plugins: { "plugin.cardea": { enabled: false } } })).toBe(false);
    expect(portunusSwitchedOn(() => { throw new Error("no config"); })).toBe(true);
    expect(portunusSwitchedOn(() => ({ plugins: { "plugin.portunus": { enabled: false } } }))).toBe(false);
  });

  it("standalone: with every plugin off, nothing is probed and every slot still renders", async () => {
    const probes = fakeProbes({}, {});
    const plugins = Object.fromEntries(pluginManifest().plugins.map((p) => [p.id, { enabled: false }]));
    const overview = await checkPlugins({ readConfig: () => ({ plugins }), probes });
    expect(overview.plugins).toHaveLength(pluginManifest().plugins.length);
    expect(overview.plugins.every((p) => p.status === "disabled")).toBe(true);
    expect(probes.calls).toEqual([]);
    expect(startupWarnings(overview)).toEqual([]);
  });

  it("startup: one loud line per mismatch, naming the pin command; quiet otherwise", async () => {
    const probes = fakeProbes({ portunus: "portunus 0.12.0" }, {});
    const log = vi.fn();
    const lines = await checkPluginsOnStartup(log, { readConfig: () => ({}), env: {}, probes });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Portunus 0.12.0 is outside the tested range >=0.19.0 <1.0.0");
    expect(lines[0]).toContain("pipx install --force");
    expect(log).toHaveBeenCalledWith(lines[0]);
  });

  it("startup: an unreadable config counts as every plugin on", async () => {
    const lines = await checkPluginsOnStartup(vi.fn(), { readConfig: () => { throw new Error("no file"); }, env: {}, probes: fakeProbes({}, {}) });
    expect(lines).toEqual([]);
  });
});
