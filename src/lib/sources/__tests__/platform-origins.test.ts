// PANT-3192: the platform catalogue's origin allowlists (PLATFORM_ORIGINS)
// and the identity-provider origins (SSO_IDP_ORIGINS) kept apart from them.
// Invented accounts only.
import { describe, expect, it } from "vitest";
import {
  ACCOUNT_SIGN_IN_METHODS,
} from "../../accounts/sign-in.js";
import {
  BUILTIN_PLATFORMS,
  getPlatform,
  pageVerification,
  unverifiedEntries,
  type PlatformDescriptor,
} from "../../accounts/platforms.js";
import { summarizeAccounts, type AccountsView } from "../../accounts/registry.js";
import { domainMatchesAllowlist } from "../../auth/browser-session.js";
import {
  GOOGLE_SSO_ORIGINS,
  PLATFORM_ORIGINS,
  platformAllowlist,
  resolveAllowedOrigins,
  SOURCE_ORIGINS,
  SSO_IDP_IDS,
  SSO_IDP_LOGIN_URLS,
  SSO_IDP_ORIGINS,
  SSO_IDP_PLATFORM,
  type CatalogueOrigin,
} from "../origins.js";
import { SOURCE_PRESETS } from "../source-presets.js";
import type { SourceConfig } from "../../types.js";

const TIER_1 = ["btg", "catalant", "operators", "shiny", "braintrust", "gofractional", "linkedin", "micro1", "wellfound", "contra", "ateam"];
const TIER_2 = ["solace", "bluwave", "chameleon", "cerius", "ey-gignow", "toptal", "dialectica", "begun", "interimexecs"];

/** Two origin lists overlap when any origin of one matches the other as domainMatchesAllowlist() reads it. */
function overlapping(a: readonly string[], b: readonly string[]): string[] {
  const hits: string[] = [];
  for (const x of a) for (const y of b) {
    if (domainMatchesAllowlist(x, [y]) || domainMatchesAllowlist(y, [x])) hits.push(`${x}~${y}`);
  }
  return hits;
}

/** Every platform allowlist the core knows: the catalogue, plus SOURCE_ORIGINS ids it does not carry. */
function allAllowlists(platforms = PLATFORM_ORIGINS): Record<string, readonly string[]> {
  const out: Record<string, readonly string[]> = {};
  for (const [id, list] of Object.entries(platforms)) out[id] = list.map((o) => o.origin);
  for (const [id, list] of Object.entries(SOURCE_ORIGINS)) if (!(id in out)) out[id] = list;
  return out;
}

function overlapsBetweenPlatforms(lists: Record<string, readonly string[]>): string[] {
  const ids = Object.keys(lists);
  const found: string[] = [];
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
    for (const hit of overlapping(lists[ids[i]], lists[ids[j]])) found.push(`${ids[i]}/${ids[j]}: ${hit}`);
  }
  return found;
}

function idpOriginsInPlatformAllowlists(lists: Record<string, readonly string[]>): string[] {
  const found: string[] = [];
  for (const idp of SSO_IDP_IDS) {
    for (const [platform, list] of Object.entries(lists)) {
      if (SSO_IDP_PLATFORM[idp] === platform) continue;
      for (const hit of overlapping(SSO_IDP_ORIGINS[idp].map((o) => o.origin), list)) found.push(`${idp} in ${platform}: ${hit}`);
    }
  }
  return found;
}

const isDate = (d: string | undefined) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d);

