// Which config fields hold secrets, and the write-side guard that keeps raw
// secret values out of config.json (PANT-1558).
//
// config.json stores only "env:VAR_NAME" references for secrets. The read
// side (src/mcp/tools/config.ts's redactSecrets()) masks a raw value that
// got in by hand; this module is the write side: saveConfig() refuses to
// write a NEW raw value into a secret-shaped field, so neither a thread,
// the dashboard nor a script can paste a key into the file.
//
// A rejection names the field path only, never the value.

export const PORTUNUS_REF = /^portunus:([A-Za-z0-9_][A-Za-z0-9_.-]{0,127})$/;

// Never substitute a secret into free text, a URL, a file path or a prompt.
export function credentialSetting(key: string): boolean {
  return /^(?:apiKey|token|accessToken|refreshToken|authToken|secret|clientSecret|password|imapPassword|cookie|sessionCookie)$/i.test(key);
}

/** A key whose string value is treated as a secret. */
export const SECRET_KEY_PATTERN = /key|token|secret|password|passwd|cookie|credential|auth/i;

/**
 * Keys that match SECRET_KEY_PATTERN but hold no secret: search terms
 * (`keywords`, `redKeywords`, `searchKeywords`, …), the gig key, and
 * cookie NAMES (never values).
 */
const NON_SECRET_KEY_PATTERN = /keywords$|^gigKey$|^sessionExpiryCookieNames$/i;

/**
 * Known enum-valued settings whose names merely look secret-shaped. An
 * explicit list, not a "looks like an enum" heuristic: a pasted value like
 * "sk-live-..." would pass any such heuristic.
 */
export const NON_SECRET_ENUMS: Record<string, readonly string[]> = {
  llmCredentialKind: ["api-key", "claude-code-harness"],
  customAuth: ["browser-session"],
};

/**
 * A secrets-broker reference: "pantheon:" and a Pantheon secrets-facade tag
 * selector (`key=value` pairs joined by commas, e.g.
 * "pantheon:provider=example-board,kind=password"), the shape
 * src/lib/pantheon/secrets.ts resolves. Names a secret, never holds one.
 */
export const BROKER_REF_PATTERN = /^pantheon:[a-z][a-z0-9_-]*=[A-Za-z0-9_.@-]+(,[a-z][a-z0-9_-]*=[A-Za-z0-9_.@-]+)*$/;

/**
 * Keys that may hold a broker reference as well as an "env:" one. Only
 * fields that are stored and never resolved by loadConfig() (which resolves
 * "env:" alone): elsewhere a broker reference would silently not resolve.
 */
const BROKER_REF_KEYS = new Set(["credentialRef"]);

/** True when `value`, stored under `keyName`, would be a raw secret in config.json. */
export function isRawSecretValue(keyName: string, value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0) return false;
  if (!SECRET_KEY_PATTERN.test(keyName) || NON_SECRET_KEY_PATTERN.test(keyName)) return false;
  if (value.startsWith("env:")) return false;
  if (BROKER_REF_KEYS.has(keyName) && BROKER_REF_PATTERN.test(value)) return false;
  return !NON_SECRET_ENUMS[keyName]?.includes(value);
}

/**
 * Dotted paths (e.g. `sources.2.settings.apiKey`) of every raw secret value
 * in `doc`. Array elements inherit their parent's key, so a list of tokens
 * is checked too.
 */
export function findRawSecretPaths(doc: unknown, keyName = "", path: string[] = []): string[] {
  if (Array.isArray(doc)) return doc.flatMap((v, i) => findRawSecretPaths(v, keyName, [...path, String(i)]));
  if (typeof doc === "object" && doc !== null) {
    return Object.entries(doc).flatMap(([k, v]) => findRawSecretPaths(v, k, [...path, k]));
  }
  if (path.length === 4 && path[0] === "sources" && path[2] === "settings" &&
      credentialSetting(keyName) && typeof doc === "string" && PORTUNUS_REF.test(doc)) return [];
  return isRawSecretValue(keyName, doc) ? [path.join(".")] : [];
}

function valueAt(doc: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((node, segment) => {
    if (typeof node !== "object" || node === null) return undefined;
    return (node as Record<string, unknown>)[segment];
  }, doc);
}

/**
 * The raw secret values `edits` would add to `current`. A raw value that is
 * already on disk at the same path (pasted by hand before this guard
 * existed) is left alone, so it doesn't block unrelated edits to the same
 * section; get_config masks it and the user moves it to `.env`.
 */
export function newRawSecretPaths(edits: Record<string, unknown>, current: Record<string, unknown>): string[] {
  return findRawSecretPaths(edits).filter((path) => valueAt(current, path) !== valueAt(edits, path));
}

/** The error saveConfig() returns for a raw secret. Names paths only. */
export function rawSecretError(paths: string[]): string {
  return (
    `gigradar config: ${paths.join(", ")} must be an "env:VAR_NAME" reference, not the secret itself. ` +
    'Put the value in .env (or Portunus) as VAR_NAME=..., then save "env:VAR_NAME" here.'
  );
}
