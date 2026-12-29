import { describe, expect, it } from "vitest";
import { compareVersions, offerableVersions, planUpdate, planUpdateTo, type FetchedRelease, type ReleaseManifest } from "../manifest.js";

function manifest(version: string, overrides: Partial<ReleaseManifest> = {}): ReleaseManifest {
  return {
    version,
    kind: "compatible",
    notes: `Fixes in ${version}.`,
    minFromVersion: "0.1.0",
    dataReversible: true,
    schemaVersion: 1,
    checks: { test: true, typecheck: true, evalApply: true },
    ...overrides,
  };
}

function release(version: string, overrides: Partial<ReleaseManifest> = {}, verified = true): FetchedRelease {
  return { version, manifest: manifest(version, overrides), verified };
}

describe("compareVersions", () => {
  it("orders by number, not by text, and puts a prerelease before its release", () => {
    expect(compareVersions("0.10.0", "0.9.0")).toBe(1);
    expect(compareVersions("v1.2.3", "1.2.3")).toBe(0);
    expect(compareVersions("1.2.0-dev.3", "1.2.0")).toBe(-1);
    expect(compareVersions("1.2.0-dev.10", "1.2.0-dev.9")).toBe(1);
    expect(compareVersions("1.2.0-dev", "1.2.0-dev.1")).toBe(-1);
    expect(compareVersions("1.2.0-1", "1.2.0-alpha")).toBe(-1);
    expect(compareVersions("V1.2.3+build.7", "1.2.3")).toBe(0);
  });
});

describe("planUpdate", () => {
  it("returns null when nothing newer is offered", () => {
    expect(planUpdate("0.3.0", [release("0.2.0"), release("0.3.0")])).toBeNull();
  });

  it("plans an easy update when every release in the range is compatible", () => {
    const plan = planUpdate("0.1.0", [release("0.2.0"), release("0.3.0")]);
    expect(plan).toMatchObject({ current: "0.1.0", target: "0.3.0", kind: "compatible", dataReversible: true, reasons: [] });
    expect(plan?.steps.map((step) => step.version)).toEqual(["0.2.0", "0.3.0"]);
  });

  it("plans a breaking update and carries the release notes as the reason", () => {
    const plan = planUpdate("0.1.0", [release("0.2.0", { kind: "breaking", notes: "Renames the digest setting.", dataReversible: false })]);
    expect(plan).toMatchObject({ kind: "breaking", dataReversible: false });
    expect(plan?.reasons).toEqual(["0.2.0 is a breaking release: Renames the digest setting."]);
  });

  it("makes the whole update breaking when a skipped release is breaking", () => {
    const plan = planUpdate("0.1.0", [
      release("0.2.0"),
      release("0.3.0", { kind: "breaking", notes: "Drops a tool." }),
      release("0.4.0"),
    ]);
    expect(plan).toMatchObject({ target: "0.4.0", kind: "breaking" });
    expect(plan?.reasons).toEqual(["0.3.0 is a breaking release: Drops a tool."]);
  });

  it("carries the target's schema and treats a schema that goes down as breaking", () => {
    expect(planUpdate("0.1.0", [release("0.2.0", { schemaVersion: 3 }), release("0.3.0", { schemaVersion: 4 })])?.schemaVersion).toBe(4);
    const plan = planUpdate("0.1.0", [release("0.2.0", { schemaVersion: 3 }), release("0.3.0", { schemaVersion: 2 })]);
    expect(plan).toMatchObject({ kind: "breaking", dataReversible: false, schemaVersion: 2 });
    expect(plan?.reasons).toEqual(["0.3.0 records store schema 2, below the 3 of an earlier release."]);
  });

  it("stops at a chosen target and ignores later breaking releases", () => {
    const plan = planUpdate("0.1.0", [release("0.2.0"), release("0.3.0", { kind: "breaking" })], "0.2.0");
    expect(plan).toMatchObject({ target: "0.2.0", kind: "compatible" });
  });

  it("treats a missing, unreadable or unverified manifest in the range as breaking", () => {
    const plan = planUpdate("0.1.0", [
      { version: "0.2.0", manifest: null, verified: false },
      { version: "0.3.0", manifest: { version: "0.3.0", kind: "compatible" }, verified: true },
      release("0.4.0", {}, false),
      release("0.5.0"),
    ]);
    expect(plan?.kind).toBe("breaking");
    expect(plan?.dataReversible).toBe(false);
    expect(plan?.reasons).toEqual([
      "0.2.0 has no release manifest.",
      "0.3.0 has a release manifest that cannot be read.",
      "0.4.0 has a release manifest whose signature could not be verified.",
    ]);
  });

  it("treats an update from below the oldest supported version as breaking", () => {
    const plan = planUpdate("0.1.0", [release("0.2.0", { minFromVersion: "0.1.5" })]);
    expect(plan?.kind).toBe("breaking");
    expect(plan?.reasons).toEqual(["0.2.0 does not support updating from 0.1.0 (oldest supported: 0.1.5)."]);
  });

  it("only offers targets with a verified manifest that records every check passing", () => {
    const releases = [
      release("0.2.0"),
      release("0.3.0", { checks: { test: true, typecheck: true, evalApply: false } }),
      { version: "0.4.0", manifest: null, verified: false },
      release("0.5.0", {}, false),
    ];
    expect(offerableVersions("0.1.0", releases)).toEqual(["0.2.0"]);
    expect(planUpdate("0.1.0", releases)?.target).toBe("0.2.0");
    expect(planUpdate("0.1.0", releases, "0.3.0")).toBeNull();
  });

  it("counts a skipped release that failed its checks by its own kind", () => {
    const plan = planUpdate("0.1.0", [
      release("0.2.0", { kind: "breaking", notes: "Moves the schedule.", checks: { test: false, typecheck: true, evalApply: true } }),
      release("0.3.0"),
    ]);
    expect(plan).toMatchObject({ target: "0.3.0", kind: "breaking" });
  });

  it("matches tag names with a leading v to their manifests, and targets the manifest's version", () => {
    const plan = planUpdate("v0.1.0", [{ version: "v0.2.0", manifest: manifest("0.2.0"), verified: true }]);
    expect(plan).toMatchObject({ target: "0.2.0", kind: "compatible", reasons: [] });
  });

  it("never lets a version that carries a path pass for a signed one", () => {
    const signed = manifest("0.60.0");
    // A feed entry whose version is a path, with a validly signed manifest for 0.60.0.
    expect(planUpdate("0.59.0", [{ version: "0.60.0/../../data", manifest: signed, verified: true }])).toBeNull();
    expect(offerableVersions("0.59.0", [{ version: "0.60.0/../../data", manifest: signed, verified: true }])).toEqual([]);
    // A requested target that carries a path does not match the offered 0.60.0, and the plan's target is never the caller's string.
    const releases = [release("0.60.0")];
    for (const target of ["0.60.0/../../data", "0.60.0+x/../y", "0.60.0/"]) expect(planUpdate("0.59.0", releases, target), target).toBeNull();
    expect(planUpdate("0.59.0", releases, "v0.60.0")?.target).toBe("0.60.0");
  });

  it("keeps an install on a release off dev builds, whose changes the next release sums up", () => {
    const releases = [
      { version: "0.2.0-dev.1", manifest: null, verified: false },
      release("0.2.0-dev.2", { kind: "breaking" }),
      release("0.2.0"),
      release("0.3.0-dev.1"),
    ];
    const plan = planUpdate("0.1.0", releases);
    expect(plan).toMatchObject({ target: "0.2.0", kind: "compatible" });
    expect(plan?.steps.map((step) => step.version)).toEqual(["0.2.0"]);
  });

  it("offers an install on a dev build every newer build", () => {
    const plan = planUpdate("0.2.0-dev.1", [release("0.2.0-dev.2", { kind: "breaking", notes: "Moves a table." }), release("0.2.0"), release("0.3.0-dev.1")]);
    expect(plan).toMatchObject({ target: "0.3.0-dev.1", kind: "breaking" });
    expect(plan?.steps.map((step) => step.version)).toEqual(["0.2.0-dev.2", "0.2.0", "0.3.0-dev.1"]);
  });
});

