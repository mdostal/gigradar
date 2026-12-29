// oauth-session-capture-v2 epic, portunus-session-backend story. Portunus
// as an OWNER-SELECTABLE alternative to the local AES-256-GCM vault
// (src/lib/security/vault.ts) for storing captured browser sessions —
// never a forced migration, and gracefully absent (not broken) for OSS
// users without Portunus installed. See CLAUDE.md's core/user-layer
// boundary: this module never assumes Portunus exists.
//
// LIVE-CONFIRMED CLI SHAPE (portunus 0.19.0, 2026-08-15) — do not assume,
// re-check `portunus session store/load --help` against a newer install if
// this ever looks wrong:
//   `portunus session store <site> <account> --ttl-seconds <n> --stdin`
//     reads the JSON value from stdin (never inline/argv), prints a
//     one-line human confirmation to stdout, exits 0 on success.
//   `portunus session load <site> <account>`
//     writes a 0600 tempfile and prints ONLY its path to stdout. The
//     tempfile's content is NOT the raw stored value — it's an envelope:
//     `{ schema: "portunus.session.v1", namespace: {...}, ttl: {...},
//     rotation: {...}, session: <the value passed to store> }`. Exits 1
//     (stderr `portunus: unknown secret: session:<site>:<account>`) if
//     nothing is stored for that site/account.
//
// STDIN/TEMPFILE ONLY, NEVER ARGV. The session JSON never appears as a
// command-line argument (visible in `ps`/shell history) in either
// direction: writeSessionViaPortunus() pipes it via stdin,
// readSessionViaPortunus() reads Portunus's own 0600 tempfile and deletes
// it immediately after — Portunus hands back a path (not the value)
// specifically so the caller controls the tempfile's lifetime; leaving it
// on disk after use would reintroduce the exposure Portunus's own design
// avoids.
//
// NEVER A SILENT FALLBACK. A Portunus write/read failure is a real,
// surfaced error — this module never falls back to the local vault on
// failure. Callers that want "try Portunus, fall back to local" must
// implement that explicitly; this module doesn't hide the distinction.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { isStorageStateShape, type StorageState } from "./browser-session.js";
import { activeProfileId, assertValidProfileId, DEFAULT_PROFILE_ID } from "../store/profile-context.js";
import type { SourceConfig } from "../types.js";

const MODULE_PREFIX = "gigradar session-backend";

/** The Portunus "account" the owner's profile stores every captured session under; other search profiles use portunusAccountFor(). Within one profile `site` (== sourceId) alone identifies a session. MUST stay identical between writeSessionViaPortunus() and readSessionViaPortunus() callers — a mismatch here would silently make a captured session unreadable. */
export const PORTUNUS_SESSION_ACCOUNT = "gigradar";

/**
 * The Portunus account a search profile's (#660) sessions and OAuth tokens
 * are stored under. The owner's profile keeps PORTUNUS_SESSION_ACCOUNT, so
 * single-profile installs read the entries they already have; every other
 * profile gets its own account, so two people signed in to the same source
 * never read or overwrite each other's sign-in.
 */
export function portunusAccountFor(profileId: string = activeProfileId()): string {
  if (profileId === DEFAULT_PROFILE_ID) return PORTUNUS_SESSION_ACCOUNT;
  return `${PORTUNUS_SESSION_ACCOUNT}-profile-${assertValidProfileId(profileId)}`;
}

/**
 * The Pantheon `project` tag a search profile's browser sessions are filed
 * under: `gigradar` for the owner (unchanged), `gigradar-profile-<id>` for
 * everyone else. A separate tag value rather than an extra tag, so the
 * owner's selector can never match another person's entry.
 */
export function pantheonProjectTagFor(profileId: string = activeProfileId()): string {
  if (profileId === DEFAULT_PROFILE_ID) return "gigradar";
  return `gigradar-profile-${assertValidProfileId(profileId)}`;
}

/**
 * Removes every Portunus entry (browser sessions and OAuth tokens) stored
 * under a search profile's own account, for removing that profile. Never
 * touches the owner's account. Synchronous because profile removal is.
 * Portunus not installed means nothing was ever stored there: returns [].
 * Any other failure throws, so the caller can stop before deleting the rest
 * and the owner can retry.
 */
