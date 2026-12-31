import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Settings → Plugins rendered with invented fixtures (PANT-3931): no
// process is spawned and nothing is fetched.
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../actions", () => ({
  askPluginAction: vi.fn(), collectPluginAction: vi.fn(), disconnectPluginAction: vi.fn(), stopAskingAction: vi.fn(),
  connectPluginAction: vi.fn(), forgetPluginKeyAction: vi.fn(),
  moveSessionAction: vi.fn(), recheckPluginsAction: vi.fn(), setPluginEnabledAction: vi.fn(), setPluginUrlAction: vi.fn(),
}));

const state = vi.hoisted(() => ({ raw: {} as Record<string, unknown>, cli: {} as Record<string, string>, http: {} as Record<string, unknown>, sosia: false, key: undefined as string | undefined, connect: undefined as string | undefined, held: false }));
vi.mock("@/lib/config/save", () => ({ peekRawConfig: () => state.raw }));
vi.mock("@/lib/plugins/manager", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/plugins/manager")>();
  const probes = {
    cli: async (command: string) => (command in state.cli ? { ok: true, output: state.cli[command]! } : { ok: false, output: "" }),
    http: async (url: string) => (url in state.http ? { reached: true, status: 200, body: state.http[url] } : { reached: false }),
    running: () => (state.sosia ? { url: "http://127.0.0.1:4555", version: "0.13.0", id: "s1", name: "sosia", connect: state.connect } : null),
    runningById: async () => (state.sosia ? { url: "http://127.0.0.1:4555", version: "0.13.0", id: "s1", name: "sosia", connect: state.connect } : null),
    readConnection: () => (state.held ? { key: "invented-pair-key", app: { id: "s1", name: "sosia" }, as: "g1" } : null),
    connection: async () => ({ outcome: "ok" as const, scopes: ["twin.prove"], paused: false }),
    present: () => false,
    readKey: () => state.key,
    mcp: async () => ({ outcome: "tools" as const, version: "0.13.0", tools: ["twin_find"] }),
  };
  return { ...real, checkPlugins: (opts: Parameters<typeof real.checkPlugins>[0] = {}) => real.checkPlugins({ ...opts, env: {}, probes }) };
});

import PluginsPage from "../page";

async function render() {
  return renderToStaticMarkup(await PluginsPage());
}

beforeEach(() => {
  state.raw = {};
  state.cli = {};
  state.http = {};
  state.sosia = false;
  state.key = undefined;
  state.connect = undefined;
  state.held = false;
});

describe("Settings → Plugins page", () => {
  it("renders every slot with pinned version, status and the install command", async () => {
    const html = await render();
    for (const id of ["plugin.portunus", "plugin.mnemosyne", "plugin.cardea", "plugin.rolodex", "plugin.funnel.dealframe", "plugin.funnel.hubspot", "plugin.funnel.lavender"]) {
      expect(html).toContain(`data-plugin="${id}"`);
    }
    expect(html).toContain('data-plugin="plugin.portunus" data-status="not-installed"');
    expect(html).toContain("0.34.0");
    expect(html).toContain("pipx install --force");
    expect(html).toContain("Official");
    expect(html).toContain("Community");
    expect(html).not.toContain('role="alert"');
  });

  it("offers Sosia as a download with plain steps and a key field", async () => {
    const html = await render();
    expect(html).toContain('data-plugin="plugin.sosia" data-status="not-installed"');
    expect(html).toContain("Get Sosia 0.13.0");
    expect(html).toContain('href="https://github.com/mdostal/sosia/releases/tag/');
    expect(html).toContain("Key from Sosia");
  });

  it("walks Sosia from needing a key to connected, and never renders the key", async () => {
    state.sosia = true;
    expect(await render()).toContain('data-plugin="plugin.sosia" data-status="needs-key"');
    state.key = "invented-key-123";
    const html = await render();
    expect(html).toContain('data-plugin="plugin.sosia" data-status="connected"');
    expect(html).toContain("Remove key");
    expect(html).not.toContain("invented-key-123");
  });

  it("offers one Connect button when the running Sosia takes connections, with the key as the other way", async () => {
    state.sosia = true;
    expect(await render()).not.toContain("Connect Sosia");
    state.connect = "/connect";
    const html = await render();
    expect(html).toContain("Connect Sosia");
    expect(html).toContain("Not connected");
    expect(html).toContain("Use a key instead");
    state.held = true;
    const connected = await render();
    expect(connected).toContain('data-plugin="plugin.sosia" data-status="connected"');
    expect(connected).toContain("Disconnect Sosia");
    expect(connected).not.toContain("invented-pair-key");
  });

  it("offers DealFrame with a sign-up link and a key field, and no version to compare", async () => {
    const html = await render();
    const card = html.slice(html.indexOf('data-plugin="plugin.funnel.dealframe"')).split('data-plugin="plugin.funnel.hubspot"')[0]!;
    expect(card).toContain('data-status="needs-key"');
    expect(card).toContain("Create a DealFrame account");
    expect(card).toContain('href="https://app.dealframe.ai/?signup=1"');
    expect(card).toContain("Key from DealFrame");
    expect(card).not.toContain("Pinned");
  });

  it("shows a mismatch loudly with the pin command", async () => {
    state.cli = { portunus: "portunus 0.12.0" };
    const html = await render();
    expect(html).toContain('data-status="version-mismatch"');
    expect(html).toContain('role="alert"');
    expect(html).toContain("Install the pinned version:");
    expect(html).toContain("@v0.34.0");
  });

  it("offers to move a signed-in source's session once Portunus is connected", async () => {
    state.cli = { portunus: "portunus 0.34.0" };
    state.raw = { sources: [{ id: "exampleboard", enabled: true, settings: { customAuth: "browser-session" } }] };
    const html = await render();
    expect(html).toContain('data-session-source="exampleboard"');
    expect(html).toContain("Move to Portunus");
  });

  it("standalone: with Portunus off, no session moves are offered and the card says Off", async () => {
    state.cli = { portunus: "portunus 0.34.0" };
    state.raw = {
      plugins: { "plugin.portunus": { enabled: false } },
      sources: [{ id: "exampleboard", enabled: true, settings: { customAuth: "browser-session" } }],
    };
    const html = await render();
    expect(html).toContain('data-plugin="plugin.portunus" data-status="disabled"');
    expect(html).not.toContain("Move to Portunus");
  });

  it("keeps the move-back button for a source still on Portunus", async () => {
    state.raw = { sources: [{ id: "exampleboard", enabled: true, settings: { sessionBackend: "portunus" } }] };
    const html = await render();
    expect(html).toContain("Move back to local vault");
  });
});

it("lists Portunus fields and switch health without exposing unrelated values", async () => {
  state.raw = {
    plugins: { "plugin.portunus": { enabled: false } },
    sources: [{ id: "demo", enabled: true, settings: { token: "portunus:demo", password: "invented-secret" } }],
  };
  const html = await render();
  expect(html).toContain("demo.settings.token");
  expect(html).toContain("portunus:demo");
  expect(html).toContain("Portunus is off");
  expect(html).not.toContain("invented-secret");
});
