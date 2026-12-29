// Focus presets for the setup picker (`focus-presets-and-board-gaps` story,
// universal-work-modes epic, PANT-3981). A focus preset is a starting point
// for a kind of search, NOT an app mode: it is plain data the config UI
// copies into the owner's draft config (sources to turn on, `needs`
// defaults, role templates to offer). Nothing stores which preset was
// picked, and no core code may branch on a preset id. Once Save writes the
// draft, the config is ordinary config, indistinguishable from one written
// by hand. `__tests__/focus-presets.test.ts` holds a test that fails if any
// other `src/lib` file mentions a preset id.
//
// Like `role-templates.ts`, this file lives in `src/lib`, so it stays
// generic (see docs/ARCHITECTURE.md's core/user-layer boundary): no rates,
// no towns, no titles of one person's search. The only numeric default is
// a starting radius for in-person work, which the owner edits before Save.
//
// Several presets can be picked at once. `combineFocusPresets()` merges
// them: sources are unioned, and when two presets set the same `needs`
// field differently the stricter value wins, with one exception decided in
// the epic's grill (item 7): picking an in-person preset (one that sets
// `radiusMiles`) turns `remoteOnly` off, and the radius then applies only to
// gigs that are not remote (matching/gate.ts's `distance` rule). Each
// conflict comes back as a note the UI shows, so the owner sees which value
// won and why.
//
// To add a preset: append a `FocusPreset` to `FOCUS_PRESETS` with a unique
// id. Its `sourceIds` must be ids in `KNOWN_SOURCES` and its
// `roleTemplateIds` ids in `ROLE_TEMPLATES` (both checked by the tests). No
// other file needs to change: the picker renders this array.
import type { Needs } from "../types.js";

/** The `needs` fields a preset may set. Rates, hours and regions stay the owner's own. */
export type FocusNeedsDefaults = Partial<Pick<Needs, "remoteOnly" | "freshStageOnly" | "radiusMiles">>;

export interface FocusPreset {
  /** Stable, unique key; only the picker and this module ever read it. */
  id: string;
  label: string;
  /** One sentence shown under the label in the picker. */
  description: string;
  /** Registered source ids (`KNOWN_SOURCES`) this preset turns on. */
  sourceIds: string[];
  needs: FocusNeedsDefaults;
  /** `ROLE_TEMPLATES` ids the picker offers once this preset is picked. */
  roleTemplateIds: string[];
}

// Monster requires separate permission for automated reads. See MONSTER_SPEC.
export const FOCUS_PRESETS: FocusPreset[] = [
  {
    id: "focus-fractional-contract",
    label: "Fractional & Contract",
    description: "Part-time leadership and contract work on the fractional marketplaces, remote by default.",
    sourceIds: ["braintrust", "gofractional", "ateam", "fractionaljobs", "fractionus", "fractionalfinders", "axialsearch"],
    needs: { remoteOnly: true, freshStageOnly: true },
    roleTemplateIds: ["fractional-cto", "fractional-coo", "fractional-cfo", "fractional-cmo", "fractional-cpo"],
  },
  {
    id: "focus-full-time-boards",
    label: "Full-Time & Major Boards",
    description: "Salaried roles on the large job boards and remote-job lists.",
    sourceIds: ["linkedin", "indeed", "ziprecruiter", "glassdoor", "dice", "builtin", "wellfound", "remotive", "himalayas", "weworkremotely"],
    needs: { remoteOnly: false, freshStageOnly: true },
    roleTemplateIds: ["software-engineer", "product-manager", "data-analytics", "sales-account-exec", "marketing-professional", "customer-success", "operations-manager"],
  },
  {
    id: "focus-local-in-person",
    label: "Local & In-Person",
    description: "On-site and hourly work near your home base, on the boards that list local openings and on local employers' own careers pages.",
    sourceIds: ["indeed", "ziprecruiter", "simplyhired", "jooble", "lensa", "local-openings"],
    needs: { remoteOnly: false, radiusMiles: 25 },
    roleTemplateIds: ["general-part-time", "customer-success", "operations-manager"],
  },
];

/** One `needs` field the picked presets disagreed on, and the value that won. */
export interface FocusConflictNote {
  field: keyof FocusNeedsDefaults;
  value: boolean | number;
  /** Plain sentence for the UI, e.g. "Remote only: off, because Local & In-Person is picked …". */
  message: string;
}

export interface CombinedFocus {
  /** Union of the picked presets' source ids, in first-seen order. */
  sourceIds: string[];
  needs: FocusNeedsDefaults;
  /** Union of the picked presets' role template ids, in first-seen order. */
  roleTemplateIds: string[];
  notes: FocusConflictNote[];
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function labels(presets: FocusPreset[]): string {
  return presets.map((p) => p.label).join(" and ");
}

/**
 * Merges the picked presets (unknown ids are ignored) into one set of draft
 * changes. Pure; the caller applies the result to its draft and nothing is
 * written until the owner saves.
 */
export function combineFocusPresets(ids: readonly string[]): CombinedFocus {
  const picked = FOCUS_PRESETS.filter((p) => ids.includes(p.id));
  const needs: FocusNeedsDefaults = {};
  const notes: FocusConflictNote[] = [];

  // radiusMiles: the smallest radius is the strictest.
  const withRadius = picked.filter((p) => p.needs.radiusMiles !== undefined);
  if (withRadius.length) {
    const radius = Math.min(...withRadius.map((p) => p.needs.radiusMiles!));
    needs.radiusMiles = radius;
    if (new Set(withRadius.map((p) => p.needs.radiusMiles)).size > 1) {
      const winner = withRadius.find((p) => p.needs.radiusMiles === radius)!;
      notes.push({ field: "radiusMiles", value: radius, message: `Radius: ${radius} mi from ${winner.label}, the smallest of the picked presets.` });
    }
  }

  // remoteOnly: on is stricter, except that an in-person preset turns it off (grill item 7).
  const remote = picked.filter((p) => p.needs.remoteOnly !== undefined);
  if (remote.length) {
    const wantsRemote = remote.filter((p) => p.needs.remoteOnly === true);
    if (withRadius.length) {
      needs.remoteOnly = false;
      if (wantsRemote.length) {
        notes.push({
          field: "remoteOnly",
          value: false,
          message: `Remote only: off, because ${labels(withRadius)} looks for in-person work. Remote gigs still pass; the ${needs.radiusMiles} mi radius applies only to gigs that are not remote. (${labels(wantsRemote)} asked for remote only.)`,
        });
      }
    } else {
      needs.remoteOnly = wantsRemote.length > 0;
      if (wantsRemote.length && wantsRemote.length < remote.length) {
        notes.push({ field: "remoteOnly", value: true, message: `Remote only: on, from ${labels(wantsRemote)}; it is the stricter value.` });
      }
    }
  }

  // freshStageOnly: on is stricter.
  const fresh = picked.filter((p) => p.needs.freshStageOnly !== undefined);
  if (fresh.length) {
    const wantsFresh = fresh.filter((p) => p.needs.freshStageOnly === true);
    needs.freshStageOnly = wantsFresh.length > 0;
    if (wantsFresh.length && wantsFresh.length < fresh.length) {
      notes.push({ field: "freshStageOnly", value: true, message: `Fresh listings only: on, from ${labels(wantsFresh)}; it is the stricter value.` });
    }
  }

  return {
    sourceIds: unique(picked.flatMap((p) => p.sourceIds)),
    needs,
    roleTemplateIds: unique(picked.flatMap((p) => p.roleTemplateIds)),
    notes,
  };
}