export function removePortunusEntriesForProfile(profileId: string): string[] {
  if (profileId === DEFAULT_PROFILE_ID) throw new Error(`${MODULE_PREFIX}: the owner's Portunus entries are never removed with a profile`);
  const account = portunusAccountFor(profileId);
  const list = spawnSync("portunus", ["session", "list", "--json"], { encoding: "utf8", timeout: 10_000 });
  if ((list.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return [];
  if (list.error || list.status !== 0) {
    throw new Error(`${MODULE_PREFIX}: could not list Portunus sessions to remove profile "${profileId}" (exit ${list.status ?? "none"})`);
  }
  let entries: unknown;
  try {
    entries = JSON.parse(list.stdout);
  } catch {
    throw new Error(`${MODULE_PREFIX}: portunus session list returned output that is not JSON`);
  }
  if (!Array.isArray(entries)) throw new Error(`${MODULE_PREFIX}: portunus session list returned an unexpected shape`);
  const sites = entries
    .map((e) => (e as { namespace?: { site?: unknown; account?: unknown } } | null)?.namespace)
    .filter((n): n is { site: string; account: string } => typeof n?.site === "string" && n.account === account)
    .map((n) => n.site);
  for (const site of sites) {
    const removed = spawnSync("portunus", ["session", "remove", site, account], { stdio: "ignore", timeout: 10_000 });
    if (removed.error || removed.status !== 0) {
      throw new Error(`${MODULE_PREFIX}: portunus session remove for "${site}"/"${account}" failed (exit ${removed.status ?? "none"})`);
    }
  }
  return sites;
}

/** How long Portunus retains a captured session before treating it as expired — independent of the target site's own cookie expiry. Re-captured (overwritten) on every new Capture Login run, same as the local vault's overwrite-on-recapture behavior. */
export const PORTUNUS_SESSION_TTL_SECONDS = 60 * 60 * 24 * 90; // 90 days

export type SessionBackendId = "local" | "portunus" | "pantheon";

export interface SessionBackend {
  read(): Promise<StorageState>;
  write(value: StorageState): Promise<void>;
}

let cachedAvailability: Promise<boolean> | undefined;

/**
 * How long a `portunus --version` check is allowed to run before it's
 * treated as unavailable. Real, live-reproduced incident (2026-09-05,
 * v0.35.0 release verification): the packaged app's own `portunus
 * --version` spawn hung indefinitely (confirmed via `sample` -- 0% CPU,
 * blocked in `kevent`, no children) even though the same binary run
 * directly from a terminal returned instantly. Because the result below
 * is cached forever per-process, one hang like this permanently wedged
 * every future `/config` render for the rest of that process's life --
 * a real, user-facing "the app is frozen" symptom with no way to recover
 * short of a full relaunch. Exported so tests can pass a shorter value.
 */
export const PORTUNUS_AVAILABILITY_TIMEOUT_MS = 5000;

/**
 * A real, live `portunus --version` child-process check — never assumed.
 * Cached per-process (subsequent calls reuse the first check's result)
 * since this may be called on every `/config` render; a process restart
 * (or a fresh Next.js dev HMR re-evaluation of this module) re-checks.
 * Bounded by `PORTUNUS_AVAILABILITY_TIMEOUT_MS` -- a hung or pathologically
 * slow `portunus` binary resolves to "unavailable" (the same safe,
 * documented outcome as ENOENT) rather than hanging this check, and
 * every render that awaits it, forever.
 */
export function isPortunusAvailable(): Promise<boolean> {
  if (!cachedAvailability) {
    cachedAvailability = new Promise<boolean>((resolve) => {
      const child = spawn("portunus", ["--version"], { stdio: "ignore" });
      let settled = false;
      const settle = (result: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        settle(false);
      }, PORTUNUS_AVAILABILITY_TIMEOUT_MS);
      child.on("error", () => settle(false)); // e.g. ENOENT -- not installed
      child.on("exit", (code) => settle(code === 0));
    });
  }
  return cachedAvailability;
}

/** Drops the cached answer, so the next isPortunusAvailable() checks again (Settings → Plugins' "Check again", PANT-3931). */
export function forgetPortunusAvailability(): void {
  cachedAvailability = undefined;
}

/** Resolves `cfg.settings.sessionBackend` — `"local"` (the default, when absent) or a configured vault. Throws for any other value rather than silently treating an unrecognized setting as "local". */
export function sessionBackendFrom(cfg: SourceConfig): SessionBackendId {
  const value = cfg.settings?.sessionBackend;
  if (value === undefined) return "local";
  if (value === "local" || value === "portunus" || value === "pantheon") return value;
  throw new Error(
    `${MODULE_PREFIX}: source "${cfg.id}" has an unrecognized settings.sessionBackend (expected "local", "portunus", or "pantheon").`,
  );
}

/**
 * Shells out to `portunus session store <site> <account> --ttl-seconds <n>
 * --stdin`, piping `value` (JSON.stringify'd) via stdin — never a temp
 * file, never a command-line argument. Throws a sanitized error on any non-zero exit or spawn failure.
 *
 * Generalized (email-digest-ingestion epic, oauth2-generic-mechanism
 * story) from a storageState-only function to any JSON-serializable `T` —
 * the stdin/tempfile/error-surfacing plumbing itself doesn't care what
 * shape it's moving, only the two typed wrappers below do.
 */
export async function writeSecretViaPortunus<T>(
  site: string,
  account: string,
  value: T,
  ttlSeconds: number,
): Promise<void> {
  const payload = JSON.stringify(value);

  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      "portunus",
      ["session", "store", site, account, "--ttl-seconds", String(ttlSeconds), "--stdin"],
      { stdio: ["pipe", "ignore", "ignore"] },
    );

    child.on("error", () => {
      reject(new Error(`${MODULE_PREFIX}: failed to spawn portunus for "${site}"/"${account}"`));
    });
    child.on("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `${MODULE_PREFIX}: portunus session store for "${site}"/"${account}" failed (exit ${code})`,
          ),
        );
      }
    });

    child.stdin.on("error", () => reject(new Error(`${MODULE_PREFIX}: could not write to portunus stdin.`)));
    child.stdin.end(payload);
  });
}

