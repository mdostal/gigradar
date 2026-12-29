// Which search profile (#660) the current code runs for. A search profile
// is one person's job search; each keeps its own data directory (config,
// .env, sessions, resumes, the SQLite store), so everything that resolves a
// path through getDefaultDataDir() is scoped to the active profile without
// knowing profiles exist. The default profile is the install's own and uses
// the install's data directory unchanged.
//
// Resolution order: an explicit runInProfile() scope (AsyncLocalStorage),
// then the GIGRADAR_PROFILE env var (a CLI or MCP process started for one
// profile), then the process selection (the dashboard's switcher), then the
// default profile.
import { AsyncLocalStorage } from "node:async_hooks";

/** The install's own profile: its data stays in the install's data directory. */
export const DEFAULT_PROFILE_ID = "owner";

/** Lowercase letters, digits and dashes; starts with a letter or digit. Becomes a directory name. */
const PROFILE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

const scope = new AsyncLocalStorage<string>();
// globalThis, not module state: Next.js may load this module more than once in one server process.
const SELECTED = Symbol.for("gigradar.selectedProfile");
type Holder = { [SELECTED]?: string };

export function isValidProfileId(id: string): boolean {
  return PROFILE_ID.test(id);
}

export function assertValidProfileId(id: string): string {
  if (!isValidProfileId(id)) {
    throw new Error(`search profile id "${id}" is not valid: use 1-40 lowercase letters, digits or dashes`);
  }
  return id;
}

/** The profile the current call runs for. */
export function activeProfileId(): string {
  const scoped = scope.getStore();
  if (scoped) return scoped;
  const env = process.env.GIGRADAR_PROFILE?.trim();
  if (env) return assertValidProfileId(env);
  return (globalThis as Holder)[SELECTED] ?? DEFAULT_PROFILE_ID;
}

export function isDefaultProfileActive(): boolean {
  return activeProfileId() === DEFAULT_PROFILE_ID;
}

/** Runs `fn` (and everything it awaits) for `profileId`. */
export function runInProfile<T>(profileId: string, fn: () => T): T {
  return scope.run(assertValidProfileId(profileId), fn);
}

/**
 * Runs `fn` for the profile active now, so a later dashboard switch does not
 * move work already under way (a scan, a draft, a submission) to another profile.
 */
export function pinProfile<T>(fn: () => T): T {
  return runInProfile(activeProfileId(), fn);
}

/**
 * Sets the profile for this whole process outside any runInProfile() scope.
 * Only the dashboard's switcher calls this; the MCP server and the scheduler
 * never do, so they default to the owner's profile.
 */
export function setProcessProfile(profileId: string): void {
  (globalThis as Holder)[SELECTED] = assertValidProfileId(profileId);
}

/**
 * Sets the profile for the rest of the calling async function and
 * everything it awaits, without wrapping it in a callback. Only the
 * dashboard's server actions call this, first thing, so an action runs for
 * the profile its page was rendered for (src/app/profile-binding.ts) even
 * when the switcher moves on while it runs. Call it after an await (the
 * binding awaits renderedProfile() first): then it never reaches the
 * caller, while before the first await it would change the caller's too.
 */
export function enterProfile(profileId: string): void {
  scope.enterWith(assertValidProfileId(profileId));
}
