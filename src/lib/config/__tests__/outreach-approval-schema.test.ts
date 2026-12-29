import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../schema.js";
import { newRawSecretPaths } from "../secret-fields.js";

const EXAMPLE = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../../../../config.example.json"), "utf8")) as Record<string, unknown>;
const setting = { enabled: true, person: "alice@example.com", socket: "/run/v/votum.sock", openerFile: "/run/v/opener.token" };
const parses = (outreachApproval: unknown) => ConfigSchema.safeParse({ ...EXAMPLE, outreachApproval }).success;

describe("Config.outreachApproval", () => {
  it("is off unless it is written, and keeps what was written", () => {
    expect(ConfigSchema.parse(EXAMPLE).outreachApproval).toBeUndefined();
    expect(ConfigSchema.parse({ ...EXAMPLE, outreachApproval: setting }).outreachApproval).toEqual(setting);
  });

  it("can be saved: a path to a token is no secret", () => {
    expect(newRawSecretPaths({ outreachApproval: setting }, {})).toEqual([]);
  });

  it("refuses half a setting, so nothing is sent by mistake", () => {
    for (const bad of [{ enabled: true }, { ...setting, socket: "votum.sock" }, { ...setting, enable: true }, { ...setting, person: "" }, true]) expect(parses(bad)).toBe(false);
  });
});
