// The storage environment of a supervised install (#534). On a systemd
// install (docs/linux-supervision.md) the dashboard, scheduler and MCP server
// are started by deploy/systemd/run.sh, which exports
// /pantheon/state/gigradar/service.env first: XDG_DATA_HOME, XDG_CONFIG_HOME
// and GIGRADAR_DB_PATH come from there, and getDefaultDataDir() / getDb()
// resolve against them. A CLI started by hand (`npm run sources:import`)
// skips run.sh, so the same getDefaultDataDir() fell back to
// ~/.local/share/gigradar and imported into the wrong store.
//
// applyInstallEnv() reads that same file into process.env so a CLI resolves
// the data directory exactly as the services do. A variable already set in
// the environment wins, as with .env (config/load.ts). Only the storage
// variables are taken: the file also sets PATH, ports and service flags that
// a one-off CLI must not inherit.
import fs from "node:fs";
import dotenv from "dotenv";

/** The env file deploy/systemd/run.sh sources before starting a service. */
export const DEFAULT_INSTALL_ENV_PATH = "/pantheon/state/gigradar/service.env";

/** The variables that decide where config, data, the database and the vault key live. */
export const STORAGE_ENV_KEYS = ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "GIGRADAR_DB_PATH"] as const;

/** `GIGRADAR_SERVICE_ENV` when set, else the systemd install's file. */
export function installEnvPath(env: Record<string, string | undefined> = process.env): string {
  return env.GIGRADAR_SERVICE_ENV?.trim() || DEFAULT_INSTALL_ENV_PATH;
}

/**
 * Copies the storage variables from the install's env file into `env`,
 * never overriding one already set. A missing or unreadable file is not an
 * error (a desktop or dev checkout has none). Returns the keys it set.
 */
export function applyInstallEnv(env: Record<string, string | undefined> = process.env, filePath = installEnvPath(env)): string[] {
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const parsed = dotenv.parse(text.replace(/^\s*export\s+/gm, ""));
  const applied: string[] = [];
  for (const key of STORAGE_ENV_KEYS) {
    const value = parsed[key]?.trim();
    if (!value || env[key]?.trim()) continue;
    env[key] = value;
    applied.push(key);
  }
  return applied;
}
