import { describe, expect, it } from "vitest";
import type { EngagementProfile, Gig, Needs, Profile, RoleAreaConfig } from "../../types.js";
import { effectiveEngagementType, explainGate, explainProfileMismatch, gate } from "../gate.js";

function makeGig(overrides: Partial<Gig> = {}): Gig {
  return {
    sourceId: "test-source",
    externalId: "1",
    title: "Fractional CTO",
    url: "https://example.test/1",
    ...overrides,
  };
}

const EMPTY_PROFILE: Profile = { name: "Test User", roles: [], skills: [], timezone: "UTC" };

const FRACTIONAL_CONTRACT_PROFILE: EngagementProfile = {
  id: "fractional-contract",
  label: "Fractional/contract",
  types: ["contract", "fractional"],
  minRate: 250,
  highRate: 300,
  maxHours: 20,
  maxHoursAtHighRate: 40,
  rateUnit: "hour",
};

const FULL_TIME_700K_PROFILE: EngagementProfile = {
  id: "full-time-700k",
  label: "Full-time (700k+)",
  types: ["full-time"],
  minRate: 700_000,
  highRate: 900_000,
  rateUnit: "year",
};

const CTH_PROFILE: EngagementProfile = {
  id: "cth",
  label: "Contract-to-hire",
  types: ["contract-to-hire"],
  minRate: 200,
  highRate: 220,
  maxHours: 40,
  maxHoursAtHighRate: 40,
  rateUnit: "hour",
};

function makeNeeds(engagementProfiles: EngagementProfile[], overrides: Partial<Needs> = {}): Needs {
  return { engagementProfiles, freshStageOnly: false, remoteOnly: false, ...overrides };
}

describe("effectiveEngagementType", () => {
  it("contractToHire === true takes priority over employmentType", () => {
    const gig = makeGig({ contractToHire: true, employmentType: "full-time" });
    expect(effectiveEngagementType(gig)).toBe("contract-to-hire");
  });

  it("falls back to the explicit employmentType signal when contractToHire isn't set", () => {
    const gig = makeGig({ employmentType: "full-time" });
    expect(effectiveEngagementType(gig)).toBe("full-time");
  });

  it("infers 'full-time' from a $/year rate when there's no other signal", () => {
    const gig = makeGig({ rate: { min: 150_000, unit: "year" } });
    expect(effectiveEngagementType(gig)).toBe("full-time");
  });

  it("returns undefined when there's no signal at all (hourly or unpriced listing)", () => {
    expect(effectiveEngagementType(makeGig())).toBeUndefined();
    expect(effectiveEngagementType(makeGig({ rate: { min: 200, unit: "hour" } }))).toBeUndefined();
  });
});

describe("gate: the user's own worked example (fractional @ $250/hr, full-time only above $700k)", () => {
  const needs = makeNeeds([FRACTIONAL_CONTRACT_PROFILE, FULL_TIME_700K_PROFILE]);

  it("a $260/hr contract gig clears the fractional/contract profile", () => {
    const gig = makeGig({ rate: { min: 260, unit: "hour" }, weeklyHours: 15 });
    const result = gate(gig, needs, EMPTY_PROFILE);
    expect(result.pass).toBe(true);
    expect(result.matchedProfiles).toEqual(["fractional-contract"]);
  });

  it("a $500,000/yr full-time listing is EXCLUDED -- doesn't clear the $700k floor, and no other profile covers full-time", () => {
    const gig = makeGig({ rate: { min: 500_000, unit: "year" } });
    const result = gate(gig, needs, EMPTY_PROFILE);
    expect(result.pass).toBe(false);
    expect(result.matchedProfiles).toEqual([]);
    expect(result.reasons.some((r) => r.includes("500,000") && r.includes("700,000"))).toBe(true);
  });

  it("a $750,000/yr full-time listing clears the full-time-700k profile", () => {
    const gig = makeGig({ rate: { min: 750_000, unit: "year" } });
    const result = gate(gig, needs, EMPTY_PROFILE);
    expect(result.pass).toBe(true);
    expect(result.matchedProfiles).toEqual(["full-time-700k"]);
  });
});

