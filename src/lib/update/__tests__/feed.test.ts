import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { readFeed } from "../feed.js";
import { planUpdate } from "../manifest.js";

const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
const other = crypto.generateKeyPairSync("ed25519");

function entry(version: string, signer = privateKey) {
  const manifest = JSON.stringify({
    version,
    kind: "compatible",
    notes: `Fixes in ${version}.`,
    minFromVersion: "0.1.0",
    dataReversible: true,
    schemaVersion: 2,
    checks: { test: true, typecheck: true, evalApply: true },
  });
  return { version, manifest, signature: crypto.sign(null, Buffer.from(manifest), signer).toString("base64") };
}

describe("readFeed", () => {
  it("marks a manifest signed with the release key as verified, so it is offered", () => {
    const releases = readFeed({ releases: [entry("0.2.0")] }, publicKey);
    expect(releases[0]).toMatchObject({ version: "0.2.0", verified: true });
    expect(planUpdate("0.1.0", releases)).toMatchObject({ target: "0.2.0", kind: "compatible" });
  });

  it("does not verify a wrong key, an edited manifest, a missing signature or a missing key", () => {
    const edited = { ...entry("0.2.0"), manifest: entry("0.2.0").manifest.replace("Fixes", "Other") };
    const releases = readFeed(
      { releases: [entry("0.2.0", other.privateKey), edited, { version: "0.3.0", manifest: entry("0.3.0").manifest }, { version: "0.4.0" }] },
      publicKey,
    );
    expect(releases.map((release) => release.verified)).toEqual([false, false, false, false]);
    expect(releases[3]?.manifest).toBeNull();
    expect(readFeed({ releases: [entry("0.2.0")] }, null)[0]?.verified).toBe(false);
    expect(planUpdate("0.1.0", releases)).toBeNull();
  });

  it("never offers an entry whose version carries a path, even with a validly signed manifest, and counts it as breaking", () => {
    // The signature covers the manifest text only; the entry's version becomes a folder and a tag.
    for (const version of ["0.60.0/../../data", "0.60.0/x", "../0.60.0", "0.60.0+build"]) {
      const releases = readFeed({ releases: [{ ...entry("0.60.0"), version }, entry("0.61.0")] }, publicKey);
      expect(releases[0], version).toMatchObject({ manifest: null, verified: false });
      expect(planUpdate("0.59.0", releases, "0.60.0"), version).toBeNull();
      expect(planUpdate("0.59.0", releases), version).toMatchObject({ target: "0.61.0", kind: "breaking" });
    }
  });

  it("reads a tag name as its version", () => {
    const releases = readFeed({ releases: [{ ...entry("0.2.0"), version: "v0.2.0" }] }, publicKey);
    expect(releases[0]).toMatchObject({ version: "0.2.0", verified: true });
  });

  it("throws on a document that is not a feed", () => {
    expect(() => readFeed({ items: [] }, publicKey)).toThrow();
  });
});
