import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Connecting a partner with a key (PANT-4914), against a real config folder
// in a temp directory and an invented partner.
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
const partner = vi.hoisted(() => ({ accepts: "good-key-1", open: true }));
vi.mock("@/lib/plugins/local-app", async (original) => ({
  ...await original<typeof import("@/lib/plugins/local-app")>(),
  programPresent: () => false,
  runningAppById: async () => null,
  runningApp: () => (partner.open ? { url: "http://127.0.0.1:4555", version: "0.13.0" } : null),
}));
vi.mock("@/lib/plugins/mcp-probe", async (original) => ({
  ...await original<typeof import("@/lib/plugins/mcp-probe")>(),
  listMcpTools: async (_url: string, key: string) => key === partner.accepts
    ? { outcome: "tools", version: "0.13.0", tools: ["twin_find"] } : { outcome: "refused" },
}));

import { readEnvVar } from "@/lib/config/env-store";
import { getConfigPath, getEnvPath } from "@/lib/config/load";
import { readRawConfig, saveConfig } from "@/lib/config/save";
import { connectPluginAction, forgetPluginKeyAction, setPluginEnabledAction, setPluginUrlAction } from "../actions";

const ID = "plugin.sosia";
const VAR = "SOSIA_NEIGHBOUR_TOKEN";
const SETUP = {
  profile: { name: "Invented Person", roles: ["Engineer"], skills: ["TypeScript"], timezone: "UTC" },
  sources: [],
  groups: [{ id: "main", label: "Main", needs: { engagementProfiles: [{ id: "p1", label: "Hourly", types: ["contract"], minRate: 1, highRate: 2, maxHours: 20, maxHoursAtHighRate: 40, rateUnit: "hour" }], freshStageOnly: false, remoteOnly: false } }],
};
let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-partner-"));
  vi.stubEnv("XDG_DATA_HOME", home);
  const saved = saveConfig(SETUP);
  if (!saved.ok) throw new Error(saved.error);
  vi.stubEnv(VAR, undefined);
  partner.accepts = "good-key-1";
  partner.open = true;
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

const entry = () => (readRawConfig().plugins as Record<string, unknown> | undefined)?.[ID];

describe("connectPluginAction", () => {
  it("keeps the key in the encrypted .env and only a reference in config", async () => {
    const result = await connectPluginAction(ID, "  good-key-1 ");
    expect(result).toMatchObject({ ok: true, data: { connected: true } });
    expect(JSON.stringify(result)).not.toContain("good-key-1");
    expect(entry()).toEqual({ token: `env:${VAR}` });
    expect(readEnvVar(VAR)).toBe("good-key-1");
    for (const file of [getConfigPath(), getEnvPath()]) expect(fs.readFileSync(file, "utf8")).not.toContain("good-key-1");
  });

  it("connects before first-run setup, when there is no config.json yet", async () => {
    fs.rmSync(getConfigPath());
    expect(await connectPluginAction(ID, "good-key-1")).toMatchObject({ ok: true, data: { connected: true } });
    expect(fs.existsSync(getConfigPath())).toBe(false);
    expect(readEnvVar(VAR)).toBe("good-key-1");
    expect(await setPluginEnabledAction(ID, false)).toMatchObject({ ok: false, error: expect.stringContaining("Finish setup first") });
    expect(await forgetPluginKeyAction(ID)).toEqual({ ok: true, data: null });
  });

  it("does not let a refused key replace one that works", async () => {
    await connectPluginAction(ID, "good-key-1");
    const result = await connectPluginAction(ID, "bad-key-2");
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("bad-key-2");
    expect(readEnvVar(VAR)).toBe("good-key-1");
  });

  it("keeps a key for a partner that is not open and says what is left", async () => {
    partner.open = false;
    expect(await connectPluginAction(ID, "good-key-1")).toMatchObject({ ok: true, data: { connected: false, detail: expect.stringContaining("not open") } });
    expect(readEnvVar(VAR)).toBe("good-key-1");
  });

  it("refuses an unknown plugin, one without a key, and one switched off", async () => {
    expect((await connectPluginAction("plugin.nope", "k")).ok).toBe(false);
    expect((await connectPluginAction("plugin.portunus", "k")).ok).toBe(false);
    await setPluginEnabledAction(ID, false);
    expect((await connectPluginAction(ID, "good-key-1")).ok).toBe(false);
  });

  it("keeps the reference when the address or switch changes", async () => {
    await connectPluginAction(ID, "good-key-1");
    expect((await setPluginUrlAction(ID, "http://127.0.0.1:4600")).ok).toBe(true);
    await setPluginEnabledAction(ID, false);
    await setPluginEnabledAction(ID, true);
    expect(entry()).toEqual({ token: `env:${VAR}`, url: "http://127.0.0.1:4600" });
  });
});

describe("forgetPluginKeyAction", () => {
  it("removes the key, its copy in this process, and the reference", async () => {
    await connectPluginAction(ID, "good-key-1");
    process.env[VAR] = "good-key-1";
    expect(await forgetPluginKeyAction(ID)).toEqual({ ok: true, data: null });
    expect(entry()).toBeUndefined();
    expect(readEnvVar(VAR) || undefined).toBeUndefined();
    expect(process.env[VAR]).toBeUndefined();
  });

  it("says so when the shell sets another key", async () => {
    await connectPluginAction(ID, "good-key-1");
    process.env[VAR] = "from-the-shell";
    const result = await forgetPluginKeyAction(ID);
    expect(!result.ok && result.error).toContain(VAR);
    expect(JSON.stringify(result)).not.toContain("from-the-shell");
  });
});