/**
 * Shells out to `portunus session load <site> <account>`, reads the 0600
 * tempfile path it prints on success, parses the envelope Portunus wraps
 * the stored value in, validates the `.session` field against
 * caller-supplied `validate` (a type guard — `isStorageStateShape()` for
 * the session wrapper below, `isOAuthTokenSetShape()` for oauth2.ts), and
 * DELETES the tempfile immediately after reading regardless of outcome.
 *
 * Throws a specific error naming `site`/`account` on: a spawn failure, a
 * non-zero exit (e.g. nothing stored for that site/account — recognized by its exact error line), an unexpected envelope
 * shape, or a `.session` payload that doesn't pass `validate`. `shapeLabel`
 * (e.g. "storageState", "OAuth token set") names the expected shape in
 * that last error message only — never logged, never part of any other
 * error path.
 *
 * Generalized from `readSessionViaPortunus()` — see `writeSecretViaPortunus()`'s
 * doc comment for why.
 */
export async function readSecretViaPortunus<T>(
  site: string,
  account: string,
  validate: (value: unknown) => value is T,
  shapeLabel: string,
): Promise<T> {
  return (await readPortunusEnvelope(site, account, validate, shapeLabel)).session;
}

async function readPortunusEnvelope<T>(
  site: string,
  account: string,
  validate: (value: unknown) => value is T,
  shapeLabel: string,
): Promise<{ session: T; vaultExpiry: number | null }> {
  const tempFilePath = await new Promise<string>((resolve, reject) => {
    const child = spawn("portunus", ["session", "load", site, account], { stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", () => {
      reject(new Error(`${MODULE_PREFIX}: failed to spawn portunus for "${site}"/"${account}"`));
    });
    child.on("exit", (code) => {
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        const missing = `unknown secret: session:${site}:${account}`;
        const reason = stderr.trim() === `portunus: ${missing}` ? `: ${missing}` : "";
        reject(new Error(`${MODULE_PREFIX}: portunus session load for "${site}"/"${account}" failed (exit ${code})${reason}`));
      }
    });
  });

  try {
    let raw: string;
    try {
      raw = fs.readFileSync(tempFilePath, "utf8");
    } catch {
      throw new Error(`${MODULE_PREFIX}: could not read the Portunus session tempfile.`);
    }

    let envelope: unknown;
    try {
      envelope = JSON.parse(raw);
    } catch {
      throw new Error(`${MODULE_PREFIX}: portunus session load for "${site}"/"${account}" returned a tempfile that is not valid JSON.`);
    }

    if (
      typeof envelope !== "object" ||
      envelope === null ||
      (envelope as Record<string, unknown>).schema !== "portunus.session.v1" ||
      typeof (envelope as Record<string, unknown>).session !== "object" ||
      (envelope as Record<string, unknown>).session === null
    ) {
      throw new Error(
        `${MODULE_PREFIX}: portunus session load for "${site}"/"${account}" returned an unexpected envelope shape (expected schema "portunus.session.v1").`,
      );
    }

    const session = (envelope as Record<string, unknown>).session;
    if (!validate(session)) {
      throw new Error(
        `${MODULE_PREFIX}: portunus session load for "${site}"/"${account}" returned a payload that does not match the expected ${shapeLabel} shape.`,
      );
    }

    const ttl = (envelope as Record<string, unknown>).ttl;
    const expiresAt = typeof ttl === "object" && ttl !== null ? (ttl as Record<string, unknown>).expires_at : undefined;
    const vaultExpiry = typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN;
    return { session, vaultExpiry: Number.isFinite(vaultExpiry) ? vaultExpiry : null };
  } finally {
    try {
      fs.unlinkSync(tempFilePath);
    } catch {
      // already gone -- nothing more to clean up.
    }
  }
}

/** Thin wrapper over `writeSecretViaPortunus()` for the storageState shape — see that function's doc comment. */
export async function writeSessionViaPortunus(
  site: string,
  account: string,
  storageState: StorageState,
  ttlSeconds: number,
): Promise<void> {
  return writeSecretViaPortunus(site, account, storageState, ttlSeconds);
}

/** Thin wrapper over `readSecretViaPortunus()` for the storageState shape — see that function's doc comment. */
export async function readSessionViaPortunus(site: string, account: string): Promise<StorageState> {
  return readSecretViaPortunus(site, account, isStorageStateShape, "storageState");
}


/** Read the browser state and the retention deadline from the same Portunus envelope. */
export function readSessionWithExpiryViaPortunus(site: string, account: string) {
  return readPortunusEnvelope(site, account, isStorageStateShape, "storageState");
}
