// Who may use GigRadar at its tailnet name (PANT-4812).
//
// GigRadar takes part in tailnet names as an `identity` app (mdostal/vulcan
// docs/local-names.md, section 9): the front door lets a tailnet person
// through, signs who it is with `X-Local-Names-Proof`, and the app decides
// what that person may do. GigRadar has no accounts: it holds one person's
// data. So it acts only for that person and refuses every other login, also
// one the front door's allow list lets in.
//
// That person is, in order:
//   1. `GIGRADAR_TAILNET_OWNER` (environment, then the data directory's .env),
//      a Tailscale login, for an owner who wants to say it outright. It is
//      read at start. A value that is not one login lets nobody in;
//   2. the login that signed in GigRadar's own tailnet device, as the front
//      door reports it. A device signed in with a tagged key has no person,
//      so then nobody gets in until (1) is set.
import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { control } from "../vendor/local-names/control.mjs";

/** How GigRadar knows its user at the tailnet name. */
export const TAILNET_MODE = "identity";
/** How long the front door's answer about the device's owner is used. */
const OWNER_TTL_MS = 5000;

/** @param {unknown} value @returns {string | null} */
function login(value) {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return text && !/[\s,]/.test(text) ? text : null;
}

/**
 * The owner the person set: their login, `null` when the setting is there but
 * is not one login (then nobody gets in), or `undefined` when it is not set.
 * An empty value counts as not set.
 * @param {Record<string, string | undefined>} env @param {string} dataDir
 */
export function setOwner(env, dataDir) {
  let value = env.GIGRADAR_TAILNET_OWNER;
  if (!value?.trim()) {
    try {
      value = parseEnv(fs.readFileSync(path.join(dataDir, ".env"), "utf8")).GIGRADAR_TAILNET_OWNER;
    } catch {
      value = undefined;
    }
  }
  return value?.trim() ? login(value) : undefined;
}

/**
 * The login that signed in this app's tailnet device, or null.
 * @param {string} dir the local-names folder @param {string} name the app's local name
 */
export async function deviceOwner(dir, name) {
  const state = await control("tailnet", dir).catch(() => null);
  const apps = state?.tailnet?.apps;
  const app = Array.isArray(apps) ? apps.find((a) => a?.name === name) : null;
  return login(app?.owner);
}

/**
 * A check `(user) => Promise<boolean>`: true only for the person whose data
 * this GigRadar holds. `user` is `req.tailnetUser`, set by the helper only
 * when the front door's proof was right.
 * @param {{ env: Record<string, string | undefined>, dataDir: string, dir: () => string, name: () => string | null, now?: () => number }} options
 */
export function ownerCheck({ env, dataDir, dir, name, now = Date.now }) {
  const fixed = setOwner(env, dataDir);
  /** @type {{ key: string, until: number, owner: Promise<string | null> } | null} */
  let cached = null;
  return async (/** @type {{ login?: unknown } | undefined} */ user) => {
    const who = login(user?.login);
    if (!who) return false;
    if (fixed !== undefined) return fixed !== null && who === fixed;
    const app = name();
    if (!app || !dir()) return false;
    const key = `${dir()}\n${app}`;
    if (!cached || cached.key !== key || cached.until <= now()) {
      cached = { key, until: now() + OWNER_TTL_MS, owner: deviceOwner(dir(), app) };
    }
    return who === (await cached.owner);
  };
}

/** The answer to a tailnet person who is not this GigRadar's owner. */
export const NOT_OWNER = "This GigRadar holds another person's data. Only its owner can open it here.\n";
