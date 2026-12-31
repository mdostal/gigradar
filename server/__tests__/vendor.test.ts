import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const dir = path.resolve(import.meta.dirname, "../../vendor/local-names");

describe("vendor/local-names", () => {
  it("is the unchanged copy its checksums describe", () => {
    const listed = fs.readFileSync(path.join(dir, "CHECKSUMS"), "utf8").trim().split("\n")
      .map((line) => line.split(/\s+/) as [string, string]);
    const files = fs.readdirSync(dir).filter((name) => name.endsWith(".mjs")).sort();
    expect(listed.map(([, name]) => name).sort()).toEqual(files);
    for (const [sum, name] of listed) {
      expect(crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, name))).digest("hex"), name).toBe(sum);
    }
  });
});
