import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../schema.js";

// PANT-3100: owner-defined Ignore reason chips, a top-level Config key.
const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const example = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config.example.json"), "utf8")) as Record<string, unknown>;

function parse(ignoreReasons: unknown) {
  return ConfigSchema.safeParse({ ...example, ignoreReasons });
}

describe("Config.ignoreReasons schema", () => {
  it("is optional", () => {
    expect(ConfigSchema.safeParse(example).success).toBe(true);
  });

  it("accepts a list of short reasons", () => {
    expect(parse(["Hands-on coding role", "Agency, not a client"]).success).toBe(true);
  });

  it("refuses an entry over 80 characters", () => {
    expect(parse(["x".repeat(81)]).success).toBe(false);
    expect(parse(["x".repeat(80)]).success).toBe(true);
  });

  it("refuses a blank entry and more than 20 entries", () => {
    expect(parse(["   "]).success).toBe(false);
    expect(parse(Array.from({ length: 21 }, (_, i) => `Reason ${i}`)).success).toBe(false);
  });
});
