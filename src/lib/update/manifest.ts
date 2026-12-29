// Release manifests and the update plan built from them (#667).
//
// Every release carries a manifest that says whether moving to it is safe.
// The planner looks at every release between the running version and the
// target, because a skipped breaking release still breaks the install that
// skips it. Anything it cannot read or verify counts as breaking: a wrong
// "compatible" restarts in place over data the new code may not open, a
// wrong "breaking" only costs a question and a snapshot.
import { z } from "zod";

export const UPDATE_KINDS = ["compatible", "breaking"] as const;
export type UpdateKind = (typeof UPDATE_KINDS)[number];

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * A plain release version (`0.60.0`, `0.60.0-dev.3`). The version becomes a
 * folder name and a tag, so anything else (a path, `+build`, spaces) is
 * refused wherever a version comes in: the feed, a request, the command line.
 */
export function isReleaseVersion(value: string): boolean {
  return VERSION.test(value);
}

export const ReleaseManifestSchema = z.strictObject({
  version: z.string().regex(VERSION),
  kind: z.enum(UPDATE_KINDS),
  /** Plain-language notes: what changes and, for a breaking release, what stops working. */
  notes: z.string().trim().min(1),
  /** The oldest version that may update straight to this one. */
  minFromVersion: z.string().regex(VERSION),
  /** Whether the data this release writes can still be opened by the version before it. */
  dataReversible: z.boolean(),
  /** The store schema version this release writes (`STORE_SCHEMA` in src/lib/store/schema-version.ts). */
  schemaVersion: z.number().int().nonnegative(),
  /** The checks this exact build passed in CI. A release missing one is never offered. */
  checks: z.strictObject({
    test: z.boolean(),
    typecheck: z.boolean(),
    evalApply: z.boolean(),
  }),
});

export type ReleaseManifest = z.infer<typeof ReleaseManifestSchema>;

/** A release as fetched: the raw manifest, if any, and whether its signature checked out. */
export interface FetchedRelease {
  version: string;
  manifest: unknown;
  /** True only when the fetcher verified the manifest against the release signing key. */
  verified: boolean;
}

export interface ReleaseStep {
  version: string;
  kind: UpdateKind;
  notes: string;
  /** Why this step counts as breaking even though its manifest may say otherwise. */
  problems: string[];
  dataReversible: boolean;
}

export interface UpdatePlan {
  current: string;
  target: string;
  /** Breaking when any step in the range is breaking or unverifiable. */
  kind: UpdateKind;
  /** Every release between current (exclusive) and target (inclusive), oldest first. */
  steps: ReleaseStep[];
  /** False when any step's data cannot go back, so a restore must use the snapshot. */
  dataReversible: boolean;
  /** Reasons the plan is breaking, one line each, for the confirmation dialog. */
  reasons: string[];
  /** The store schema the target writes; the health check expects at least this. Null when its manifest cannot be read. */
  schemaVersion: number | null;
}

/** Semver order. A leading `v` and `+build` metadata are ignored; a prerelease sorts before its release. */
export function compareVersions(a: string, b: string): number {
  const [coreA, preA] = splitVersion(a);
  const [coreB, preB] = splitVersion(b);
  for (let i = 0; i < 3; i++) {
    const diff = (coreA[i] ?? 0) - (coreB[i] ?? 0);
    if (diff !== 0) return Math.sign(diff);
  }
  if (preA === null || preB === null) return preA === preB ? 0 : preA === null ? 1 : -1;
  const idsA = preA.split(".");
  const idsB = preB.split(".");
  for (let i = 0; i < Math.max(idsA.length, idsB.length); i++) {
    const idA = idsA[i];
    const idB = idsB[i];
    if (idA === undefined || idB === undefined) return idA === undefined ? -1 : 1;
    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) {
      const diff = Number(idA) - Number(idB);
      if (diff !== 0) return Math.sign(diff);
    } else if (numA !== numB) {
      return numA ? -1 : 1;
    } else if (idA !== idB) {
      return idA < idB ? -1 : 1;
    }
  }
  return 0;
}

