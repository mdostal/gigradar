import { z } from "zod";
import { describe, expect, it } from "vitest";
import { configKeyPaths, contractBreaks, type ReleaseContract } from "../contract.js";

const base: ReleaseContract = {
  storeSchema: { version: 3, oldestReader: 2 },
  configKeys: ["digest", "digest.hour", "schedule"],
  mcpTools: ["list_gigs", "run_scan"],
};

describe("configKeyPaths", () => {
  it("lists nested keys through optional, default, array, record and union wrappers", () => {
    const schema = z.object({
      schedule: z.object({ hour: z.number().default(7) }).optional(),
      sources: z.array(z.object({ id: z.string(), auth: z.union([z.object({ token: z.string() }), z.object({ cookie: z.string() })]) })),
      caps: z.record(z.string(), z.object({ daily: z.number() })),
    });
    expect(configKeyPaths(schema)).toEqual([
      "caps",
      "caps.*.daily",
      "schedule",
      "schedule.hour",
      "sources",
      "sources[].auth",
      "sources[].auth.cookie",
      "sources[].auth.token",
      "sources[].id",
    ]);
  });
});

describe("contractBreaks", () => {
  it("allows additions and a schema the previous release can still open", () => {
    const current = { storeSchema: { version: 4, oldestReader: 3 }, configKeys: [...base.configKeys, "digest.minute"], mcpTools: [...base.mcpTools, "get_status"] };
    expect(contractBreaks(base, current)).toEqual([]);
  });

  it("reports a removed or renamed config key or MCP tool", () => {
    const current = { ...base, configKeys: ["digest", "digest.at", "schedule"], mcpTools: ["list_gigs", "start_scan"] };
    expect(contractBreaks(base, current)).toEqual([
      "config key `digest.hour` was removed or renamed",
      "MCP tool `run_scan` was removed or renamed",
    ]);
  });

  it("reports a schema the previous release cannot open", () => {
    const current = { ...base, storeSchema: { version: 4, oldestReader: 4 } };
    expect(contractBreaks(base, current)).toEqual([
      "the store schema 4 needs schema 4 or newer to open, and the previous release writes 3",
    ]);
  });
});
