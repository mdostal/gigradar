import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Saving a partner's address only when the partner is there (PANT-4914),
// against a real config folder and a stand-in server.
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
import { readRawConfig, saveConfig } from "@/lib/config/save";
import { connectAddressAction } from "../actions";

const ID = "plugin.cardea";
let home: string;
let server: http.Server;
let url: string;
let body: unknown;

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-address-"));
  vi.stubEnv("XDG_DATA_HOME", home);
  body = { service: "cardea", version: "0.1.0" };
  server = http.createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await new Promise((done) => server.close(done));
  fs.rmSync(home, { recursive: true, force: true });
});
const setUp = () => {
  const saved = saveConfig({
    profile: { name: "Invented Person", roles: ["Engineer"], skills: ["TypeScript"], timezone: "UTC" }, sources: [],
    groups: [{ id: "main", label: "Main", needs: { engagementProfiles: [{ id: "p1", label: "Hourly", types: ["contract"], minRate: 1, highRate: 2, maxHours: 20, maxHoursAtHighRate: 40, rateUnit: "hour" }], freshStageOnly: false, remoteOnly: false } }],
  });
  if (!saved.ok) throw new Error(saved.error);
};
const saved = () => (readRawConfig().plugins as Record<string, unknown> | undefined)?.[ID];

describe("connectAddressAction", () => {
  it("keeps the address of the right program, also when its version is another one", async () => {
    setUp();
    expect(await connectAddressAction(ID, ` ${url} `)).toEqual({ ok: true, data: { connected: true } });
    expect(saved()).toEqual({ url });
    body = { service: "cardea", version: "0.9.0" };
    expect(await connectAddressAction(ID, url)).toEqual({ ok: true, data: { connected: false } });
  });

  it("saves nothing for another program, a closed port or a wrong address", async () => {
    setUp();
    body = { service: "kuebiko", version: "0.4.0" };
    expect(await connectAddressAction(ID, url)).toMatchObject({ ok: false, error: expect.stringContaining("it is not Cardea") });
    expect(await connectAddressAction(ID, "http://127.0.0.1:1")).toMatchObject({ ok: false, error: expect.stringContaining("does not answer") });
    for (const bad of ["", "not a url", "file:///etc/passwd"]) expect((await connectAddressAction(ID, bad)).ok).toBe(false);
    expect((await connectAddressAction("plugin.sosia", url)).ok).toBe(false);
    expect((await connectAddressAction("plugin.nope", url)).ok).toBe(false);
    expect(saved()).toBeUndefined();
  });

  it("says to finish setup when there are no settings yet", async () => {
    expect(await connectAddressAction(ID, url)).toMatchObject({ ok: false, error: expect.stringContaining("Finish setup first") });
  });
});
