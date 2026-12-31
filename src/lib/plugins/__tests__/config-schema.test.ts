import { describe, expect, it } from "vitest";
import { ConfigObjectSchema } from "../../config/schema.js";

const pluginsShape = ConfigObjectSchema.shape.plugins;

describe("Config.plugins (PANT-3931)", () => {
  it("is optional", () => {
    expect(pluginsShape.safeParse(undefined).success).toBe(true);
  });

  it("accepts a switch and a plain address", () => {
    expect(pluginsShape.safeParse({ "plugin.portunus": { enabled: false }, "plugin.rolodex": { url: "http://127.0.0.1:4180" } }).success).toBe(true);
  });

  it("accepts a reference to a key", () => {
    expect(pluginsShape.safeParse({ "plugin.sosia": { token: "env:SOSIA_NEIGHBOUR_TOKEN" } }).success).toBe(true);
  });

  it.each([
    ["an id outside plugin.*", { portunus: { enabled: false } }],
    ["an unknown key", { "plugin.rolodex": { port: 1 } }],
    ["a key itself instead of a reference", { "plugin.sosia": { token: "x" } }],
    ["credentials in the address", { "plugin.rolodex": { url: "http://user:pass@rolodex.example.test" } }],
    ["a non-http address", { "plugin.rolodex": { url: "file:///etc/passwd" } }],
  ])("rejects %s", (_label, value) => {
    expect(pluginsShape.safeParse(value).success).toBe(false);
  });
});
