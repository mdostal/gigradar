/**
 * Just enough semver to check a plugin against `plugins.manifest.json`'s
 * `compatible` range (PANT-3931), without a new dependency.
 *
 * Ranges: `>=`, `>`, `<=`, `<`, `=`, bare versions, `^`, `~`, `x`/`*`
 * wildcards, spaces as AND and `||` as OR. A prerelease (`1.2.0-dev.1`)
 * only satisfies a comparator naming that exact prerelease, as npm does.
 */
export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseVersion(text: string): SemVer | null {
  const m = VERSION.exec(text.trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease: m[4] ? m[4].split(".") : [] };
}

/** The first `x.y.z` in a tool's `--version` output or a health body, e.g. "mnemosyne v0.16.0" → "0.16.0". */
export function findVersion(text: string): string | null {
  const m = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(text);
  return m ? m[1]! : null;
}

function comparePre(a: string[], b: string[]): number {
  if (!a.length || !b.length) return a.length ? -1 : b.length ? 1 : 0;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny && Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
    if (nx !== ny) return nx ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export function compareVersions(a: SemVer, b: SemVer): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch || comparePre(a.prerelease, b.prerelease);
}

type Op = "<" | "<=" | ">" | ">=" | "=";
interface Comparator { op: Op; version: SemVer }

const PART = /^(<=|>=|<|>|=|\^|~)?\s*v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?$/;

function wild(part: string | undefined): boolean {
  return part === undefined || /^[xX*]$/.test(part);
}

function v(major: number, minor: number, patch: number, prerelease: string[] = []): SemVer {
  return { major, minor, patch, prerelease };
}

/** One range token → the comparators it stands for. Throws on anything it can't read. */
function expand(token: string): Comparator[] {
  if (token === "*" || token === "x" || token === "X") return [];
  const m = PART.exec(token);
  if (!m) throw new Error(`Not a version range: "${token}"`);
  const op = m[1] ?? "";
  const [maj, min, pat] = [m[2], m[3], m[4]];
  const pre = m[5] ? m[5].split(".") : [];
  if (wild(maj)) {
    // "<*" and ">*" mean nothing in npm; refuse them rather than read them as "any".
    if (op === "" || op === "=" || op === ">=" || op === "<=" || op === "^" || op === "~") return [];
    throw new Error(`Not a version range: "${token}"`);
  }
  const M = Number(maj);
  if (wild(min) || wild(pat)) {
    if (pre.length) throw new Error(`A prerelease needs a full version: "${token}"`);
    // A partial version: 1 means >=1.0.0 <2.0.0, 1.2 means >=1.2.0 <1.3.0.
    const lo = v(M, wild(min) ? 0 : Number(min), 0);
    const hi = wild(min) ? v(M + 1, 0, 0) : v(M, Number(min) + 1, 0);
    if (op === "" || op === "=" || op === "^" || op === "~") {
      if (op === "^" && !wild(min)) {
        return [{ op: ">=", version: lo }, { op: "<", version: M > 0 ? v(M + 1, 0, 0) : hi }];
      }
      return [{ op: ">=", version: lo }, { op: "<", version: hi }];
    }
    if (op === ">") return [{ op: ">=", version: hi }];
    if (op === "<=") return [{ op: "<", version: hi }];
    return [{ op: op as Op, version: lo }];
  }
  const full = v(M, Number(min), Number(pat), pre);
  if (op === "^") {
    const hi = M > 0 ? v(M + 1, 0, 0) : full.minor > 0 ? v(0, full.minor + 1, 0) : v(0, 0, full.patch + 1);
    return [{ op: ">=", version: full }, { op: "<", version: hi }];
  }
  if (op === "~") return [{ op: ">=", version: full }, { op: "<", version: v(M, full.minor + 1, 0) }];
  return [{ op: (op || "=") as Op, version: full }];
}

function test(c: Comparator, x: SemVer): boolean {
  const d = compareVersions(x, c.version);
  switch (c.op) {
    case "<": return d < 0;
    case "<=": return d <= 0;
    case ">": return d > 0;
    case ">=": return d >= 0;
    default: return d === 0;
  }
}

/** Parses `range` into OR-groups of AND-ed comparators. Throws on a malformed range. */
export function parseRange(range: string): Comparator[][] {
  return range.split("||").map((alt) => {
    const tokens = alt.trim().replace(/(<=|>=|<|>|=|\^|~)\s+/g, "$1").split(/\s+/).filter(Boolean);
    if (!tokens.length) throw new Error(`Empty version range in "${range}"`);
    return tokens.flatMap(expand);
  });
}

export function isValidRange(range: string): boolean {
  try {
    parseRange(range);
    return true;
  } catch {
    return false;
  }
}

/** True when `version` falls inside `range`. A version or range it can't read is never a match. */
export function satisfies(version: string, range: string): boolean {
  const x = parseVersion(version);
  if (!x) return false;
  let groups: Comparator[][];
  try {
    groups = parseRange(range);
  } catch {
    return false;
  }
  return groups.some((group) => {
    if (!group.every((c) => test(c, x))) return false;
    if (!x.prerelease.length) return true;
    // A prerelease counts only when a comparator in this group names the same major.minor.patch with a prerelease.
    return group.some((c) => c.version.prerelease.length > 0 && c.version.major === x.major
      && c.version.minor === x.minor && c.version.patch === x.patch);
  });
}
