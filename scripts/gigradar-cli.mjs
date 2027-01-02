#!/usr/bin/env node
// `gigradar` CLI dispatcher.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [subcommand, ...rest] = process.argv.slice(2);

if (subcommand === "demo") {
  const { runDemo } = await import("../server/demo.mjs");
  try {
    await runDemo(rest);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
} else if (subcommand === "export") {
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
} else {
  process.stderr.write("Usage: gigradar demo [--no-open]\n       gigradar export --for-sosia DIR [--dry-run]\n");
  process.exit(subcommand === "--help" || subcommand === "-h" ? 0 : 2);
}
