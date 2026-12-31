/**
 * Finds a partner that runs on this computer (PANT-4914): its entry in the
 * per-user list of running apps (vendor/local-names, Vulcan's contract), or
 * its program on the PATH.
 */
import fs from "node:fs";
import path from "node:path";
import { listLive, liveEntry } from "../../../vendor/local-names/registry.mjs";

export interface LocalApp {
  url: string;
  version: string | null;
  /** Who it is, also after a restart on another port. */
  id?: string;
  name?: string;
  /** Where it takes a request to connect (Vulcan's docs/connections.md), or null when it takes none. */
  connect?: string | null;
}

interface Entry { url: string; id: string; name: string; version?: unknown; connect?: unknown }

function localApp({ url, id, name, version, connect }: Entry): LocalApp {
  return {
    url, id, name,
    version: typeof version === "string" ? version : null,
    connect: typeof connect === "string" && /^(\/[\w-]+)+$/.test(connect) ? connect : null,
  };
}

export function runningApp(name: string): LocalApp | null {
  try {
    const entry = liveEntry(name) as Entry | null;
    return entry ? localApp(entry) : null;
  } catch {
    return null;
  }
}

/** The name in `http://<name>.localhost`, with or without the front door's port, else null. */
export function localNameOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === "http:" ? /^([a-z0-9][a-z0-9-]*)\.localhost$/.exec(u.hostname)?.[1] ?? null : null;
  } catch {
    return null;
  }
}

/**
 * An `http://<name>.localhost` address as the app's direct one. Many systems
 * cannot look such a name up outside a browser, and the front door may be off.
 * Null when no running app holds the name; any other address stays as it is.
 */
export function directUrl(url: string, running: (name: string) => LocalApp | null = runningApp): string | null {
  const name = localNameOf(url);
  if (!name) return url;
  const app = running(name);
  if (!app) return null;
  const { pathname, search } = new URL(url);
  return `${app.url.replace(/\/+$/, "")}${pathname === "/" ? "" : pathname}${search}`;
}

/** The running app with this id, whatever name it got this time. */
export async function runningAppById(id: string): Promise<LocalApp | null> {
  try {
    const entry = ((await listLive()) as Entry[]).find((e) => e.id === id);
    return entry ? localApp(entry) : null;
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
