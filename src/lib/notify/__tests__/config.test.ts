import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDeliveryConfig } from "../config.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "gigradar-delivery-config-"));
  mkdirSync(join(home, "gigradar"));
  vi.stubEnv("XDG_DATA_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});
const write = (text: string) => writeFileSync(join(home, "gigradar", "config.json"), text);

describe("the settings delivery reads (PANT-4782)", () => {
  it("reads kinds and sources from a config whose secret references do not resolve", () => {
    write(JSON.stringify({
      profile: { summary: "env:NOT_SET_ANYWHERE" }, notify: { webhookUrl: "env:NOT_SET_ANYWHERE", kinds: { reply: "off" }, maxPerDay: 2 },
      sources: [{ id: "a", enabled: true, options: { token: "env:NOT_SET_ANYWHERE" } }, { id: "b", enabled: false }],
    }));
    expect(readDeliveryConfig().config).toMatchObject({
      notify: { kinds: { reply: "off" }, maxPerDay: 2 }, notifyOnGreenMatch: false, sources: [{ id: "a", enabled: true }, { id: "b", enabled: false }],
    });
  });

  it("falls back to the defaults when the file is missing, broken or has a bad notify section", () => {
    expect(readDeliveryConfig().config.notify).toBeUndefined();
    write("{ not json");
    expect(readDeliveryConfig().config.notify).toBeUndefined();
    write(JSON.stringify({ notify: { maxPerDay: "lots" }, sources: "none" }));
    expect(readDeliveryConfig().config).toEqual({ notifyOnGreenMatch: false, sources: [] });
  });
});