function splitVersion(version: string): [number[], string | null] {
  const clean = normalizeVersion(version).replace(/\+.*$/, "");
  const dash = clean.indexOf("-");
  const core = dash === -1 ? clean : clean.slice(0, dash);
  return [core.split(".").map((part) => Number.parseInt(part, 10) || 0), dash === -1 ? null : clean.slice(dash + 1)];
}

/** A tag name (`v0.59.0`) and a manifest version (`0.59.0`) name the same release. */
function normalizeVersion(version: string): string {
  return version.trim().replace(/^v/i, "");
}

/** Only well-formed versions are ever the same: `0.60.0/../x` must not pass for `0.60.0`. */
function sameVersion(a: string, b: string): boolean {
  return isReleaseVersion(normalizeVersion(a)) && isReleaseVersion(normalizeVersion(b)) && compareVersions(a, b) === 0;
}

function isPrerelease(version: string): boolean {
  return splitVersion(version)[1] !== null;
}

function passedChecks(manifest: ReleaseManifest): boolean {
  return manifest.checks.test && manifest.checks.typecheck && manifest.checks.evalApply;
}

/**
 * The releases on the running version's channel: an install on a release
 * (`0.59.0`) sees only releases, whose manifests sum up the dev builds
 * before them; an install on a dev build (`0.60.0-dev.3`) sees both.
 */
function onChannel(current: string, releases: FetchedRelease[]): FetchedRelease[] {
  return isPrerelease(current) ? releases : releases.filter((release) => !isPrerelease(release.version));
}

/**
 * The versions worth offering as a target: newer than `current`, on its
 * channel, with a verified manifest that records all three checks passing.
 * Releases that fail this still count as steps when an update skips them.
 */
export function offerableVersions(current: string, releases: FetchedRelease[]): string[] {
  return onChannel(current, releases)
    .filter((release) => compareVersions(release.version, current) > 0)
    .flatMap((release) => {
      const parsed = ReleaseManifestSchema.safeParse(release.manifest);
      const offered = release.verified && parsed.success && sameVersion(parsed.data.version, release.version) && passedChecks(parsed.data);
      // The signed manifest's version, never the feed's string: it becomes a folder name and a tag.
      return offered ? [parsed.data.version] : [];
    })
    .sort(compareVersions);
}

function toStep(current: string, release: FetchedRelease): ReleaseStep {
  const parsed = ReleaseManifestSchema.safeParse(release.manifest);
  if (!parsed.success) {
    return {
      version: release.version,
      kind: "breaking",
      notes: "",
      problems: [release.manifest == null ? "has no release manifest" : "has a release manifest that cannot be read"],
      dataReversible: false,
    };
  }
  const manifest = parsed.data;
  const problems: string[] = [];
  if (!release.verified) problems.push("has a release manifest whose signature could not be verified");
  if (!sameVersion(manifest.version, release.version)) problems.push(`has a manifest for ${manifest.version}, not ${release.version}`);
  // A skipped release that failed its checks is not installed itself, but
  // its changes ship in the target, so its notes and kind still apply.
  if (compareVersions(current, manifest.minFromVersion) < 0) {
    problems.push(`does not support updating from ${current} (oldest supported: ${manifest.minFromVersion})`);
  }
  return {
    version: release.version,
    kind: problems.length > 0 ? "breaking" : manifest.kind,
    notes: manifest.notes,
    problems,
    dataReversible: problems.length === 0 && manifest.dataReversible,
  };
}

/**
 * Plans the update from `current` to `target` (default: the newest
 * offerable release). Returns null when there is nothing newer to offer.
 */
export function planUpdate(current: string, releases: FetchedRelease[], target?: string): UpdatePlan | null {
  const offered = offerableVersions(current, releases);
  // The target is the offered version itself, never the caller's string:
  // it becomes a folder name and a tag.
  const newest = target === undefined ? offered.at(-1) : offered.find((version) => sameVersion(version, target));
  if (!newest) return null;
  return buildPlan(current, releases, newest);
}

