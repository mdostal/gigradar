import { z } from "zod";
import { describe, expect, it } from "vitest";
import { configKeyPaths, contractBreaks, type ReleaseContract } from "../contract.js";

const base: ReleaseContract = {
  storeSchema: { version: 3, oldestReader: 2 },
  storeTables: { gigs: [{ name: "key", required: false }, { name: "title", required: true }] },
  configKeys: ["digest", "digest.hour", "schedule"],
  mcpTools: ["list_gigs", "run_scan"],
};

describe("configKeyPaths", () => {
  it("follows preprocess, lazy, tuple and catchall schemas", () => {
    const schema = z.object({
      digest: z.preprocess((value) => value, z.object({ hour: z.number() })),
      tree: z.lazy(() => z.object({ leaf: z.string() })),
      pair: z.tuple([z.object({ a: z.string() })]),
      extra: z.object({ fixed: z.string() }).catchall(z.object({ note: z.string() })),
    });
    expect(configKeyPaths(schema)).toEqual(["digest", "digest.hour", "extra", "extra.*.note", "extra.fixed", "pair", "pair[].a", "tree", "tree.leaf"]);
  });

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
    const current = {
      storeSchema: { version: 4, oldestReader: 3 },
      storeTables: { gigs: [...(base.storeTables.gigs ?? []), { name: "notes", required: false }], tags: [{ name: "label", required: true }] },
      configKeys: [...base.configKeys, "digest.minute"], mcpTools: [...base.mcpTools, "get_status"] };
    expect(contractBreaks(base, current)).toEqual([]);
  });

  it("reports a removed or renamed config key or MCP tool", () => {
    const current = { ...base, configKeys: ["digest", "digest.at", "schedule"], mcpTools: ["list_gigs", "start_scan"] };
    expect(contractBreaks(base, current)).toEqual([
      "config key `digest.hour` was removed or renamed",
      "MCP tool `run_scan` was removed or renamed",
    ]);
  });

  it("reports a removed table or column, and a new required column", () => {
    const current = { ...base, storeTables: { jobs: [{ name: "key", required: false }] } };
    expect(contractBreaks(base, current)).toEqual(["store table `gigs` was removed or renamed"]);
    const renamed = { ...base, storeTables: { gigs: [{ name: "key", required: false }, { name: "name", required: true }] } };
    expect(contractBreaks(base, renamed)).toEqual([
      "store column `gigs.title` was removed or renamed",
      "store column `gigs.name` is new, NOT NULL and has no default",
    ]);
  });

  it("reports a schema the previous release cannot open", () => {
    const current = { ...base, storeSchema: { version: 4, oldestReader: 4 } };
    expect(contractBreaks(base, current)).toEqual([
      "the store schema 4 needs schema 4 or newer to open, and the previous release writes 3",
    ]);
  });
});
