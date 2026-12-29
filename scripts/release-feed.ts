/**
 * Writes the signed release feed for one tag (#756). Run by the release job
 * in `.github/workflows/tauri-release.yml`; see `docs/updates.md`.
 *
 *   RELEASE_MANIFEST_SIGNING_KEY="<Ed25519 private key PEM>" \
 *   npx tsx scripts/release-feed.ts --tag v0.60.0 \
 *     --check test=success --check typecheck=success --check evalApply=failure \
 *     --previous previous-feed.json --out release-feed.json
 *
 * `--check` takes the outcome of the job step that ran the check on the
 * tagged commit; only `success` is recorded as passed, and a check given no
 * outcome is false. `--previous` is the feed published before (omit it only
 * for the first feed). The manifest is checked against the committed public
 * key before anything is written, so a secret that does not match the key in
 * the repo never publishes a feed no install can verify.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { STORE_SCHEMA } from "../src/lib/store/schema-version.js";
import type { PendingRelease } from "../src/lib/update/contract.js";
import { readFeed, readReleaseKey, RELEASE_KEY_FILE } from "../src/lib/update/feed.js";
import { addToFeed, buildManifestText, checksFromOutcomes, signManifest, versionFromTag, type ReleaseFeed } from "../src/lib/update/publish.js";

export const SIGNING_KEY_ENV = "RELEASE_MANIFEST_SIGNING_KEY";

export interface PublishOptions {
  tag: string;
  /** Step outcomes by check name (`test`, `typecheck`, `evalApply`). */
  outcomes: Record<string, string>;
  /** The checkout whose `release/pending.json` and public key are used. */
  repoDir: string;
  /** The previous feed document, or null for the first feed. */
  previous: unknown;
  privateKeyPem: string;
  schemaVersion?: number;
}

export function publishReleaseFeed(opts: PublishOptions): ReleaseFeed {
  const version = versionFromTag(opts.tag);
  const pending = JSON.parse(fs.readFileSync(path.join(opts.repoDir, "release", "pending.json"), "utf8")) as PendingRelease;
  const publicKey = readReleaseKey(opts.repoDir);
  if (!publicKey) throw new Error(`${RELEASE_KEY_FILE} is missing or unreadable: commit the public half of the signing key first`);
  let privateKey: crypto.KeyObject;
  try {
    privateKey = crypto.createPrivateKey(opts.privateKeyPem);
  } catch {
    // Never echo the key material itself.
    throw new Error(`${SIGNING_KEY_ENV} is not a readable private key`);
  }
  const manifest = buildManifestText({
    version,
    pending,
    schemaVersion: opts.schemaVersion ?? STORE_SCHEMA.version,
    checks: checksFromOutcomes(opts.outcomes),
  });
  const entry = { version, manifest, signature: signManifest(manifest, privateKey) };
  if (!readFeed({ releases: [entry] }, publicKey)[0]?.verified) {
    throw new Error(`${SIGNING_KEY_ENV} does not match ${RELEASE_KEY_FILE}`);
  }
  return addToFeed(opts.previous, entry);
}

function parseArgs(argv: string[]): { tag?: string; previous?: string; out?: string; outcomes: Record<string, string> } {
  const result: { tag?: string; previous?: string; out?: string; outcomes: Record<string, string> } = { outcomes: {} };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1] ?? "";
    if (flag === "--tag") result.tag = value;
    else if (flag === "--previous") result.previous = value;
    else if (flag === "--out") result.out = value;
    else if (flag === "--check") {
      const [name, outcome = ""] = value.split("=", 2);
      if (name) result.outcomes[name] = outcome;
    } else throw new Error(`unknown argument ${flag}`);
    i++;
  }
  return result;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (!args.tag || !args.out) throw new Error("usage: release-feed.ts --tag vX.Y.Z --out release-feed.json [--previous feed.json] [--check name=outcome ...]");
  const privateKeyPem = process.env[SIGNING_KEY_ENV] ?? "";
  if (!privateKeyPem.trim()) throw new Error(`${SIGNING_KEY_ENV} is not set: the owner sets it as a repository secret`);
  const previous = args.previous ? (JSON.parse(fs.readFileSync(args.previous, "utf8")) as unknown) : null;
  const feed = publishReleaseFeed({ tag: args.tag, outcomes: args.outcomes, repoDir: process.cwd(), previous, privateKeyPem });
  fs.writeFileSync(args.out, `${JSON.stringify(feed, null, 2)}\n`);
  const entry = feed.releases.find((release) => release.version === versionFromTag(args.tag!));
  console.log(`release-feed: ${feed.releases.length} releases; ${entry?.version}:\n${entry?.manifest}`);
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (error) {
    console.error(`release-feed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