describe("gate: multi-match -- a gig can clear more than one profile at once", () => {
  it("marks every profile a gig clears, not just the first", () => {
    const needs = makeNeeds([FRACTIONAL_CONTRACT_PROFILE, CTH_PROFILE]);
    // contractToHire=true makes the effective type "contract-to-hire" ONLY
    // (see effectiveEngagementType's priority order) -- so only the CTH
    // profile is applicable here, not the fractional/contract one. This
    // test instead proves multi-match via two profiles that share a type.
    const sharedTypeProfileA: EngagementProfile = { ...FRACTIONAL_CONTRACT_PROFILE, id: "profile-a", minRate: 200 };
    const sharedTypeProfileB: EngagementProfile = { ...FRACTIONAL_CONTRACT_PROFILE, id: "profile-b", minRate: 240 };
    const multiNeeds = makeNeeds([sharedTypeProfileA, sharedTypeProfileB]);
    const gig = makeGig({ rate: { min: 260, unit: "hour" }, weeklyHours: 10 });
    const result = gate(gig, multiNeeds, EMPTY_PROFILE);
    expect(result.pass).toBe(true);
    expect(result.matchedProfiles.sort()).toEqual(["profile-a", "profile-b"]);
  });
});

describe("gate: contract-to-hire routes to its own profile, distinct from plain contract/fractional", () => {
  const needs = makeNeeds([FRACTIONAL_CONTRACT_PROFILE, CTH_PROFILE]);

  it("a contractToHire=true gig at $210/hr clears the CTH profile even though it's below the fractional profile's floor", () => {
    const gig = makeGig({ contractToHire: true, rate: { min: 210, unit: "hour" }, weeklyHours: 30 });
    const result = gate(gig, needs, EMPTY_PROFILE);
    expect(result.pass).toBe(true);
    expect(result.matchedProfiles).toEqual(["cth"]);
  });

  it("a contractToHire=true gig is excluded entirely when no profile accepts 'contract-to-hire'", () => {
    const gig = makeGig({ contractToHire: true, rate: { min: 260, unit: "hour" } });
    const result = gate(gig, makeNeeds([FRACTIONAL_CONTRACT_PROFILE]), EMPTY_PROFILE);
    expect(result.pass).toBe(false);
    expect(result.reasons.some((r) => r.includes('"contract-to-hire" not accepted'))).toBe(true);
  });
});

describe("gate: BuiltIn's real employmentType signal (FULL_TIME -> 'full-time')", () => {
  it("an explicit employmentType routes the same as inferring from a $/year rate", () => {
    const gig = makeGig({ employmentType: "full-time", rate: { min: 750_000, unit: "year" } });
    const result = gate(gig, makeNeeds([FULL_TIME_700K_PROFILE]), EMPTY_PROFILE);
    expect(result.pass).toBe(true);
    expect(result.matchedProfiles).toEqual(["full-time-700k"]);
  });
});

describe("gate: unknown engagement type falls back to hourly profiles (backward compatible with pre-profile behavior)", () => {
  const needs = makeNeeds([FRACTIONAL_CONTRACT_PROFILE, FULL_TIME_700K_PROFILE]);

  it("an unpriced, unlabeled gig passes permissively against the hourly profile, same as before this feature existed", () => {
    const gig = makeGig();
    const result = gate(gig, needs, EMPTY_PROFILE);
    expect(result.pass).toBe(true);
    expect(result.matchedProfiles).toEqual(["fractional-contract"]);
    expect(result.reasons.some((r) => r.includes("rate not published"))).toBe(true);
  });

  it("an hourly-priced but unlabeled gig is never checked against the full-time profile", () => {
    const gig = makeGig({ rate: { min: 260, unit: "hour" } });
    const result = gate(gig, needs, EMPTY_PROFILE);
    expect(result.matchedProfiles).toEqual(["fractional-contract"]);
  });
});

