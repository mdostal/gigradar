import { beforeEach, describe, expect, it, vi } from "vitest";

// The Plugins window's server actions with an in-memory config (PANT-3931).
const state = vi.hoisted(() => ({ raw: {} as Record<string, unknown>, saved: [] as Record<string, unknown>[] }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/config/save", () => ({
  readRawConfig: () => state.raw,
  peekRawConfig: () => state.raw,
  saveConfig: (edits: Record<string, unknown>) => {
    state.saved.push(edits);
    state.raw = { ...state.raw, ...edits };
    return { ok: true, data: state.raw };
  },
}));

const portunus = vi.hoisted(() => ({
  available: true,
  status: "connected",
  moved: [] as string[],
  placements: null as { sourceId: string; backend: string; implicit?: boolean }[] | null,
}));
vi.mock("@/lib/auth/session-backend", async (original) => ({
  ...await original<typeof import("@/lib/auth/session-backend")>(),
  isPortunusAvailable: async () => portunus.available,
}));
vi.mock("@/lib/plugins/manager", async (original) => ({
  ...await original<typeof import("@/lib/plugins/manager")>(),
  checkPlugin: async () => ({ status: portunus.status }),
}));
vi.mock("@/lib/plugins/portunus", async (original) => {
  const actual = await original<typeof import("@/lib/plugins/portunus")>();
  return {
    ...actual,
    sessionPlacements: (raw: Record<string, unknown>) => portunus.placements ?? actual.sessionPlacements(raw, { vaultIds: () => [], localExists: () => false }),
    moveSession: async (sourceId: string, to: string) => {
      portunus.moved.push(`${sourceId}->${to}`);
      return { ok: true, moved: true, message: "moved" };
    },
  };
});

import { moveSessionAction, setPluginEnabledAction, setPluginUrlAction } from "../actions";

beforeEach(() => {
  state.raw = {};
  state.saved = [];
  portunus.available = true;
  portunus.status = "connected";
  portunus.moved = [];
  portunus.placements = null;
});

describe("plugin switches", () => {
  it("writes enabled:false to switch off and removes the entry to switch back on", async () => {
    expect(await setPluginEnabledAction("plugin.cardea", false)).toEqual({ ok: true, data: null });
    expect(state.raw.plugins).toEqual({ "plugin.cardea": { enabled: false } });
    expect(await setPluginEnabledAction("plugin.cardea", true)).toEqual({ ok: true, data: null });
    expect(state.raw.plugins).toEqual({});
  });

  it("refuses to switch Portunus off while a source still keeps its session there", async () => {
    state.raw = { sources: [{ id: "exampleboard", enabled: true, settings: { sessionBackend: "portunus" } }] };
    const result = await setPluginEnabledAction("plugin.portunus", false);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain("exampleboard");
    expect(state.saved).toEqual([]);
  });

  it("lets Portunus be switched off when the only sessions there were found by the keepalive and Portunus is gone", async () => {
    portunus.placements = [{ sourceId: "foundboard", backend: "portunus", implicit: true }];
    expect((await setPluginEnabledAction("plugin.portunus", false)).ok).toBe(false);
    portunus.available = false;
    expect(await setPluginEnabledAction("plugin.portunus", false)).toEqual({ ok: true, data: null });
  });

  it("refuses an unknown plugin", async () => {
    expect((await setPluginEnabledAction("plugin.nope", false)).ok).toBe(false);
  });

  it("saves and clears an address, keeping the switch", async () => {
    await setPluginEnabledAction("plugin.rolodex", false);
    await setPluginUrlAction("plugin.rolodex", " http://rolodex.example.test:9000 ");
    expect(state.raw.plugins).toEqual({ "plugin.rolodex": { enabled: false, url: "http://rolodex.example.test:9000" } });
    await setPluginUrlAction("plugin.rolodex", "");
    expect(state.raw.plugins).toEqual({ "plugin.rolodex": { enabled: false } });
    expect((await setPluginUrlAction("plugin.portunus", "http://x.example.test")).ok).toBe(false);
  });
});

describe("moving a session", () => {
  it("refuses to move into Portunus while it is switched off or missing, but always allows moving back", async () => {
    state.raw = { plugins: { "plugin.portunus": { enabled: false } } };
    expect((await moveSessionAction("exampleboard", "portunus")).ok).toBe(false);
    state.raw = {};
    portunus.status = "not-installed";
    expect((await moveSessionAction("exampleboard", "portunus")).ok).toBe(false);
    portunus.status = "version-mismatch";
    expect(await moveSessionAction("exampleboard", "portunus")).toMatchObject({ ok: false, error: expect.stringContaining("outside the tested range") });
    expect(portunus.moved).toEqual([]);
    expect(await moveSessionAction("exampleboard", "local")).toEqual({ ok: true, data: "moved" });
    portunus.status = "connected";
    expect(await moveSessionAction("exampleboard", "portunus")).toEqual({ ok: true, data: "moved" });
    expect(portunus.moved).toEqual(["exampleboard->local", "exampleboard->portunus"]);
  });

  it("refuses a destination that is neither", async () => {
    expect((await moveSessionAction("exampleboard", "elsewhere" as "local")).ok).toBe(false);
  });
});
