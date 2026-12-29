// Every markdown file in docs/ is either published or excluded on purpose.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PAGES, EXCLUDED, MIRROR } from "../scripts/manifest.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("every docs/*.md is listed in PAGES or EXCLUDED", () => {
  const listed = new Set([...PAGES.map((p) => p.src), ...Object.keys(EXCLUDED)]);
  const missing = fs
    .readdirSync(path.join(REPO, "docs"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => `docs/${f}`)
    .filter((f) => !listed.has(f));
  assert.deepEqual(missing, [], "add these to site/scripts/manifest.mjs PAGES or EXCLUDED");
});

test("every manifest source and mirror path exists", () => {
  for (const rel of [...PAGES.map((p) => p.src), ...MIRROR]) {
    assert.ok(fs.existsSync(path.join(REPO, rel)), `${rel} is missing`);
  }
});

test("slugs are unique", () => {
  const slugs = PAGES.map((p) => p.slug);
  assert.equal(new Set(slugs).size, slugs.length);
});
