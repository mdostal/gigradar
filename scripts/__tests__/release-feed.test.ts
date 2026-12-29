// The release feed the release job publishes (#756): built by the job's own
// script from fixture data, then read back the way an install reads it.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readFeed, readReleaseKey, RELEASE_KEY_FILE } from "../../src/lib/update/feed.js";
import { planUpdate } from "../../src/lib/update/manifest.js";
import { addToFeed, checksFromOutcomes, versionFromTag } from "../../src/lib/update/publish.js";
import { publishReleaseFeed } from "../release-feed.js";

const FIXTURES = new URL("./fixtures/release-feed/", import.meta.url);
const REPO_ROOT = new URL("../../", import.meta.url);
const PASSED = { test: "success", typecheck: "success", evalApply: "success" };

const signing = crypto.generateKeyPairSync("ed25519");
const privateKeyPem = signing.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A checkout made of one fixture's `release/pending.json` and a public key at the committed path. */
function checkout(fixture: "compatible" | "breaking", publicKey: crypto.KeyObject | null = signing.publicKey): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-feed-"));
  temps.push(dir);
  fs.cpSync(new URL(`${fixture}/`, FIXTURES), dir, { recursive: true });
  if (publicKey) fs.writeFileSync(path.join(dir, RELEASE_KEY_FILE), publicKey.export({ type: "spki", format: "pem" }).toString());
  return dir;
}

describe("publishReleaseFeed", () => {
  it("writes a feed the committed key verifies, and planUpdate offers the version", () => {
    const repoDir = checkout("compatible");
    const feed = publishReleaseFeed({ tag: "v0.60.0", outcomes: PASSED, repoDir, previous: null, privateKeyPem, schemaVersion: 2 });
    // Through JSON, as the asset is downloaded.
    const releases = readFeed(JSON.parse(JSON.stringify(feed)), readReleaseKey(repoDir));
    expect(releases).toEqual([expect.objectContaining({ version: "0.60.0", verified: true })]);
    expect(releases[0]?.manifest).toEqual({
      version: "0.60.0",
      kind: "compatible",
      notes: "Faster scans.",
      minFromVersion: "0.0.0",
      dataReversible: true,
      schemaVersion: 2,
      checks: { test: true, typecheck: true, evalApply: true },
    });
    expect(planUpdate("0.59.0", releases)).toMatchObject({ target: "0.60.0", kind: "compatible", schemaVersion: 2 });
  });

  it("keeps a release whose checks failed in the feed, but does not offer it", () => {
    const repoDir = checkout("compatible");
    const feed = publishReleaseFeed({ tag: "v0.60.0", outcomes: { ...PASSED, evalApply: "failure" }, repoDir, previous: null, privateKeyPem });
    const releases = readFeed(feed, readReleaseKey(repoDir));
    expect(releases).toEqual([expect.objectContaining({ version: "0.60.0", verified: true })]);
    expect(releases[0]?.manifest).toMatchObject({ checks: { test: true, typecheck: true, evalApply: false } });
    expect(planUpdate("0.59.0", releases)).toBeNull();
  });

  it("keeps every earlier release, so a skipped failed or breaking release still counts", () => {
    const compatible = checkout("compatible");
    const breaking = checkout("breaking");
    const first = publishReleaseFeed({ tag: "v0.60.0", outcomes: PASSED, repoDir: compatible, previous: null, privateKeyPem });
    const second = publishReleaseFeed({ tag: "v0.61.0", outcomes: { ...PASSED, test: "failure" }, repoDir: breaking, previous: first, privateKeyPem });
    const third = publishReleaseFeed({ tag: "v0.62.0", outcomes: PASSED, repoDir: compatible, previous: second, privateKeyPem });
    const releases = readFeed(third, readReleaseKey(compatible));
    expect(releases.map((release) => [release.version, release.verified])).toEqual([["0.60.0", true], ["0.61.0", true], ["0.62.0", true]]);
    expect(planUpdate("0.59.0", releases)).toMatchObject({ target: "0.62.0", kind: "breaking", dataReversible: false });
    expect(planUpdate("0.59.0", releases)?.reasons.join(" ")).toContain("Drops the legacy sources table");
    expect(planUpdate("0.61.0", releases)).toMatchObject({ target: "0.62.0", kind: "compatible" });
  });

  it("adds dev builds to the same feed, offered only to dev installs", () => {
    const repoDir = checkout("compatible");
    const release = publishReleaseFeed({ tag: "v0.60.0", outcomes: PASSED, repoDir, previous: null, privateKeyPem });
    const dev = publishReleaseFeed({ tag: "v0.61.0-dev.1", outcomes: PASSED, repoDir, previous: release, privateKeyPem });
    const releases = readFeed(dev, readReleaseKey(repoDir));
    expect(planUpdate("0.60.0", releases)).toBeNull();
    expect(planUpdate("0.61.0-dev.0", releases)).toMatchObject({ target: "0.61.0-dev.1" });
  });

  it("replaces the entry when the job runs again on the same tag", () => {
    const repoDir = checkout("compatible");
    const failed = publishReleaseFeed({ tag: "v0.60.0", outcomes: {}, repoDir, previous: null, privateKeyPem });
    const rerun = publishReleaseFeed({ tag: "v0.60.0", outcomes: PASSED, repoDir, previous: failed, privateKeyPem });
    expect(rerun.releases).toHaveLength(1);
    expect(planUpdate("0.59.0", readFeed(rerun, readReleaseKey(repoDir)))).toMatchObject({ target: "0.60.0" });
  });

  it("refuses without the committed public key, with a secret that does not match it, or with a key that is not Ed25519", () => {
    const other = crypto.generateKeyPairSync("ed25519");
    const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const base = { tag: "v0.60.0", outcomes: PASSED, previous: null };
    expect(() => publishReleaseFeed({ ...base, repoDir: checkout("compatible", null), privateKeyPem })).toThrow(/manifest-signing-key\.pem is missing/);
    expect(() => publishReleaseFeed({ ...base, repoDir: checkout("compatible", other.publicKey), privateKeyPem })).toThrow(/does not match/);
    expect(() => publishReleaseFeed({ ...base, repoDir: checkout("compatible"), privateKeyPem: rsa })).toThrow(/not an Ed25519 key/);
    expect(() => publishReleaseFeed({ ...base, repoDir: checkout("compatible"), privateKeyPem: "not a key" })).toThrow(/not a readable private key/);
  });

  it("refuses a tag that is not a release version and a previous feed it cannot read", () => {
    const repoDir = checkout("compatible");
    expect(() => publishReleaseFeed({ tag: "v0.60.0/../x", outcomes: PASSED, repoDir, previous: null, privateKeyPem })).toThrow(/not a release tag/);
    expect(() => publishReleaseFeed({ tag: "v0.60.0", outcomes: PASSED, repoDir, previous: { releases: "oops" }, privateKeyPem })).toThrow();
  });
});