describe("gate: hours cap is per-profile", () => {
  it("weeklyHours over the matched profile's cap fails, even though the rate clears", () => {
    const gig = makeGig({ rate: { min: 260, unit: "hour" }, weeklyHours: 30 }); // 260 < highRate(300) -> capped at maxHours(20)
    const result = gate(gig, makeNeeds([FRACTIONAL_CONTRACT_PROFILE]), EMPTY_PROFILE);
    expect(result.pass).toBe(false);
    expect(result.matchedProfiles).toEqual([]);
  });

  it("a high-enough rate unlocks the higher hours cap", () => {
    const gig = makeGig({ rate: { min: 300, unit: "hour" }, weeklyHours: 35 }); // >= highRate(300) -> capped at maxHoursAtHighRate(40)
    const result = gate(gig, makeNeeds([FRACTIONAL_CONTRACT_PROFILE]), EMPTY_PROFILE);
    expect(result.pass).toBe(true);
    expect(result.matchedProfiles).toEqual(["fractional-contract"]);
  });
});

describe("gate: other checks are unaffected by the engagement-profiles rewrite", () => {
  it("freshStageOnly still excludes a stale gig", () => {
    const gig = makeGig({ rate: { min: 260, unit: "hour" }, stage: "stale" });
    const needs = makeNeeds([FRACTIONAL_CONTRACT_PROFILE], { freshStageOnly: true });
    const result = gate(gig, needs, EMPTY_PROFILE);
    expect(result.pass).toBe(false);
    expect(result.reasons.some((r) => r.includes('stage "stale" not fresh'))).toBe(true);
  });

  it("remoteOnly still excludes a non-remote gig", () => {
    const gig = makeGig({ rate: { min: 260, unit: "hour" }, remote: false });
    const needs = makeNeeds([FRACTIONAL_CONTRACT_PROFILE], { remoteOnly: true });
    const result = gate(gig, needs, EMPTY_PROFILE);
    expect(result.pass).toBe(false);
    expect(result.reasons.some((r) => r.includes("not remote"))).toBe(true);
  });

  it("role/skill fit still gates on zero keyword overlap", () => {
    const gig = makeGig({ rate: { min: 260, unit: "hour" }, title: "Warehouse Associate", description: "" });
    const profile: Profile = { name: "Test User", roles: ["Fractional CTO"], skills: ["Kubernetes"], timezone: "UTC" };
    const result = gate(gig, makeNeeds([FRACTIONAL_CONTRACT_PROFILE]), profile);
    expect(result.pass).toBe(false);
    expect(result.reasons.some((r) => r.includes("no role/skill keyword match"))).toBe(true);
    // Still records the profile match even though the overall gate fails on fit --
    // matchedProfiles reflects rate/hours/type clearance specifically, not the final pass/fail.
    expect(result.matchedProfiles).toEqual(["fractional-contract"]);
  });
});

describe("gate: no applicable profile at all produces a clear, distinct reason from 'rate too low'", () => {
  it("a full-time gig with zero full-time profiles configured names the type in the failure reason", () => {
    const gig = makeGig({ employmentType: "full-time", rate: { min: 750_000, unit: "year" } });
    const result = gate(gig, makeNeeds([FRACTIONAL_CONTRACT_PROFILE]), EMPTY_PROFILE);
    expect(result.pass).toBe(false);
    expect(result.reasons.some((r) => r.includes('"full-time" not accepted by any configured profile'))).toBe(true);
  });
});

