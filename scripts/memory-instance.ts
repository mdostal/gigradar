// npm run memory:start -- [--port 8488] [--home <dir>] [--prefix gigradar_] [--bin <path to mnemosyne>]
// Runs gigradar's own Mnemosyne instance in the foreground: home
// <data dir>/mnemosyne, collection prefix gigradar_, port 8488 (never 3000
// or 8477, the shared ones). Point memory-http at it with
// `"settings": { "home": "mnemosyne" }`; it reads the bound port from
// <home>/instance.json. Ctrl-C stops it, and gigradar falls back to its
// local store until it is started again.
//
// Tokens are read by Mnemosyne itself from MNEMOSYNE_API_TOKEN and
// MNEMOSYNE_ADMIN_TOKEN in this environment; nothing here prints them.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { parseArgs } from "node:util";

import { DEFAULT_INSTANCE_PORT, DEFAULT_INSTANCE_PREFIX, instanceCommand } from "../plugins/memory-http/instance.mjs";
import { getDefaultDataDir } from "../src/lib/store/path.js";

const { values } = parseArgs({
  options: {
    port: { type: "string" },
    host: { type: "string" },
    home: { type: "string" },
    prefix: { type: "string" },
    bin: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help) {
  console.log(
    `Usage: npm run memory:start -- [--port ${DEFAULT_INSTANCE_PORT}|0] [--host 127.0.0.1] [--home <dir>] [--prefix ${DEFAULT_INSTANCE_PREFIX}] [--bin <mnemosyne>]`,
  );
} else {
  const dataDir = getDefaultDataDir();
  const portText = values.port ?? process.env.GIGRADAR_MEMORY_PORT;
  let planned: ReturnType<typeof instanceCommand>;
  try {
    planned = instanceCommand({
      dataDir,
      home: values.home,
      host: values.host,
      port: portText === undefined ? undefined : Number(portText),
      collectionPrefix: values.prefix,
      bin: values.bin ?? process.env.MNEMOSYNE_BIN,
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  const { command, args, home, port, collectionPrefix } = planned;
  fs.mkdirSync(home, { recursive: true });
  console.error(`gigradar memory: starting Mnemosyne, home ${home}, port ${port === 0 ? "(OS picks)" : port}, collection prefix ${collectionPrefix}`);
  const child = spawn(command, args, { stdio: "inherit", env: process.env });
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
  child.on("error", (error) => {
    console.error(`gigradar memory: could not start ${command}: ${error.message}. Install Mnemosyne or pass --bin.`);
    process.exitCode = 1;
  });
  child.on("exit", (code, signal) => {
    process.exitCode = code ?? (signal ? 0 : 1);
  });
}