describe("planUpdateTo", () => {
  it("plans an offered target exactly like planUpdate", () => {
    const releases = [release("0.2.0"), release("0.3.0")];
    expect(planUpdateTo("0.1.0", releases, "0.3.0")).toEqual(planUpdate("0.1.0", releases, "0.3.0"));
    expect(planUpdateTo("0.1.0", releases, "v0.2.0")).toMatchObject({ target: "0.2.0", kind: "compatible" });
  });

  it("returns null for a target that is not newer or not a release version", () => {
    expect(planUpdateTo("0.3.0", [release("0.3.0")], "0.3.0")).toBeNull();
    expect(planUpdateTo("0.3.0", [], "0.2.0")).toBeNull();
    expect(planUpdateTo("0.3.0", [], "0.4.0/../x")).toBeNull();
  });

  it("counts a target missing from the feed as breaking and says why", () => {
    const plan = planUpdateTo("0.1.0", [release("0.2.0")], "0.3.0");
    expect(plan).toMatchObject({ target: "0.3.0", kind: "breaking", dataReversible: false, schemaVersion: null });
    expect(plan?.reasons).toEqual(["0.3.0 has no release manifest."]);
  });

  it("counts an unverified target or one that failed its checks as breaking", () => {
    expect(planUpdateTo("0.1.0", [release("0.2.0", {}, false)], "0.2.0")?.reasons).toEqual([
      "0.2.0 has a release manifest whose signature could not be verified.",
    ]);
    const failed = planUpdateTo("0.1.0", [release("0.2.0", { checks: { test: true, typecheck: false, evalApply: true } })], "0.2.0");
    expect(failed).toMatchObject({ kind: "breaking", reasons: ["0.2.0 did not pass all of its release checks."] });
  });

  it("still adds up skipped breaking releases", () => {
    const plan = planUpdateTo("0.1.0", [release("0.2.0", { kind: "breaking", notes: "Drops the old store." }), release("0.3.0", {}, false)], "0.3.0");
    expect(plan?.reasons).toEqual([
      "0.2.0 is a breaking release: Drops the old store.",
      "0.3.0 has a release manifest whose signature could not be verified.",
    ]);
  });

  it("counts a dev build offered to a release install as breaking", () => {
    const plan = planUpdateTo("0.1.0", [release("0.2.0-dev.1")], "0.2.0-dev.1");
    expect(plan).toMatchObject({ kind: "breaking", reasons: ["0.2.0-dev.1 is not on offer in the release feed."] });
  });
});
