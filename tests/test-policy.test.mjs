import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { releaseOnly, selectTests } from "../scripts/test-policy.mjs";

it("keeps the ten slow files in the release suite", () => {
  expect(new Set(releaseOnly).size).toBe(10);
  for (const file of releaseOnly) expect(existsSync(file), file).toBe(true);
});

it("cuts only catalog fan-out while retaining direct and independent consumers", () => {
  const nodes = new Map();
  function module(id, ...importers) {
    const node = { id, importers: new Set(importers) };
    nodes.set(id, node);
    return node;
  }
  const direct = module("direct.test.ts");
  const registry = module("registry.test.ts");
  const indirect = module("indirect.test.ts");
  const helper = module("helper.ts", indirect);
  const catalog = module("/src/lib/trackers/register-all.ts", registry, helper);
  const adapter = module("/src/lib/trackers/a.ts", direct, catalog);
  const files = [direct.id, registry.id, indirect.id];
  const select = (...changes) => selectTests(files, changes, {
    getModuleById: (id) => nodes.get(id),
  }, "/");

  expect(select(adapter.id)).toEqual([direct.id, registry.id]);
  expect(select(adapter.id, indirect.id)).toEqual(files);
  expect(select(adapter.id, helper.id)).toEqual(files);
  expect(select(catalog.id)).toEqual(files);
  adapter.importers.add(helper);
  expect(select(adapter.id)).toEqual(files);
});
