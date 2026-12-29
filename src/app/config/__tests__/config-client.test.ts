// Tests for src/app/config/config-client.tsx's isSourceSaved() -- real bug,
// live-reproduced 2026-09-10 (owner's own BTG dogfood session): every
// Capture Login Server Action reads the SAVED config.json, never this
// page's in-memory draft -- a source added via "Add from a preset" but not
// yet persisted via "Save config" produced a confusing, developer-aimed
// error ("no login URL registered... see src/lib/sources/origins.ts")
// instead of a clear "save first" message. ConfigClient itself is a Client
// Component with hooks and this repo has no React Testing Library/jsdom
// setup (see today-client.test.ts's own header comment for this project's
// established convention) -- isSourceSaved() is exported specifically so
// this exact condition is testable without rendering the component.
import { describe, expect, it } from "vitest";
import { blankConfig } from "../config-data";
import { firstSearchProfile, applyFocusPresets, applyRoleTemplate, configToDraft, draftToEdits, isSourceSaved } from "../config-client.js";
import { combineFocusPresets, FOCUS_PRESETS } from "@/lib/config/focus-presets";
import { ROLE_TEMPLATES } from "@/lib/config/role-templates";
import { ConfigSchema } from "@/lib/config/schema";
import type { Config, SourceConfig } from "@/lib/types";

describe("isSourceSaved", () => {
  const savedSources: SourceConfig[] = [
    { id: "builtin", enabled: true },
    { id: "gofractional", enabled: true, settings: { sessionStatePath: "/fake/gf.json" } },
  ];

  it("returns true for a source that exists in the server-loaded, persisted config", () => {
    expect(isSourceSaved(savedSources, "gofractional")).toBe(true);
  });

  it("returns false for a source only in the draft -- e.g. just added from a preset, not yet saved (the real BTG bug)", () => {
    expect(isSourceSaved(savedSources, "btg")).toBe(false);
  });

  it("returns false against an empty persisted config (a brand-new source added before ever saving anything)", () => {
    expect(isSourceSaved([], "btg")).toBe(false);
  });
});

// PANT-3981: the focus-preset picker changes the draft only; Save writes
// ordinary config (no preset id, no mode), and conflicts say which value won.
describe("applyFocusPresets / applyRoleTemplate", () => {
  const base: Config = {
    profile: { name: "Pat Example", roles: [], skills: [], timezone: "UTC" },
    groups: [
      {
        id: "group-1",
        label: "Search 1",
        needs: {
          engagementProfiles: [{ id: "any", label: "Any", types: ["full-time"], minRate: 1, highRate: 2, rateUnit: "year" }],
          freshStageOnly: false,
          remoteOnly: false,
          locations: ["Larkfield"],
        },
      },
    ],
    sources: [{ id: "indeed", enabled: false }],
  } as unknown as Config;
  const byLabel = (label: string) => FOCUS_PRESETS.find((p) => p.label.startsWith(label))!.id;

  it.each(["hour", "year"] as const)("saves a first-run draft with the owner's %s limits", (unit) => {
    const initial = blankConfig();
    const { draft } = applyFocusPresets(configToDraft(initial), [byLabel("Local")]);
    const group = draft.groups[0]!;
    expect(group.needs.engagementProfiles).toEqual([]);
    const minimum = unit === "hour" ? "20" : "42000";
    group.needs.engagementProfiles = [firstSearchProfile(unit, minimum, unit === "hour" ? "30" : "")];
    const combined = applyFocusPresets(draft, [byLabel("Full-Time"), byLabel("Local")]);
    const saved = ConfigSchema.parse(draftToEdits(combined.draft));
    expect(saved.groups[0]!.needs.radiusMiles).toBe(25);
    const [profile] = saved.groups[0]!.needs.engagementProfiles;
    expect(profile).toMatchObject({ rateUnit: unit, minRate: Number(minimum), highRate: Number(minimum) });
    expect(profile!.maxHours).toBe(unit === "hour" ? 30 : undefined);
    expect(profile!.maxHoursAtHighRate).toBe(profile!.maxHours);
    expect(initial.groups[0]!.needs.engagementProfiles).toEqual([]);
  });

  it("unions sources, sets needs on every group, and saves as valid ordinary config", () => {
    const draft = configToDraft(base);
    const ids = [byLabel("Fractional"), byLabel("Local")];
    const { draft: next, notes } = applyFocusPresets(draft, ids);
    const combined = combineFocusPresets(ids);

    expect(next.sources.find((s) => s.id === "indeed")?.enabled).toBe(true);
    expect(next.sources.filter((s) => s.id === "indeed")).toHaveLength(1);
    for (const id of combined.sourceIds) expect(next.sources.some((s) => s.id === id && s.enabled)).toBe(true);
    expect(next.groups[0]!.needs).toMatchObject({ remoteOnly: false, freshStageOnly: true, radiusMiles: "25", locations: ["Larkfield"] });
    expect(notes.map((n) => n.field)).toContain("remoteOnly");
    expect(draft.sources.find((s) => s.id === "indeed")?.enabled).toBe(false); // the input draft is untouched

    const saved = { ...base, ...draftToEdits(next) };
    const parsed = ConfigSchema.safeParse(saved);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(parsed.data!.groups[0]!.needs).toMatchObject({ radiusMiles: 25, locations: ["Larkfield"], remoteOnly: false });
    const text = JSON.stringify(saved);
    for (const preset of FOCUS_PRESETS) expect(text).not.toContain(preset.id);
    expect(text).not.toMatch(/focus|preset/i);
  });

  it("a plain save keeps a saved radius and locations (no silent drop)", () => {
    const withRadius = { ...base, groups: [{ ...base.groups[0]!, needs: { ...base.groups[0]!.needs, radiusMiles: 40 } }] } as Config;
    const saved = ConfigSchema.parse({ ...withRadius, ...draftToEdits(configToDraft(withRadius)) });
    expect(saved.groups[0]!.needs).toMatchObject({ radiusMiles: 40, locations: ["Larkfield"] });
    expect(ConfigSchema.parse({ ...base, ...draftToEdits(configToDraft(base)) }).groups[0]!.needs.radiusMiles).toBeUndefined();
  });

  it("merges a role template into a group's role area without duplicates", () => {
    const group = configToDraft(base).groups[0]!;
    const template = ROLE_TEMPLATES[0]!;
    const once = applyRoleTemplate(group, template.id);
    expect(once.roleArea.enabled).toBe(true);
    expect(once.roleArea.coreTitles).toEqual(template.config.coreTitles);
    expect(applyRoleTemplate(once, template.id).roleArea).toEqual(once.roleArea);
    expect(applyRoleTemplate(group, "no-such-template")).toBe(group);
  });
});
