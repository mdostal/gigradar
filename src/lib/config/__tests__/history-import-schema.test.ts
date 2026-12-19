// Config.historyImport (PANT-2811, #442): the owner's mail platforms and noise patterns.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../schema.js";

const EXAMPLE = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../../../../config.example.json"), "utf8")) as Record<string, unknown>;

describe("Config.historyImport schema", () => {
  it("accepts extra platforms and noise patterns, lower-casing domains", () => {
    const result = ConfigSchema.safeParse({
      ...EXAMPLE,
      historyImport: {
        mailPlatforms: [{ platform: "contra", domains: ["Contra.com"] }, { platform: "blastco", domains: ["blastco"], relay: true }],
        noisePatterns: ["\\bweekly digest\\b"],
      },
    });
    expect(result.success).toBe(true);
    expect(result.success && result.data.historyImport?.mailPlatforms?.[0]?.domains).toEqual(["contra.com"]);
  });

  it.each([
    ["a pattern that does not compile", { noisePatterns: ["(unclosed"] }],
    ["a platform with no domains", { mailPlatforms: [{ platform: "contra", domains: [] }] }],
    ["a domain that is not a domain", { mailPlatforms: [{ platform: "contra", domains: ["https://contra.com"] }] }],
    ["an unknown key", { platforms: [] }],
  ])("rejects %s", (_label, historyImport) => {
    expect(ConfigSchema.safeParse({ ...EXAMPLE, historyImport }).success).toBe(false);
  });
});
