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
// the data directory exactly as the services do. The storage variables are
// one set: if the caller exported any of them, it chose its own store and
// nothing comes from the file (taking GIGRADAR_DB_PATH alone would write
// into the install's database while config and the vault key come from the
// caller's store). Only the storage variables are taken: the file also sets
// PATH, ports and service flags that a one-off CLI must not inherit. The
// file is a shell file but is not run: if a storage value is not an
// absolute path (`$STATE/xdg-data`, `~/data`), none is taken rather than
// one taken literally.
import fs from "node:fs";
import path from "node:path";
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
 * unless any of them is already set there. A missing or unreadable file is
 * not an error (a desktop or dev checkout has none), and neither is a
 * storage value that is not an absolute path: then nothing is taken.
 * Returns the keys it set.
 */
export function applyInstallEnv(env: Record<string, string | undefined> = process.env, filePath = installEnvPath(env)): string[] {
  if (STORAGE_ENV_KEYS.some((key) => env[key]?.trim())) return [];
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const parsed = dotenv.parse(text.replace(/^\s*export\s+/gm, ""));
  const values = STORAGE_ENV_KEYS.flatMap((key) => {
    const value = parsed[key]?.trim();
    return value ? [[key, value] as const] : [];
  });
  // All or nothing, for the same reason as above.
  if (values.some(([, value]) => !path.isAbsolute(value))) return [];
  for (const [key, value] of values) env[key] = value;
  return values.map(([key]) => key);
}