describe("platform catalogue: fractional and executive portals", () => {
  it("has a tiered descriptor and an allowlist for every tier 1 and tier 2 platform", () => {
    for (const id of TIER_1) expect(getPlatform(id)?.tier, id).toBe(1);
    for (const id of TIER_2) expect(getPlatform(id)?.tier, id).toBe(2);
    const tiered = BUILTIN_PLATFORMS.filter((p) => p.tier !== undefined).map((p) => p.id).sort();
    expect(tiered).toEqual([...TIER_1, ...TIER_2].sort());
    for (const id of [...TIER_1, ...TIER_2]) expect(platformAllowlist(id)?.length, id).toBeGreaterThan(0);
  });

  it("gives a platform that is not a scan source an allowlist through resolveAllowedOrigins()", () => {
    const cfg: SourceConfig = { id: "solace", enabled: true };
    expect(getPlatform("solace")?.sourceIds).toEqual([]);
    expect(resolveAllowedOrigins("solace", cfg)).toEqual(platformAllowlist("solace"));
    expect(resolveAllowedOrigins("example-uncatalogued-board", { id: "example-uncatalogued-board", enabled: true })).toBeUndefined();
  });

  it("keeps SOURCE_ORIGINS first and the owner's configured list ahead of the catalogue", () => {
    expect(resolveAllowedOrigins("wellfound", { id: "wellfound", enabled: true, settings: { allowedOrigins: ["example.org"] } })).toEqual(["wellfound.com"]);
    expect(resolveAllowedOrigins("contra", { id: "contra", enabled: true, settings: { allowedOrigins: ["example.org"] } })).toEqual(["example.org"]);
    expect(resolveAllowedOrigins("contra", { id: "contra", enabled: true })).toEqual(["contra.com"]);
  });

  it("matches SOURCE_ORIGINS and the custom-llm presets for the ids they share, so no existing scope changes", () => {
    for (const [id, list] of Object.entries(PLATFORM_ORIGINS)) {
      if (SOURCE_ORIGINS[id]) expect(list.map((o) => o.origin), id).toEqual([...SOURCE_ORIGINS[id]]);
      const preset = SOURCE_PRESETS.find((p) => p.id === id);
      if (preset?.settings.allowedOrigins) expect(list.map((o) => o.origin), id).toEqual(preset.settings.allowedOrigins);
    }
  });

  it("no two platforms' allowlists overlap", () => {
    expect(overlapsBetweenPlatforms(allAllowlists())).toEqual([]);
  });

  it("the overlap check fails when two platforms share an origin", () => {
    const bad = { ...PLATFORM_ORIGINS, "example-a": [{ origin: "example.org" }], "example-b": [{ origin: "jobs.example.org" }] };
    expect(overlapsBetweenPlatforms(allAllowlists(bad))).toEqual(["example-a/example-b: example.org~jobs.example.org"]);
  });

  it("no identity-provider origin appears in a platform allowlist", () => {
    expect(idpOriginsInPlatformAllowlists(allAllowlists())).toEqual([]);
  });

  it("the IdP check fails when a platform allowlist carries an IdP origin", () => {
    const bad = { ...PLATFORM_ORIGINS, "example-a": [{ origin: "example.org" }, { origin: "google.com" }] };
    expect(idpOriginsInPlatformAllowlists(allAllowlists(bad))).toEqual(
      expect.arrayContaining(["google in example-a: google.com~google.com", "google in example-a: accounts.google.com~google.com"]),
    );
  });

  it("keys IdP origins by IdP id, with Google's equal to GOOGLE_SSO_ORIGINS and only LinkedIn shared with its own platform", () => {
    expect(SSO_IDP_IDS.sort()).toEqual(["google", "linkedin", "microsoft"]);
    expect(SSO_IDP_ORIGINS.google.map((o) => o.origin)).toEqual([...GOOGLE_SSO_ORIGINS]);
    expect(SSO_IDP_ORIGINS.microsoft.map((o) => o.origin)).toContain("login.microsoftonline.com");
    expect(SSO_IDP_PLATFORM).toEqual({ linkedin: "linkedin" });
    for (const idp of SSO_IDP_IDS) expect(SSO_IDP_LOGIN_URLS[idp]).toMatch(/^https:\/\//);
  });

  it("descriptors name IdPs that exist and sign-in methods from the account vocabulary", () => {
    for (const p of BUILTIN_PLATFORMS) {
      for (const idp of p.ssoIdps ?? []) expect(SSO_IDP_IDS, `${p.id} ${idp}`).toContain(idp);
      for (const m of p.signInMethods ?? []) expect(ACCOUNT_SIGN_IN_METHODS, `${p.id} ${m}`).toContain(m);
      // A named IdP is a sign-in method the page offers.
      for (const idp of p.ssoIdps ?? []) expect(p.signInMethods ?? [], `${p.id} ${idp}`).toContain(idp);
    }
  });

  it("marks every origin and dated address with an ISO date", () => {
    const origins: CatalogueOrigin[] = [...Object.values(PLATFORM_ORIGINS).flat(), ...Object.values(SSO_IDP_ORIGINS).flat()];
    for (const o of origins) if (o.verifiedAt !== undefined) expect(isDate(o.verifiedAt), o.origin).toBe(true);
    for (const p of BUILTIN_PLATFORMS) {
      if (p.signInCheckedAt !== undefined) expect(isDate(p.signInCheckedAt), p.id).toBe(true);
      for (const pg of [...(p.inboxPages ?? []), ...(p.openProjectPages ?? []), ...(p.applicationPages ?? [])]) {
        expect(pg.url, `${p.id} ${pg.label}`).toMatch(/^https:\/\//);
        if (pg.checkedAt !== undefined) expect(isDate(pg.checkedAt), pg.url).toBe(true);
      }
    }
  });

  it("calls a page verified only when it was confirmed and carries a date", () => {
    expect(pageVerification({ label: "x", url: "https://example.org/", confirmed: true, checkedAt: "2026-01-02" })).toEqual({ status: "verified", checkedAt: "2026-01-02" });
    expect(pageVerification({ label: "x", url: "https://example.org/", confirmed: true })).toEqual({ status: "unverified" });
    expect(pageVerification({ label: "x", url: "https://example.org/", confirmed: false, checkedAt: "2026-01-02" })).toEqual({ status: "unverified" });
  });

  it("lists a platform's unverified addresses, sign-in address, origins and IdP origins", () => {
    const entries = unverifiedEntries(getPlatform("toptal") as PlatformDescriptor);
    expect(entries).toEqual(expect.arrayContaining([
      { platform: "toptal", kind: "address", label: "sign-in", value: "https://www.toptal.com/users/login" },
      { platform: "toptal", kind: "origin", label: "allowlist", value: "toptal.com" },
    ]));
    const wellfound = unverifiedEntries(getPlatform("wellfound") as PlatformDescriptor);
    expect(wellfound).toEqual(expect.arrayContaining([
      { platform: "wellfound", kind: "address", label: "Messages", value: "https://wellfound.com/jobs/messages" },
      { platform: "wellfound", kind: "sso-origin", label: "google", value: "google.com" },
    ]));
    expect(wellfound.some((e) => e.kind === "origin")).toBe(false);
    expect(wellfound.some((e) => e.label === "sign-in")).toBe(false);
  });
});

describe("list_accounts summary reports unverified catalogue entries", () => {
  const view = (accounts: AccountsView["accounts"]): AccountsView => ({
    accounts,
    invalid: [],
    health: [],
    programStates: [],
    offers: [],
    platforms: [...BUILTIN_PLATFORMS],
  });

  it("reports them for the platforms the owner has accounts on, once per platform", () => {
    const summary = summarizeAccounts(view([
      { id: "invented-toptal-a", platform: "toptal" },
      { id: "invented-toptal-b", platform: "toptal" },
      { id: "invented-cerius", platform: "cerius" },
    ]));
    const toptal = summary.unverified.filter((e) => e.platform === "toptal");
    expect(toptal).toEqual(unverifiedEntries(getPlatform("toptal") as PlatformDescriptor));
    expect(summary.unverified.some((e) => e.platform === "begun")).toBe(false);
  });

  it("reports nothing for an owner with no accounts, and nothing for an unknown platform", () => {
    expect(summarizeAccounts(view([])).unverified).toEqual([]);
    expect(summarizeAccounts(view([{ id: "invented-x", platform: "example-unknown-platform" }])).unverified).toEqual([]);
  });
});
