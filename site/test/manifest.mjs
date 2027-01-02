// Every explicit manifest entry exists, and every markdown file in docs/ ends
// up published (listed or auto-placed) or excluded on purpose.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PAGES, EXCLUDED, MIRROR, allPages } from "../scripts/manifest.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("every docs/*.md is published (listed or auto-placed) or EXCLUDED", () => {
  const listed = new Set([...allPages().map((p) => p.src), ...Object.keys(EXCLUDED)]);
  const missing = fs
    .readdirSync(path.join(REPO, "docs"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => `docs/${f}`)
    .filter((f) => !listed.has(f));
  assert.deepEqual(missing, [], "auto-discovery skipped these docs");
});

test("every manifest source and mirror path exists", () => {
  for (const rel of [...PAGES.map((p) => p.src), ...Object.keys(EXCLUDED), ...MIRROR]) {
    assert.ok(fs.existsSync(path.join(REPO, rel)), `${rel} is missing`);
  }
});

test("slugs are unique, auto-placed docs included", () => {
  const slugs = allPages().map((p) => p.slug);
  assert.equal(new Set(slugs).size, slugs.length);
});

test("README pictures are copied to the site, not linked to GitHub", () => {
  const readme = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../README.md"), "utf8");
  for (const [, src] of readme.matchAll(/<img\b[^>]*?\ssrc="([^":]+)"/g)) {
    assert.ok(MIRROR.some((m) => src === m || src.startsWith(`${m}/`)), `${src} is not in MIRROR`);
  }
});
