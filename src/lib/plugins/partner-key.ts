/**
 * A partner's key (PANT-4914): the value lives in the profile's encrypted
 * .env, config holds an "env:VAR" reference. Read at call time for the check
 * and never returned to a page, logged or put in a message.
 */
import { readEnvVar, setEnvVar } from "../config/env-store.js";
import { isDefaultProfileActive } from "../store/profile-context.js";

/** The variable that holds the key: the one `token` names, else the manifest's own. */
export function keyVariable(token: unknown, keyEnv: string): string {
  return (typeof token === "string" ? /^env:([A-Za-z_][A-Za-z0-9_]*)$/.exec(token)?.[1] : undefined) ?? keyEnv;
}

/** The key, or undefined. A second profile never sees the process environment, which is the default profile's. */
export function readPartnerKey(variable: string): string | undefined {
  return readEnvVar(variable)?.trim() || (isDefaultProfileActive() ? process.env[variable]?.trim() : undefined) || undefined;
}

/** Why `value` cannot be a key, or null. Quotes, spaces and # would not survive the .env file. */
export function keyProblem(value: string): string | null {
  if (!value) return "Paste the key first.";
  if (value.length > 4096 || !/^[\x21-\x7e]+$/.test(value) || /["'`#\\$]/.test(value)) {
    return "That does not look like a key. Copy it again, without quotes or spaces.";
  }
  return null;
}

export const savePartnerKey = setEnvVar;

/**
 * Forgets the saved key. loadConfig() copies .env values into this process,
 * so that copy goes too; a different value set by the shell is left alone.
 */
export function forgetPartnerKey(variable: string): ReturnType<typeof setEnvVar> {
  const old = readEnvVar(variable);
  const cleared = setEnvVar(variable, "");
  if (cleared.ok && old && isDefaultProfileActive() && process.env[variable] === old) delete process.env[variable];
  return cleared;
}
