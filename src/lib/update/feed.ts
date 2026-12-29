// Fetches the release feed and checks each manifest's signature (#667).
//
// The feed is one JSON document the release pipeline publishes:
//   { "releases": [{ "version": "0.60.0", "manifest": "<manifest JSON text>", "signature": "<base64>" }] }
// The signature is Ed25519 over the exact manifest text, so nothing has to
// agree on how JSON is formatted. A manifest without a valid signature still
// counts as a step (breaking), but is never offered (see manifest.ts).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isReleaseVersion, type FetchedRelease } from "./manifest.js";

/** The public half of the release signing key, kept in the repo. Missing until the pipeline signs releases. */
export const RELEASE_KEY_FILE = path.join("release", "manifest-signing-key.pem");

/** Where the updaters read the feed from unless GIGRADAR_RELEASE_FEED says otherwise. */
export const DEFAULT_RELEASE_FEED = "https://github.com/mdostal/gigradar/releases/latest/download/release-feed.json";

const FeedSchema = z.object({
  releases: z.array(
    z.object({
      version: z.string().min(1),
      manifest: z.string().nullable().optional(),
      signature: z.string().nullable().optional(),
    }),
  ),
});

/** Reads the public key from a checkout, or null when it has none yet. */
export function readReleaseKey(checkoutDir: string): crypto.KeyObject | null {
  try {
    return crypto.createPublicKey(fs.readFileSync(path.join(checkoutDir, RELEASE_KEY_FILE), "utf8"));
  } catch {
    return null;
  }
}

function verified(text: string, signature: string | null | undefined, key: crypto.KeyObject | null): boolean {
  if (!key || !signature) return false;
  try {
    return crypto.verify(null, Buffer.from(text, "utf8"), key, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Turns a feed document into releases for the planner. Throws only when the document itself is unreadable. */
export function readFeed(document: unknown, key: crypto.KeyObject | null): FetchedRelease[] {
  const feed = FeedSchema.parse(document);
  return feed.releases.map((entry) => {
    // The entry's version is not covered by the signature. A tag name
    // (`v0.60.0`) counts as its version; anything else (a path, `+build`)
    // keeps no manifest, so it is never offered and makes an update that
    // skips it breaking, without hiding the other releases.
    const version = entry.version.trim().replace(/^v/i, "");
    if (!isReleaseVersion(version)) return { version: entry.version, manifest: null, verified: false };
    return {
      version,
      manifest: entry.manifest == null ? null : parse(entry.manifest),
      verified: entry.manifest != null && verified(entry.manifest, entry.signature, key),
    };
  });
}

export async function fetchFeed(url: string, key: crypto.KeyObject | null, fetcher: typeof fetch = fetch, timeoutMs = 20_000): Promise<FetchedRelease[]> {
  const response = await fetcher(url, { cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`the release feed answered ${response.status}`);
  return readFeed(await response.json(), key);
}