// gate-fit-check-too-strict epic (gate-uses-role-area-tier-for-fit story).
// Real, live bug: fitScore()'s literal profile.roles/skills phrase-overlap
// check was the ONLY way to clear the fit requirement, hard-rejecting a
// gig whose SAME group's own roleArea already, correctly tiered it
// GREEN/YELLOW (e.g. "Chief Technology Officer" vs. the profile's own
// "Fractional CTO" -- no literal substring overlap, but obviously the same
// role). These tests prove the fix is additive-only: a newly-passing case
// (roleArea backs the fit), a still-correctly-failing case (roleArea's own
// redKeywords also reject it), and byte-identical old-call-shape behavior
// when roleArea is omitted entirely.
describe("gate: roleArea as an alternative way to satisfy the role/skill fit check (additive, never a replacement)", () => {
  // Deliberately no literal overlap with "Chief Technology Officer" --
  // fitScore() must return 0 here so these tests actually exercise the new
  // roleArea path rather than accidentally passing via the old check.
  const NO_LITERAL_OVERLAP_PROFILE: Profile = {
    name: "Test User",
    roles: ["Fractional CTO", "Strategic CTO"],
    skills: ["Kubernetes"],
    timezone: "UTC",
  };

  it("a gig with no literal profile.roles/skills overlap PASSES when the group's own roleArea coreTitles recognize its title", () => {
    const gig = makeGig({
      title: "Chief Technology Officer",
      description: "Lead engineering for a healthtech hardware brand.",
      rate: { min: 260, unit: "hour" },
    });
    const roleArea: RoleAreaConfig = { coreTitles: ["Chief Technology Officer"], keywords: [], redKeywords: [] };

    const result = gate(gig, makeNeeds([FRACTIONAL_CONTRACT_PROFILE]), NO_LITERAL_OVERLAP_PROFILE, roleArea);

    expect(result.pass).toBe(true);
    expect(result.reasons.some((r) => r.includes("role-area tier"))).toBe(true);
    // The old, literal-overlap failure reason must NOT appear -- the
    // roleArea path is what saved this gig, not the phrase-match.
    expect(result.reasons.some((r) => r.includes("no role/skill keyword match"))).toBe(false);
  });

  it("a genuinely irrelevant gig (RED-tiered by roleArea's own redKeywords, no profile.roles/skills overlap either) still correctly FAILS", () => {
    const gig = makeGig({
      title: "Warehouse Associate",
      description: "Forklift operation and inventory management.",
      rate: { min: 260, unit: "hour" },
    });
    const roleArea: RoleAreaConfig = { coreTitles: [], keywords: [], redKeywords: ["Warehouse Associate"] };

    const result = gate(gig, makeNeeds([FRACTIONAL_CONTRACT_PROFILE]), NO_LITERAL_OVERLAP_PROFILE, roleArea);

    expect(result.pass).toBe(false);
    expect(result.reasons.some((r) => r.includes("no role/skill keyword match"))).toBe(true);
  });

  it("gate() called WITHOUT a roleArea argument at all behaves byte-identically to before this story (old call shape, still fails on fit)", () => {
    const gig = makeGig({
      title: "Chief Technology Officer",
      description: "Lead engineering for a healthtech hardware brand.",
      rate: { min: 260, unit: "hour" },
    });

    const result = gate(gig, makeNeeds([FRACTIONAL_CONTRACT_PROFILE]), NO_LITERAL_OVERLAP_PROFILE);

    expect(result.pass).toBe(false);
    expect(result.reasons.some((r) => r.includes("no role/skill keyword match"))).toBe(true);
  });

  it("a roleArea that tiers YELLOW (e.g. an empty/unconfigured one -- no coreTitles/keywords/redKeywords at all) does NOT save the gig -- tier() returns YELLOW just as readily for 'no roleArea keywords configured' as for a genuinely unrecognized gig, so treating YELLOW as a pass here would rubber-stamp every gig for any group that hasn't filled in roleArea keywords, silently defeating the fit check entirely. Only an ACTIVE, POSITIVE 'green' match may save it.", () => {
    const gig = makeGig({
      title: "Chief Technology Officer",
      rate: { min: 260, unit: "hour" },
    });
    const EMPTY_ROLE_AREA: RoleAreaConfig = { coreTitles: [], keywords: [], redKeywords: [] };

    const result = gate(gig, makeNeeds([FRACTIONAL_CONTRACT_PROFILE]), NO_LITERAL_OVERLAP_PROFILE, EMPTY_ROLE_AREA);

    expect(result.pass).toBe(false);
    expect(result.reasons.some((r) => r.includes("no role/skill keyword match"))).toBe(true);
  });
});

