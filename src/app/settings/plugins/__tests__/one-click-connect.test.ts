import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// One-click connect (PANT-4914): the real actions, client and check against a
// stand-in partner that keeps to Vulcan's connections contract.
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { register } from "../../../../../vendor/local-names/registry.mjs";
import { installDataDir, writeState } from "../../../../../server/address.mjs";
import { readEnvVar } from "@/lib/config/env-store";
import { getEnvPath } from "@/lib/config/load";
import { readRawConfig, saveConfig } from "@/lib/config/save";
import { keepAsk, openAsk, readConnection } from "@/lib/plugins/connect";
import { savePartnerKey } from "@/lib/plugins/partner-key";
import { checkPlugin } from "@/lib/plugins/manager";
import { pluginManifest } from "@/lib/plugins/manifest";
import { standInPartner, type StandIn } from "@/lib/plugins/__tests__/stand-in-partner";
import { askPluginAction, collectPluginAction, connectPluginAction, disconnectPluginAction, stopAskingAction } from "../actions";

const ID = "plugin.sosia";
const VAR = "SOSIA_CONNECTION";
const sosia = pluginManifest().plugins.find((p) => p.id === ID)!;
let home: string;
let names: string;
let partner: StandIn;

async function listGigRadar() {
  const url = "http://127.0.0.1:9";
  await register("gigradar", { id: "gigradar-install", url, version: "0.59.0", health: "/healthz" }, { dir: names });
  writeState(installDataDir(), {
    schema: 1, appId: "gigradar-install",
    runs: [{ name: "gigradar", id: "gigradar-install", dir: names, url, pid: process.pid, started: Date.now() }],
  });
}
const check = () => checkPlugin(sosia, readRawConfig());
async function connect(scopes = ["twin.prove"]) {
  expect(await askPluginAction(ID)).toMatchObject({ ok: true });
  partner.answer = scopes;
  expect(await collectPluginAction(ID)).toEqual({ ok: true, data: { waiting: false } });
}

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-connect-"));
  names = path.join(home, "names");
  vi.stubEnv("XDG_DATA_HOME", home);
  vi.stubEnv("LOCAL_NAMES_DIR", names);
  for (const name of ["SOSIA_URL", "SOSIA_NEIGHBOUR_TOKEN", VAR]) vi.stubEnv(name, undefined);
  await listGigRadar();
  partner = await standInPartner(names);
});
afterEach(async () => {
  await partner.stop();
  await stopAskingAction(ID);
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("one-click connect", () => {
  it("asks, waits for the yes, keeps the key encrypted and is connected, also before first-run setup", async () => {
    expect(await check()).toMatchObject({ status: "needs-key", connect: { offered: true, held: false }, detail: expect.stringContaining("Press Connect") });
    const asked = await askPluginAction(ID);
    expect(asked).toEqual({ ok: true, data: null });
    expect(partner.calls[0]).toEqual({
      method: "POST", path: "/connect/asks", appId: "gigradar-install", authorization: undefined,
      body: { from: { id: "gigradar-install", name: "gigradar", version: "0.59.0" }, asks: [{ scope: "twin.prove", why: expect.any(String) }] },
    });
    expect(await collectPluginAction(ID)).toEqual({ ok: true, data: { waiting: true } });
    partner.answer = ["twin.prove"];
    const collected = await collectPluginAction(ID);
    expect(collected).toEqual({ ok: true, data: { waiting: false } });

    const [key] = [...partner.keys.keys()];
    expect(readConnection(VAR)).toEqual({ key, app: { id: "stand-in-install", name: "sosia" }, as: "gigradar-install" });
    expect(fs.readFileSync(getEnvPath(), "utf8")).not.toContain(readEnvVar(VAR));
    const state = await check();
    expect(state).toMatchObject({ status: "connected", installed: "0.13.0", connect: { held: true } });
    expect(JSON.stringify([asked, collected, state])).not.toMatch(/key-\d|poll-\d/);
    expect(partner.calls.at(-1)).toMatchObject({ path: "/connect/check", appId: "gigradar-install", authorization: `Bearer ${key}` });
  });

  it("stays connected when the partner comes back on another port and under another name", async () => {
    await connect();
    const { keys, answer } = partner;
    await partner.stop();
    expect(await check()).toMatchObject({ status: "installed", detail: expect.stringContaining("Open it") });
    partner = await standInPartner(names, { name: "sosia-2" });
    Object.assign(partner, { keys, answer });
    expect(await check()).toMatchObject({ status: "connected", endpoint: partner.url });
  });

  it("never gives the key to another app that took the partner's name", async () => {
    await connect();
    await partner.stop();
    partner = await standInPartner(names, { id: "someone-else" });
    expect(await check()).toMatchObject({ status: "installed" });
    expect(partner.calls).toEqual([]);
  });

  it("says no, ran out and stopped in plain words, and keeps nothing", async () => {
    await askPluginAction(ID);
    partner.answer = "denied";
    expect(await collectPluginAction(ID)).toMatchObject({ ok: false, error: expect.stringContaining("said no") });
    await askPluginAction(ID);
    keepAsk(ID, { ...openAsk(ID)!, until: Date.now() - 1 });
    expect(await collectPluginAction(ID)).toMatchObject({ ok: false, error: expect.stringContaining("ran out") });
    await askPluginAction(ID);
    await askPluginAction(ID);
    keepAsk(ID, { ...openAsk(ID)!, askId: "an-older-one" });
    expect(await collectPluginAction(ID)).toMatchObject({ ok: false, error: expect.stringContaining("ran out") });
    await askPluginAction(ID);
    await stopAskingAction(ID);
    expect(openAsk(ID)).toBeNull();
    expect(readConnection(VAR)).toBeNull();
  });

  it("goes on waiting while the partner restarts", async () => {
    await askPluginAction(ID);
    partner.broken = { status: 503 };
    expect(await collectPluginAction(ID)).toEqual({ ok: true, data: { waiting: true } });
    partner.broken = null;
    partner.answer = ["twin.prove"];
    expect(await collectPluginAction(ID)).toEqual({ ok: true, data: { waiting: false } });
  });

  it("takes the one-time key once when two windows wait for it", async () => {
    await askPluginAction(ID);
    partner.answer = ["twin.prove"];
    const both = await Promise.all([collectPluginAction(ID), collectPluginAction(ID)]);
    expect(both).toEqual([{ ok: true, data: { waiting: false } }, { ok: true, data: { waiting: false } }]);
    expect(await collectPluginAction(ID)).toEqual({ ok: true, data: { waiting: false } });
    expect(partner.keys.size).toBe(1);
  });

  it("ends the connection on both sides, or says that the partner must be told", async () => {
    await connect();
    expect(await disconnectPluginAction(ID)).toEqual({ ok: true, data: { ended: true } });
    expect(partner.keys.size).toBe(0);
    expect(await check()).toMatchObject({ status: "needs-key" });
    await connect();
    await partner.stop();
    expect(await disconnectPluginAction(ID)).toEqual({ ok: true, data: { ended: false } });
    expect(readConnection(VAR)).toBeNull();
    partner = await standInPartner(names);
  });

  it("shows a connection that was ended, paused or limited in the partner", async () => {
    await connect();
    partner.paused = true;
    expect(await check()).toMatchObject({ status: "error", detail: expect.stringContaining("paused") });
    partner.paused = false;
    partner.answer = ["twin.words"];
    expect(await check()).toMatchObject({ status: "error", detail: expect.stringContaining("nothing it can use") });
    partner.keys.clear();
    expect(await check()).toMatchObject({ status: "needs-key", connect: { offered: true, held: false }, detail: expect.stringContaining("ended in Sosia") });
  });

  it("survives answers that make no sense and follows no redirect", async () => {
    await connect();
    for (const broken of [{ status: 200, body: "<html>" }, { status: 200, body: '{"scopes":"all"}' }, { status: 500 }]) {
      partner.broken = broken;
      expect(await check()).toMatchObject({ status: "error", detail: expect.stringContaining("does not understand") });
      expect(await askPluginAction(ID)).toMatchObject({ ok: false });
    }
    const other = await standInPartner(names, { name: "elsewhere", id: "elsewhere" });
    partner.broken = { status: 307, location: `${other.url}/connect/check` };
    expect(await check()).toMatchObject({ status: "error" });
    expect(other.calls).toEqual([]);
    await other.stop();
  });

  it("replaces a key that was pasted before, and the other way round", async () => {
    expect(saveConfig({
      profile: { name: "Invented Person", roles: ["Engineer"], skills: ["TypeScript"], timezone: "UTC" }, sources: [],
      groups: [{ id: "main", label: "Main", needs: { engagementProfiles: [{ id: "p1", label: "Hourly", types: ["contract"], minRate: 1, highRate: 2, maxHours: 20, maxHoursAtHighRate: 40, rateUnit: "hour" }], freshStageOnly: false, remoteOnly: false } }],
      plugins: { [ID]: { token: "env:SOSIA_NEIGHBOUR_TOKEN" } },
    }).ok).toBe(true);
    savePartnerKey("SOSIA_NEIGHBOUR_TOKEN", "pasted-1");
    await connect();
    expect(readEnvVar("SOSIA_NEIGHBOUR_TOKEN")).toBeFalsy();
    expect((readRawConfig().plugins as Record<string, unknown> | undefined)?.[ID]).toBeUndefined();
    // The stand-in has no /mcp, so the key is kept but not confirmed; the old connection is ended all the same.
    expect(await connectPluginAction(ID, "pasted-2")).toMatchObject({ ok: true });
    expect(readConnection(VAR)).toBeNull();
    expect(partner.keys.size).toBe(0);
  });

  it("is not offered with an own address, without a connect endpoint, or when GigRadar is not listed", async () => {
    vi.stubEnv("SOSIA_URL", "https://sosia.example.com");
    expect(await askPluginAction(ID)).toMatchObject({ ok: false, error: expect.stringContaining("An address is set") });
    vi.stubEnv("SOSIA_URL", undefined);
    fs.rmSync(path.join(names, "gigradar.json"));
    expect(await askPluginAction(ID)).toMatchObject({ ok: false, error: expect.stringContaining("no name on this computer") });
    await partner.stop();
    expect(await askPluginAction(ID)).toMatchObject({ ok: false, error: expect.stringContaining("not open") });
    partner = await standInPartner(names, { connect: null });
    expect(await check()).toMatchObject({ connect: { offered: false } });
    expect(await askPluginAction(ID)).toMatchObject({ ok: false, error: expect.stringContaining("takes no connections") });
    expect(await askPluginAction("plugin.dealframe")).toMatchObject({ ok: false });
    expect(partner.calls).toEqual([]);
  });
});