/**
 * Plans an update to a version that arrived by other means: the desktop app
 * learns of a new bundle from Tauri's own feed, which checks the bundle's
 * signature but says nothing about the data. A target that is not on offer
 * (no manifest, an unverified one, failed checks, not in the feed at all)
 * is still planned, as breaking, so the owner is asked instead of the
 * update going on silently. Returns null when `target` is not a newer
 * release version.
 */
export function planUpdateTo(current: string, releases: FetchedRelease[], target: string): UpdatePlan | null {
  const version = normalizeVersion(target);
  if (!isReleaseVersion(version) || compareVersions(version, current) <= 0) return null;
  const offered = planUpdate(current, releases, version);
  if (offered) return offered;
  const listed = releases.some((release) => sameVersion(release.version, version));
  const plan = buildPlan(current, listed ? releases : [...releases, { version, manifest: null, verified: false }], version);
  const problem = (text: string) => {
    let step = plan.steps.find((entry) => sameVersion(entry.version, version));
    if (!step) {
      // Off the running version's channel (a dev build offered to a release install).
      step = { version, kind: "breaking", notes: "", problems: [], dataReversible: false };
      plan.steps.push(step);
    }
    step.problems.push(text);
    step.kind = "breaking";
    step.dataReversible = false;
    plan.reasons.push(`${version} ${text}.`);
  };
  const parsed = ReleaseManifestSchema.safeParse(releases.find((release) => sameVersion(release.version, version))?.manifest);
  if (parsed.success && !passedChecks(parsed.data)) problem("did not pass all of its release checks");
  if (!plan.steps.some((entry) => sameVersion(entry.version, version) && entry.problems.length > 0)) problem("is not on offer in the release feed");
  return { ...plan, kind: "breaking", dataReversible: false };
}

function buildPlan(current: string, releases: FetchedRelease[], newest: string): UpdatePlan {
  // A release whose version cannot be read cannot be placed in order: it may
  // lie in the range, so every update counts it as a breaking step.
  const readable = (release: FetchedRelease) => isReleaseVersion(normalizeVersion(release.version));
  const steps = onChannel(current, releases.filter(readable))
    .filter((release) => compareVersions(release.version, current) > 0 && compareVersions(release.version, newest) <= 0)
    .sort((a, b) => compareVersions(a.version, b.version))
    .map((release) => toStep(current, release));
  for (const release of releases.filter((release) => !readable(release))) {
    steps.push({ version: JSON.stringify(release.version), kind: "breaking", notes: "", problems: ["is a release whose version cannot be read"], dataReversible: false });
  }
  // The schema only goes up. A release that records a lower one than an
  // earlier release has a wrong manifest, and the health check would expect
  // the wrong number.
  const schemaOf = (version: string) => {
    const parsed = ReleaseManifestSchema.safeParse(releases.find((release) => sameVersion(release.version, version))?.manifest);
    return parsed.success ? parsed.data.schemaVersion : null;
  };
  let highest = -1;
  for (const step of steps) {
    const schema = schemaOf(step.version);
    if (schema === null) continue;
    if (schema < highest) {
      step.problems.push(`records store schema ${schema}, below the ${highest} of an earlier release`);
      step.kind = "breaking";
      step.dataReversible = false;
    }
    highest = Math.max(highest, schema);
  }
  const reasons = steps.flatMap((step) => [
    ...step.problems.map((problem) => `${step.version} ${problem}.`),
    ...(step.kind === "breaking" && step.problems.length === 0 ? [`${step.version} is a breaking release: ${step.notes}`] : []),
  ]);
  return {
    current,
    target: newest,
    kind: steps.some((step) => step.kind === "breaking") ? "breaking" : "compatible",
    steps,
    dataReversible: steps.every((step) => step.dataReversible),
    reasons,
    schemaVersion: schemaOf(newest),
  };
}
