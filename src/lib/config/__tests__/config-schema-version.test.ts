// CONFIG_SCHEMA_VERSION tells a run which config keys the build that answers
// knows (docs/ARCHITECTURE.md, "Which build answers"). config-keys.json lists
// each key under the version that added it. Only a new key fails here: a
// removed key, a new limit or another allowed value does not.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CONFIG_SCHEMA_VERSION, ConfigObjectSchema } from "../schema.js";

const keysByVersion = JSON.parse(readFileSync(new URL("./config-keys.json", import.meta.url), "utf8")) as Record<string, string[]>;

type Node = {
  properties?: Record<string, Node>;
  items?: Node;
  additionalProperties?: Node | boolean;
} & Partial<Record<"anyOf" | "oneOf" | "allOf" | "prefixItems", Node[]>>;

/** Every key a config may hold, as a path. `[]` is a list entry, `*` a key the owner names. */
function keyPaths(node: Node, path = ""): string[] {
  const named = Object.entries(node.properties ?? {}).flatMap(([key, child]) => {
    const at = path ? `${path}.${key}` : key;
    return [at, ...keyPaths(child, at)];
  });
  const same = [node.anyOf, node.oneOf, node.allOf, node.prefixItems].flatMap((nodes) => nodes ?? []).flatMap((child) => keyPaths(child, path));
  return [
    ...named,
    ...same,
    ...(node.items ? keyPaths(node.items, `${path}[]`) : []),
    ...(typeof node.additionalProperties === "object" ? keyPaths(node.additionalProperties, `${path}.*`) : []),
  ];
}

const schemaKeys = (schema: z.ZodType) => [...new Set(keyPaths(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Node))];
const newKeys = (schema: z.ZodType) => {
  const known = new Set(Object.values(keysByVersion).flat());
  return schemaKeys(schema).filter((key) => !known.has(key));
};

describe("CONFIG_SCHEMA_VERSION", () => {
  it("is raised with every new config key", () => {
    expect(newKeys(ConfigObjectSchema), `New config keys. Raise CONFIG_SCHEMA_VERSION in src/lib/config/schema.ts to ${CONFIG_SCHEMA_VERSION + 1} and list them under "${CONFIG_SCHEMA_VERSION + 1}" in src/lib/config/__tests__/config-keys.json`).toEqual([]);
    expect(CONFIG_SCHEMA_VERSION, "the newest version in config-keys.json").toBe(Math.max(...Object.keys(keysByVersion).map(Number)));
  });

  it("sees a new key at any depth", () => {
    const extended = ConfigObjectSchema.extend({
      brandNew: z.boolean().optional(),
      apply: z.object({ rateLimits: z.record(z.string(), z.object({ perMinute: z.number() })) }).optional(),
      sources: z.array(z.object({ id: z.string(), deep: z.union([z.string(), z.object({ inside: z.string() })]) })),
    });
    expect(newKeys(extended).sort()).toEqual(["apply.rateLimits.*.perMinute", "brandNew", "sources[].deep", "sources[].deep.inside"]);
  });
});