describe("release feed pieces", () => {
  it("records a check as passed only when its step succeeded", () => {
    expect(checksFromOutcomes({ test: "success", typecheck: "failure", evalApply: "" })).toEqual({ test: true, typecheck: false, evalApply: false });
    expect(checksFromOutcomes({ test: "skipped", typecheck: "cancelled" })).toEqual({ test: false, typecheck: false, evalApply: false });
  });

  it("reads tag names", () => {
    expect(versionFromTag("v0.60.0")).toBe("0.60.0");
    expect(versionFromTag("refs/tags/v0.60.0-dev.3")).toBe("0.60.0-dev.3");
    expect(() => versionFromTag("latest")).toThrow();
  });

  it("refuses a breaking release with no notes", () => {
    const repoDir = checkout("breaking");
    fs.writeFileSync(path.join(repoDir, "release", "pending.json"), JSON.stringify({ kind: "breaking", notes: " ", dataReversible: false }));
    expect(() => publishReleaseFeed({ tag: "v0.60.0", outcomes: PASSED, repoDir, previous: null, privateKeyPem })).toThrow(/says nothing in notes/);
  });

  it("sorts the feed oldest first", () => {
    const entry = (version: string) => ({ version, manifest: "{}", signature: "" });
    expect(addToFeed({ releases: [entry("0.61.0"), entry("v0.59.0")] }, entry("0.60.0")).releases.map((release) => release.version)).toEqual(["v0.59.0", "0.60.0", "0.61.0"]);
  });
});

// The owner creates the key pair and commits the public half (#756). Until
// then this is skipped and no feed verifies.
const committedKey = fs.existsSync(new URL(RELEASE_KEY_FILE, REPO_ROOT));
it.skipIf(!committedKey)("the committed signing key is an Ed25519 public key", () => {
  const key = readReleaseKey(new URL(".", REPO_ROOT).pathname);
  expect(key?.type).toBe("public");
  expect(key?.asymmetricKeyType).toBe("ed25519");
});
