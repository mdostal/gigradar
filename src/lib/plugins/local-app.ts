/**
 * Finds a partner that runs on this computer (PANT-4914): its entry in the
 * per-user list of running apps (vendor/local-names, Vulcan's contract), or
 * its program on the PATH.
 */
import fs from "node:fs";
import path from "node:path";
import { liveEntry } from "../../../vendor/local-names/registry.mjs";

export interface LocalApp {
  url: string;
  version: string | null;
}

export function runningApp(name: string): LocalApp | null {
  try {
    const entry = liveEntry(name) as { url: string; version?: unknown } | null;
    return entry ? { url: entry.url, version: typeof entry.version === "string" ? entry.version : null } : null;
  } catch {
    return null;
  }
}

/** Whether one of `programs` is on the PATH. It is not run. */
export function programPresent(programs: string[], env: Record<string, string | undefined> = process.env): boolean {
  const dirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const names = process.platform === "win32" ? programs.map((p) => `${p}.exe`) : programs;
  return dirs.some((dir) => names.some((name) => {
    try {
      return fs.statSync(path.join(dir, name)).isFile();
    } catch {
      return false;
    }
  }));
}