describe("explainProfileMismatch", () => {
  it("returns undefined for a gig that DID clear a profile -- nothing to explain", () => {
    const gig = makeGig({ rate: { min: 260, unit: "hour" } });
    expect(explainProfileMismatch(gig, [FRACTIONAL_CONTRACT_PROFILE])).toBeUndefined();
  });

  it("returns undefined when the gig's rate is unpublished but an applicable profile exists -- matchProfiles() itself treats that as a PASS ('rate not published — passing, confirm on the call'), so there is no mismatch to explain", () => {
    const gig = makeGig({}); // no rate/weeklyHours at all -- the real fractionus/fractionaljobs shape
    const result = explainProfileMismatch(gig, [FRACTIONAL_CONTRACT_PROFILE]);
    expect(result).toBeUndefined();
  });

  it("'rate-not-comparable': no configured profile even applies AND the gig's engagement type couldn't be determined -- the real fractionus/fractionaljobs case (no rate, no employmentType, no contractToHire, and this group's only configured profile is salaried)", () => {
    const gig = makeGig({}); // no rate, no employmentType, no contractToHire
    expect(explainProfileMismatch(gig, [FULL_TIME_700K_PROFILE])).toBe("rate-not-comparable");
  });

  it("'real-mismatch': the gig's engagement type IS known but no configured profile accepts it -- a genuine, informative mismatch, not a data-availability gap", () => {
    const gig = makeGig({ employmentType: "full-time" });
    expect(explainProfileMismatch(gig, [FRACTIONAL_CONTRACT_PROFILE])).toBe("real-mismatch");
  });

  it("'real-mismatch': an applicable profile exists and the gig's REAL, published rate genuinely failed the floor", () => {
    const gig = makeGig({ rate: { min: 50, unit: "hour" } });
    expect(explainProfileMismatch(gig, [FRACTIONAL_CONTRACT_PROFILE])).toBe("real-mismatch");
  });

  it("'real-mismatch': an applicable profile exists and the gig's real weeklyHours exceeded the cap", () => {
    const gig = makeGig({ rate: { min: 260, unit: "hour" }, weeklyHours: 50 });
    expect(explainProfileMismatch(gig, [FRACTIONAL_CONTRACT_PROFILE])).toBe("real-mismatch");
  });
});

