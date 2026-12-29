// Builds and signs the release feed the updater reads (#756).
//
// The release job (`.github/workflows/tauri-release.yml`, job release-feed)
// runs `scripts/release-feed.ts` for each `v*` tag: it writes the tag's
// manifest from `release/pending.json`, the store schema and the checks the
// job ran on that commit, signs the exact manifest text with Ed25519 and
// adds the entry to the previous feed, keeping every earlier release so an
// update that skips versions still sees them.
import crypto from "node:crypto";
import { z } from "zod";
import type { PendingRelease } from "./contract.js";
import { isReleaseVersion, ReleaseManifestSchema, compareVersions, type ReleaseManifest } from "./manifest.js";

export const RELEASE_CHECKS = ["test", "typecheck", "evalApply"] as const;
export type ReleaseCheck = (typeof RELEASE_CHECKS)[number];

/** The oldest version a release supports updating from when `pending.json` names none. */
export const ANY_VERSION = "0.0.0";

export interface FeedEntry {
  version: string;
  manifest: string;
  signature: string;
}

export interface ReleaseFeed {
  releases: FeedEntry[];
}

const PreviousFeedSchema = z.object({
  releases: z.array(z.object({ version: z.string().min(1), manifest: z.string(), signature: z.string() })),
});

/** A tag name (`v0.60.0`, `v0.60.0-dev.3`) as a release version, or an error when it is not one. */
export function versionFromTag(tag: string): string {
  const version = tag.trim().replace(/^refs\/tags\//, "").replace(/^v/i, "");
  if (!isReleaseVersion(version)) throw new Error(`${JSON.stringify(tag)} is not a release tag (vX.Y.Z or vX.Y.Z-pre)`);
  return version;
}

/**
 * The check results as the job recorded them. Only a check whose outcome is
 * exactly `success` counts as passed: one that failed, was skipped,
 * cancelled or never ran (no outcome) is false.
 */
export function checksFromOutcomes(outcomes: Partial<Record<string, string | undefined>>): ReleaseManifest["checks"] {
  const passed = (check: ReleaseCheck) => outcomes[check]?.trim() === "success";
  return { test: passed("test"), typecheck: passed("typecheck"), evalApply: passed("evalApply") };
}

/**
 * The manifest text for one release. The text is what gets signed, so it is
 * built once here and never re-serialized afterwards.
 */
export function buildManifestText(input: {
  version: string;
  pending: PendingRelease;
  schemaVersion: number;
  checks: ReleaseManifest["checks"];
}): string {
  const { version, pending, schemaVersion, checks } = input;
  const notes = pending.notes.trim();
  if (pending.kind === "breaking" && notes === "") throw new Error("release/pending.json marks the release breaking but says nothing in notes");
  const manifest = ReleaseManifestSchema.parse({
    version,
    kind: pending.kind,
    notes: notes || `Compatible release ${version}. See CHANGELOG.md.`,
    minFromVersion: pending.minFromVersion?.trim() || ANY_VERSION,
    dataReversible: pending.dataReversible,
    schemaVersion,
    checks,
  });
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** Ed25519 over the exact manifest text, base64: what `readFeed()` verifies. */
export function signManifest(text: string, privateKey: crypto.KeyObject): string {
  if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("the manifest signing key is not an Ed25519 key");
  return crypto.sign(null, Buffer.from(text, "utf8"), privateKey).toString("base64");
}

/**
 * The previous feed with `entry` added. Every earlier release stays; an
 * entry for the same version (the job re-run on a tag) is replaced. Oldest
 * first. Throws when the previous feed cannot be read, so a broken download
 * never publishes a feed that forgot the earlier releases.
 */
export function addToFeed(previous: unknown, entry: FeedEntry): ReleaseFeed {
  const earlier = previous == null ? [] : PreviousFeedSchema.parse(previous).releases;
  const kept = earlier.filter((release) => {
    const version = release.version.trim().replace(/^v/i, "");
    return !(isReleaseVersion(version) && compareVersions(version, entry.version) === 0);
  });
  return { releases: [...kept, entry].sort((a, b) => compareVersions(a.version, b.version)) };
}
