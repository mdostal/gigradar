#!/usr/bin/env node
// `gigradar` CLI dispatcher. Currently routes `gigradar export ...`.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [subcommand, ...rest] = process.argv.slice(2);

if (subcommand === "export") {
  const tsxBin = path.join(root, "node_modules", ".bin", "tsx");
  const script = path.join(root, "src", "lib", "sosia", "export-cli.ts");
  const res = spawnSync(tsxBin, [script, ...rest], {
    stdio: "inherit",
    env: {
      ...process.env,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, "--experimental-sqlite"].filter(Boolean).join(" "),
    },
  });
  process.exit(res.status ?? 1);
}

process.stderr.write("Usage: gigradar export --for-sosia DIR [--dry-run]\n");
process.exit(subcommand === "--help" || subcommand === "-h" ? 0 : 2);