// gate-reasons-in-dashboard story. explainGate() is the structured,
// per-rule view the dashboard renders; these pin its reason wording and
// that it never disagrees with gate()'s own verdict.
describe("explainGate", () => {
  const ruleById = <T extends { id: string }>(rules: T[], id: string) => rules.find((r) => r.id === id);

  it("rate below a profile's floor -> that profile's row fails with the concrete numbers", () => {
    const gig = makeGig({ rate: { min: 26, unit: "hour" } });
    const { pass, rules } = explainGate(gig, makeNeeds([FRACTIONAL_CONTRACT_PROFILE]), EMPTY_PROFILE);
    expect(pass).toBe(false);
    expect(ruleById(rules, "profile:fractional-contract")).toEqual({
      id: "profile:fractional-contract",
      label: "Fractional/contract",
      outcome: "fail",
      reason: "$26/hr is below your $250/hr floor",
      blocking: true,
    });
  });

  it("contract-to-hire with no profile accepting it -> engagement-type fails as 'excluded', listing the accepted types, and the other profiles show as skipped", () => {
    const gig = makeGig({ contractToHire: true, rate: { min: 300, unit: "hour" } });
    const { pass, rules } = explainGate(gig, makeNeeds([FRACTIONAL_CONTRACT_PROFILE, FULL_TIME_700K_PROFILE]), EMPTY_PROFILE);
    expect(pass).toBe(false);
    expect(ruleById(rules, "engagement-type")).toMatchObject({
      outcome: "fail",
      blocking: true,
      reason: "contract-to-hire is excluded — none of your profiles accept it (accepted: contract, fractional, full-time)",
    });
    expect(ruleById(rules, "profile:fractional-contract")).toMatchObject({ outcome: "skipped", reason: "covers contract, fractional only; this gig is contract-to-hire" });
    expect(ruleById(rules, "profile:full-time-700k")).toMatchObject({ outcome: "skipped" });
  });

  it("hours over the cap -> fail with the cap and the high-rate unlock hint", () => {
    const gig = makeGig({ rate: { min: 260, unit: "hour" }, weeklyHours: 30 });
    const { rules } = explainGate(gig, makeNeeds([FRACTIONAL_CONTRACT_PROFILE]), EMPTY_PROFILE);
    expect(ruleById(rules, "profile:fractional-contract")).toMatchObject({
      outcome: "fail",
      reason: "30 hrs/wk is over your 20 hrs/wk cap (at $300/hr+ the cap rises to 40)",
    });
  });

  it("emits one row per CONFIGURED profile (config-driven), and only emits fresh/remote rules when those Needs flags are on", () => {
    const gig = makeGig({ rate: { min: 260, unit: "hour" } });
    const off = explainGate(gig, makeNeeds([FRACTIONAL_CONTRACT_PROFILE, CTH_PROFILE]), EMPTY_PROFILE).rules.map((r) => r.id);
    expect(off).toEqual(["engagement-type", "profile:fractional-contract", "profile:cth", "role-fit"]);
    const on = explainGate(gig, makeNeeds([FRACTIONAL_CONTRACT_PROFILE], { freshStageOnly: true, remoteOnly: true }), EMPTY_PROFILE).rules.map((r) => r.id);
    expect(on).toEqual(["engagement-type", "profile:fractional-contract", "fresh-stage", "remote", "role-fit"]);
  });

  it("a failed profile is non-blocking when another profile cleared (gate still passes)", () => {
    const gig = makeGig({ rate: { min: 210, unit: "hour" }, contractToHire: true });
    const strictCth: EngagementProfile = { ...CTH_PROFILE, id: "cth-strict", label: "CTH strict", minRate: 400, highRate: 500 };
    const { pass, rules } = explainGate(gig, makeNeeds([CTH_PROFILE, strictCth]), EMPTY_PROFILE);
    expect(pass).toBe(true);
    expect(ruleById(rules, "profile:cth")).toMatchObject({ outcome: "pass" });
    expect(ruleById(rules, "profile:cth-strict")).toMatchObject({ outcome: "fail", blocking: false });
  });

  it("stale stage / not remote / no role-skill fit each fail with a concrete reason", () => {
    const gig = makeGig({ title: "Plumber", rate: { min: 260, unit: "hour" }, stage: "stale", remote: false });
    const profile: Profile = { ...EMPTY_PROFILE, roles: ["Fractional CTO"], skills: ["TypeScript"] };
    const { rules } = explainGate(gig, makeNeeds([FRACTIONAL_CONTRACT_PROFILE], { freshStageOnly: true, remoteOnly: true }), profile);
    expect(ruleById(rules, "fresh-stage")).toMatchObject({ outcome: "fail", reason: 'listing stage is "stale" — you only accept fresh listings' });
    expect(ruleById(rules, "remote")).toMatchObject({ outcome: "fail", reason: "listing is not remote — you require remote" });
    expect(ruleById(rules, "role-fit")).toMatchObject({ outcome: "fail", reason: "none of your roles/skills appear in the title or description" });
  });

  it("role-area: core title and red keyword come from the configured RoleAreaConfig; red is shown as a non-blocking fail", () => {
    const roleArea: RoleAreaConfig = { coreTitles: ["fractional cto"], keywords: [], redKeywords: ["intern"] };
    const green = explainGate(makeGig({ rate: { min: 260, unit: "hour" } }), makeNeeds([FRACTIONAL_CONTRACT_PROFILE]), EMPTY_PROFILE, roleArea);
    expect(ruleById(green.rules, "role-area")).toMatchObject({ outcome: "pass", reason: 'title matches your core title "fractional cto"' });
    const red = explainGate(makeGig({ title: "Engineering Intern", rate: { min: 260, unit: "hour" } }), makeNeeds([FRACTIONAL_CONTRACT_PROFILE]), EMPTY_PROFILE, roleArea);
    expect(ruleById(red.rules, "role-area")).toMatchObject({ outcome: "fail", blocking: false });
    expect(ruleById(red.rules, "role-area")?.reason).toContain('red keyword "intern"');
  });

  it("never disagrees with gate(): pass === gate().pass, and a failing verdict always has at least one blocking failed rule", () => {
    const needsVariants = [
      makeNeeds([FRACTIONAL_CONTRACT_PROFILE]),
      makeNeeds([FRACTIONAL_CONTRACT_PROFILE, FULL_TIME_700K_PROFILE, CTH_PROFILE], { freshStageOnly: true, remoteOnly: true }),
      makeNeeds([FULL_TIME_700K_PROFILE]),
    ];
    const gigs: Gig[] = [
      makeGig(),
      makeGig({ rate: { min: 26, unit: "hour" } }),
      makeGig({ rate: { min: 260, unit: "hour" }, weeklyHours: 35 }),
      makeGig({ rate: { min: 320, unit: "hour" }, weeklyHours: 35, remote: false }),
      makeGig({ contractToHire: true, rate: { min: 210, unit: "hour" }, stage: "stale" }),
      makeGig({ rate: { min: 800_000, unit: "year" } }),
      makeGig({ title: "Barista", rate: { min: 260, unit: "hour" } }),
    ];
    const profile: Profile = { ...EMPTY_PROFILE, roles: ["Fractional CTO"] };
    for (const needs of needsVariants) {
      for (const gig of gigs) {
        const g = gate(gig, needs, profile);
        const e = explainGate(gig, needs, profile);
        expect(e.pass).toBe(g.pass);
        expect(e.rules.some((r) => r.outcome === "fail" && r.blocking)).toBe(!g.pass);
      }
    }
  });
});

