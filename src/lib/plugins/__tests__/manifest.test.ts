import { describe, expect, it } from "vitest";
import { pinCommand, pluginManifest, PluginManifestEntrySchema } from "../manifest.js";
import { satisfies } from "../semver.js";

describe("plugins.manifest.json (PANT-3931)", () => {
  const manifest = pluginManifest();

  it("lists every first-class slot from the issue", () => {
    expect(manifest.plugins.map((p) => p.id)).toEqual(expect.arrayContaining([
      "plugin.portunus", "plugin.mnemosyne", "plugin.cardea", "plugin.rolodex",
      "plugin.funnel.dealframe", "plugin.funnel.hubspot", "plugin.funnel.lavender",
    ]));
  });

  it("pins each installable plugin inside its own range, with an install command naming the pin", () => {
    for (const p of manifest.plugins.filter((x) => x.probe.kind === "cli" || x.probe.kind === "http")) {
      expect(p.pinned, p.id).toBeTruthy();
      expect(satisfies(p.pinned!, p.compatible!), p.id).toBe(true);
      expect(pinCommand(p), p.id).toContain(p.pinned!);
    }
  });

  it("marks Portunus as the P0 official plugin", () => {
    const portunus = manifest.plugins.find((p) => p.id === "plugin.portunus")!;
    expect(portunus).toMatchObject({ origin: "official", priority: "P0", probe: { kind: "cli", command: "portunus" } });
  });

  const valid = {
    id: "plugin.example", name: "Example", role: "Invented", origin: "community",
    compatible: ">=1.0.0 <2.0.0", pinned: "1.2.0", probe: { kind: "cli", command: "example", args: ["--version"] },
    setup: ["Install it."],
  };

  it("accepts a well-formed entry", () => {
    expect(PluginManifestEntrySchema.safeParse(valid).success).toBe(true);
  });

  it.each([
    ["a pin outside its range", { pinned: "2.1.0" }],
    ["a range without a pin", { pinned: undefined }],
    ["a malformed range", { compatible: ">>1" }],
    ["a command with a path", { probe: { kind: "cli", command: "/usr/bin/example", args: [] } }],
    ["a command with shell", { probe: { kind: "cli", command: "example;rm", args: [] } }],
    ["an id outside plugin.*", { id: "example" }],
  ])("rejects %s", (_label, change) => {
    expect(PluginManifestEntrySchema.safeParse({ ...valid, ...change }).success).toBe(false);
  });

  it("rejects an installable plugin with no pin at all", () => {
    expect(PluginManifestEntrySchema.safeParse({ ...valid, compatible: undefined, pinned: undefined }).success).toBe(false);
  });
});
