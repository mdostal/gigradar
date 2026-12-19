// How gigradar starts its own Mnemosyne instance (gigradar#400): one home
// under gigradar's data directory, its own collection prefix and a port of
// its own, so personal memory never lands in a shared instance (Pantheon's
// on :8477, the Multica frontend on :3000).
//
// Plain ES module with no dependencies. scripts/memory-instance.ts runs it.
import path from "node:path";

import { DEFAULT_RESERVED_PORTS } from "./index.mjs";

export const DEFAULT_INSTANCE_PORT = 8488;
export const DEFAULT_INSTANCE_PREFIX = "gigradar_";
export const DEFAULT_INSTANCE_HOST = "127.0.0.1";
const PREFIX_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

/**
 * The command line for a dedicated instance. `port` 0 lets the OS pick one;
 * memory-http finds it again in `<home>/instance.json`. A reserved port is
 * refused here, before anything starts.
 */
export function instanceCommand({
  dataDir,
  home,
  port = DEFAULT_INSTANCE_PORT,
  host = DEFAULT_INSTANCE_HOST,
  collectionPrefix = DEFAULT_INSTANCE_PREFIX,
  reservedPorts = DEFAULT_RESERVED_PORTS,
  bin = "mnemosyne",
} = {}) {
  if (!home && !dataDir) throw new Error("memory instance: a data directory or a home is required");
  const resolvedHome = path.resolve(dataDir ?? process.cwd(), home ?? "mnemosyne");
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`memory instance: port must be 0 to 65535, got ${port}`);
  if (reservedPorts.includes(port)) {
    throw new Error(`memory instance: port ${port} is reserved for a shared service; pick another (default ${DEFAULT_INSTANCE_PORT}) or 0`);
  }
  if (!PREFIX_RE.test(collectionPrefix)) {
    throw new Error("memory instance: the collection prefix must start with a letter, then letters, digits, '-' or '_'");
  }
  return {
    command: bin,
    args: ["--home", resolvedHome, "--host", host, "--port", String(port), "--collection-prefix", collectionPrefix],
    home: resolvedHome,
    port,
    collectionPrefix,
  };
}
