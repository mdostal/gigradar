// Where the gig database lives on disk. Deliberately OUTSIDE the repo tree —
// see docs/ARCHITECTURE.md: user data never lands inside src/lib or any path
// that could get committed. XDG-style so it also respects the user's own
// override on Linux (and anyone who sets XDG_DATA_HOME on macOS).
import os from "node:os";
import path from "node:path";
import { activeProfileId, assertValidProfileId, DEFAULT_PROFILE_ID } from "./profile-context.js";

const APP_DIR_NAME = "gigradar";
const DB_FILE_NAME = "gigs.db";
const PROFILES_DIR_NAME = "profiles";

/**
 * The install's data directory: the default profile's data, and the
 * profiles registry and other profiles' directories under it.
 * Resolution order:
 *  1. `XDG_DATA_HOME` (the XDG Base Directory spec — respected on any OS if set).
 *  2. Platform fallback: `~/.local/share/gigradar` on macOS/Linux/other POSIX,
 *     `%LOCALAPPDATA%\gigradar` (or `~/AppData/Local/gigradar`) on Windows.
 * Never `./data` or any path inside the repo — a Next.js dev server and a
 * cron/CLI process both need a stable, non-repo location to share.
 */
export function getInstallDataDir(): string {
  const xdgDataHome = process.env.XDG_DATA_HOME?.trim();
  if (xdgDataHome) return path.join(xdgDataHome, APP_DIR_NAME);

  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), "AppData", "Local");
    return path.join(base, APP_DIR_NAME);
  }

  return path.join(os.homedir(), ".local", "share", APP_DIR_NAME);
}

/** Where search profile `profileId` keeps its data (#660). The default profile uses the install's directory. */
export function profileDataDir(profileId: string): string {
  if (profileId === DEFAULT_PROFILE_ID) return getInstallDataDir();
  return path.join(getInstallDataDir(), PROFILES_DIR_NAME, assertValidProfileId(profileId));
}

/**
 * The data directory of the active search profile (see profile-context.ts):
 * config.json, .env, sessions, resumes and the store. For an install with
 * one profile this is getInstallDataDir(), as before profiles existed.
 */
export function getDefaultDataDir(): string {
  return profileDataDir(activeProfileId());
}

/** Full path to the gig database file (does not imply it exists yet). */
export function getDefaultDbPath(): string {
  return path.join(getDefaultDataDir(), DB_FILE_NAME);
}

/** Where search profile `profileId`'s database lives. */
export function profileDbPath(profileId: string): string {
  return path.join(profileDataDir(profileId), DB_FILE_NAME);
}
