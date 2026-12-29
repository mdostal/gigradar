import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { combineFocusPresets, FOCUS_PRESETS } from "../focus-presets.js";
import { ROLE_TEMPLATES } from "../role-templates.js";
import { ConfigSchema, NeedsSchema } from "../schema.js";
import { KNOWN_SOURCES } from "../../sources/origins.js";

const FRACTIONAL = "focus-fractional-contract";
const FULL_TIME = "focus-full-time-boards";
const LOCAL = "focus-local-in-person";

/** An ordinary config built from one preset, the way the picker fills a blank draft. */
function configFrom(ids: string[]) {
  const combined = combineFocusPresets(ids);
  const templates = ROLE_TEMPLATES.filter((t) => combined.roleTemplateIds.includes(t.id));
  return {
    profile: { name: "Sample Owner", roles: [], skills: [], timezone: "UTC" },
    groups: [{
      id: "search-1",
      label: "Search 1",
      needs: {
        engagementProfiles: [{ id: "any", label: "Any", types: ["full-time"], minRate: 1, highRate: 2, rateUnit: "year" }],
        freshStageOnly: false,
        remoteOnly: false,
        ...combined.needs,
      },
      roleArea: {
        coreTitles: templates.flatMap((t) => t.config.coreTitles),
        keywords: templates.flatMap((t) => t.config.keywords),
        redKeywords: templates.flatMap((t) => t.config.redKeywords),
      },
    }],
    sources: combined.sourceIds.map((id) => ({ id, enabled: true, settings: {} })),
  };
}

describe("FOCUS_PRESETS", () => {
  it("has the three presets with unique ids", () => {
    expect(FOCUS_PRESETS.map((p) => p.label)).toEqual(["Fractional & Contract", "Full-Time & Major Boards", "Local & In-Person"]);
    expect(new Set(FOCUS_PRESETS.map((p) => p.id)).size).toBe(FOCUS_PRESETS.length);
  });

  it.each(FOCUS_PRESETS.map((p) => [p.id, p] as const))("%s validates against the config schema", (id) => {
    const parsed = ConfigSchema.safeParse(configFrom([id]));
    expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
  });

  it.each(FOCUS_PRESETS.map((p) => [p.id, p] as const))("%s only names registered sources and existing role templates", (_id, preset) => {
    const known = new Set(KNOWN_SOURCES.map((s) => s.id));
    const templates = new Set(ROLE_TEMPLATES.map((t) => t.id));
    expect(preset.sourceIds.length).toBeGreaterThan(0);
    expect(preset.roleTemplateIds.length).toBeGreaterThan(0);
    for (const id of preset.sourceIds) expect(known, id).toContain(id);
    for (const id of preset.roleTemplateIds) expect(templates, id).toContain(id);
    expect(new Set(preset.sourceIds).size).toBe(preset.sourceIds.length);
  });

  it.each(FOCUS_PRESETS.map((p) => [p.id, p] as const))("%s holds no personal criteria", (_id, preset) => {
    // Only the generic switches and a starting radius; never rates, hours, regions or a home base.
    for (const key of Object.keys(preset.needs)) expect(["remoteOnly", "freshStageOnly", "radiusMiles"]).toContain(key);
    expect(Object.keys(preset).sort()).toEqual(["description", "id", "label", "needs", "roleTemplateIds", "sourceIds"]);
    expect(NeedsSchema.partial().strict().safeParse(preset.needs).success).toBe(true);
  });
});

describe("combineFocusPresets", () => {
  it("returns one preset's data unchanged, with no notes", () => {
    const local = FOCUS_PRESETS.find((p) => p.id === LOCAL)!;
    expect(combineFocusPresets([LOCAL])).toEqual({ sourceIds: local.sourceIds, needs: local.needs, roleTemplateIds: local.roleTemplateIds, notes: [] });
  });

  it("is empty for no presets and ignores unknown ids", () => {
    expect(combineFocusPresets([])).toEqual({ sourceIds: [], needs: {}, roleTemplateIds: [], notes: [] });
    expect(combineFocusPresets(["not-a-preset"]).sourceIds).toEqual([]);
  });

  it("unions sources and role templates without duplicates", () => {
    const combined = combineFocusPresets([FULL_TIME, LOCAL]);
    expect(new Set(combined.sourceIds).size).toBe(combined.sourceIds.length);
    for (const id of ["linkedin", "dice", "simplyhired", "indeed"]) expect(combined.sourceIds).toContain(id);
    expect(combined.sourceIds).not.toContain("monster"); // requires separate authorization
    expect(combined.roleTemplateIds).toContain("general-part-time");
    expect(combined.roleTemplateIds).toContain("software-engineer");
  });

  it("turns remoteOnly off when Local is picked with Fractional, and says why", () => {
    const combined = combineFocusPresets([FRACTIONAL, LOCAL]);
    expect(combined.needs).toEqual({ remoteOnly: false, radiusMiles: 25, freshStageOnly: true });
    expect(combined.notes).toHaveLength(1);
    expect(combined.notes[0]).toMatchObject({ field: "remoteOnly", value: false });
    expect(combined.notes[0]!.message).toContain("Local & In-Person");
    expect(combined.notes[0]!.message).toContain("applies only to gigs that are not remote");
  });

  it("keeps the stricter remoteOnly when no in-person preset is picked", () => {
    const combined = combineFocusPresets([FRACTIONAL, FULL_TIME]);
    expect(combined.needs.remoteOnly).toBe(true);
    expect(combined.notes.map((n) => n.field)).toEqual(["remoteOnly"]);
    expect(combined.notes[0]!.message).toContain("Fractional & Contract");
  });

  it("validates as config when every preset is picked", () => {
    expect(ConfigSchema.safeParse(configFrom(FOCUS_PRESETS.map((p) => p.id))).success).toBe(true);
  });
});

// Grill item 1: presets are data, never modes. No file outside the preset
// module, its tests and the config UI (src/app/config) may import it, and no file outside the
// module and its tests may name a preset id (the UI renders FOCUS_PRESETS).
describe("preset boundary", () => {
  const SRC = path.resolve(__dirname, "../../..");
  const MODULE = path.join(SRC, "lib/config/focus-presets.ts");
  const UI = path.join(SRC, "app/config/config-client.tsx");
  const TESTS = path.join(SRC, "lib/config/__tests__");

  function sourceFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === "node_modules" ? [] : sourceFiles(full);
      return /\.(ts|tsx|js|mjs)$/.test(e.name) ? [full] : [];
    });
  }

  const files = sourceFiles(SRC).filter((f) => f !== MODULE && !f.startsWith(TESTS + path.sep + "focus-presets"));

  it("no code outside the preset module names a preset id", () => {
    const offenders = files.filter((f) => {
      const text = fs.readFileSync(f, "utf8");
      return FOCUS_PRESETS.some((p) => text.includes(p.id));
    });
    expect(offenders.map((f) => path.relative(SRC, f))).toEqual([]);
  });

  it("only the config UI (and its tests) imports the preset module; src/lib never does", () => {
    const importers = files.filter((f) => /from\s+["'][^"']*focus-presets(\.js)?["']/.test(fs.readFileSync(f, "utf8")));
    expect(importers).toContain(UI);
    const outsideConfigUi = importers.filter((f) => !f.startsWith(path.join(SRC, "app/config") + path.sep));
    expect(outsideConfigUi.map((f) => path.relative(SRC, f))).toEqual([]);
  });
});
