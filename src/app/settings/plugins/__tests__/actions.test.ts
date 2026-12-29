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

import { setPluginEnabledAction, setPluginUrlAction } from "../actions";

beforeEach(() => {
  state.raw = {};
  state.saved = [];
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
