// The Career Growth module boundary (PANT-2180): following every runtime
// import from src/lib/career-growth/, transitively, reaches only node
// builtins, its own files, the Experience Graph and the pure text helpers. In
// particular nothing from the job-board scrapers (sources/), the apply loop
// and ATS adapters (apply/, submit/), trackers or the host's database layer.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const MODULE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIB_DIR = path.resolve(MODULE_DIR, "..");
/** The Experience Graph, which has a boundary test of its own. */
const GRAPH_DIR = path.join(LIB_DIR, "experience-graph");
/** Files outside the module it may load: pure helpers with no imports of their own. */
const ALLOWED_OUTSIDE = [path.join(LIB_DIR, "store", "text-key.ts")];
const FORBIDDEN = ["sources", "apply", "submit", "trackers", "store/db.ts", "store/index.ts"].map((part) => path.join(LIB_DIR, part));

/** Runtime specifiers of a file: `import ... from`, `export ... from`, side-effect imports and dynamic import(); type-only ones are erased. */
function runtimeImports(text: string): string[] {
  const source = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const found: string[] = [];
  for (const match of source.matchAll(/\b(import|export)\s+(type\s+)?([^;'"]*?)\s*from\s*["']([^"']+)["']/g)) {
    const typeOnly = Boolean(match[2]) || /^\{\s*(type\s+[\w$]+\s*(as\s+[\w$]+)?\s*,?\s*)+\}$/.test(match[3]!.trim());
    if (!typeOnly) found.push(match[4]!);
  }
  for (const match of source.matchAll(/^\s*import\s*["']([^"']+)["']/gm)) found.push(match[1]!);
  for (const match of source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) found.push(match[1]!);
  return found;
}

function resolve(from: string, specifier: string): string {
  const target = path.resolve(path.dirname(from), specifier);
  for (const candidate of [target.replace(/\.js$/, ".ts"), `${target}.ts`, path.join(target, "index.ts")]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`${path.relative(LIB_DIR, from)} imports ${specifier}, which does not resolve to a .ts file`);
}

/** Every file reachable from the module's entry files, with the bare packages and builtins they load. */
function walk(): { files: Set<string>; external: Set<string> } {
  const entries = fs.readdirSync(MODULE_DIR).filter((name) => name.endsWith(".ts")).map((name) => path.join(MODULE_DIR, name));
  const files = new Set<string>();
  const external = new Set<string>();
  const queue = [...entries];
  while (queue.length) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    for (const specifier of runtimeImports(fs.readFileSync(file, "utf8"))) {
      if (specifier.startsWith(".")) queue.push(resolve(file, specifier));
      else external.add(specifier);
    }
  }
  return { files, external };
}

describe("career-growth module boundary", () => {
  it("reaches only its own files, the Experience Graph, the pure text helpers and node builtins", () => {
    const { files, external } = walk();
    const outside = [...files].filter((file) => !file.startsWith(MODULE_DIR + path.sep) && !file.startsWith(GRAPH_DIR + path.sep));
    for (const file of outside) expect(ALLOWED_OUTSIDE, `${path.relative(LIB_DIR, file)} is outside the module`).toContain(file);
    for (const file of files) {
      for (const forbidden of FORBIDDEN) expect(file.startsWith(forbidden), `${path.relative(LIB_DIR, file)} is in a forbidden layer`).toBe(false);
    }
    for (const specifier of external) expect(specifier, `${specifier} is not a node builtin`).toMatch(/^node:/);
    expect(files.has(path.join(MODULE_DIR, "skill-bridge.ts"))).toBe(true);
    expect(files.has(path.join(GRAPH_DIR, "store.ts"))).toBe(true);
  });

  it("the import scanner catches a forbidden import and ignores a type-only one", () => {
    const probe = [
      'import type { Gig } from "../../sources/types.js";',
      'import { type Config } from "../../config/types.js";',
      "// import { scrape } from \"../../sources/remote.js\";",
      'import { attemptSubmit } from "../../apply/submit-runner.js";',
      'export * from "./other.js";',
      'import "../../submit/register.js";',
      'const lazy = () => import("../../trackers/index.js");',
    ].join("\n");
    expect(runtimeImports(probe)).toEqual(["../../apply/submit-runner.js", "./other.js", "../../submit/register.js", "../../trackers/index.js"]);
  });
});