describe("an inferred engagement type adds profiles", () => {
  const YEARLY_ANY: EngagementProfile = { ...FULL_TIME_700K_PROFILE, id: "yearly-any", label: "Yearly, any type", types: ["full-time", "contract", "fractional"], minRate: 180_000, highRate: 300_000 };
  const YEARLY_PART: EngagementProfile = { ...YEARLY_ANY, id: "yearly-part", label: "Yearly part-time", types: ["fractional"] };
  const run = (gig: Partial<Gig>, profiles: EngagementProfile[]) => {
    const input = makeGig({ title: "Platform Lead", ...gig });
    return { ...gate(input, makeNeeds(profiles), EMPTY_PROFILE), rules: explainGate(input, makeNeeds(profiles), EMPTY_PROFILE).rules };
  };

  it("still rejects an hourly gig below the hourly floor when a yearly profile also accepts contracts", () => {
    for (const profiles of [[FRACTIONAL_CONTRACT_PROFILE, YEARLY_ANY], [YEARLY_ANY, FRACTIONAL_CONTRACT_PROFILE], [YEARLY_ANY]]) {
      expect(run({ rate: { min: 60, unit: "hour" } }, profiles)).toMatchObject({ pass: false, matchedProfiles: [] });
      expect(run({ title: "Fractional Lead", rate: { min: 60, unit: "hour" } }, profiles)).toMatchObject({ pass: false, matchedProfiles: [] });
    }
  });

  it("tries a fractional title with yearly pay against yearly fractional profiles too, and says why", () => {
    const result = run({ title: "Fractional Lead", rate: { min: 200_000, unit: "year" } }, [YEARLY_PART, FULL_TIME_700K_PROFILE]);
    expect(result).toMatchObject({ pass: true, matchedProfiles: ["yearly-part"] });
    const reason = result.rules.find((r) => r.id === "engagement-type")!.reason;
    expect(reason).toContain("full-time is accepted by: Full-time (700k+)");
    expect(reason).toContain("type inferred from title as fractional, also checked against: Yearly part-time");
    // Same words with a stated type: nothing is guessed.
    expect(run({ title: "Fractional Lead", employmentType: "full-time", rate: { min: 200_000, unit: "year" } }, [YEARLY_PART, FULL_TIME_700K_PROFILE]).pass).toBe(false);
  });

  it("tries an added profile when no pay is posted", () => {
    const result = run({ title: "Fractional Lead" }, [YEARLY_PART]);
    expect(result).toMatchObject({ pass: true, matchedProfiles: ["yearly-part"] });
    expect(result.rules.find((r) => r.id === "engagement-type")!.reason).toBe("type inferred from title as fractional, checked against: Yearly part-time");
    expect(run({ rate: { unit: "hour" } }, [YEARLY_ANY])).toMatchObject({ pass: true, matchedProfiles: ["yearly-any"] });
  });

  it("keeps today's profile first, so its score does not change", () => {
    const gig = { title: "Fractional Lead", rate: { min: 750_000, unit: "year" as const } };
    const today = run(gig, [FULL_TIME_700K_PROFILE]);
    const now = run(gig, [YEARLY_PART, FULL_TIME_700K_PROFILE]);
    expect(now.matchedProfiles).toEqual(["full-time-700k", "yearly-part"]);
    expect(now.score).toBe(today.score);
  });
});
