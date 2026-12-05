import { afterEach, describe, expect, it } from "vitest";

import { KNOWN_SOURCES, SOURCE_LOGIN_URLS, SOURCE_PROFILE_URLS } from "../../sources/origins.js";
import { BUILTIN_TRACKERS } from "../../trackers/register-all.js";
import {
  BUILTIN_PLATFORMS,
  getPlatform,
  listPlatforms,
  platformForSource,
  platformForTracker,
  registerPlatform,
  resetPlatformRegistryForTests,
} from "../platforms.js";

afterEach(() => resetPlatformRegistryForTests());

describe("built-in platform descriptors", () => {
  it("cover every shipped source and every built-in tracker", () => {
    for (const source of KNOWN_SOURCES) {
      expect(BUILTIN_PLATFORMS.some((p) => p.sourceIds.includes(source.id)), source.id).toBe(true);
    }
    for (const tracker of BUILTIN_TRACKERS) {
      expect(BUILTIN_PLATFORMS.some((p) => p.trackerIds.includes(tracker.id)), tracker.id).toBe(true);
    }
  });

  it("include LinkedIn with a profile, a program and a notification page", () => {
    const linkedin = getPlatform("linkedin");
    expect(linkedin?.profilePages.length).toBeGreaterThan(0);
    expect(linkedin?.programPages.length).toBeGreaterThan(0);
    expect(linkedin?.notificationPages.length).toBeGreaterThan(0);
    expect(linkedin?.publicProfilePattern).toContain("{handle}");
  });

  it("repeat the profile-edit and sign-in addresses origins.ts already uses", () => {
    for (const [sourceId, url] of Object.entries(SOURCE_PROFILE_URLS)) {
      expect(platformForSource(sourceId).profilePages.map((p) => p.url)).toContain(url);
    }
    for (const [sourceId, url] of Object.entries(SOURCE_LOGIN_URLS)) {
      expect(platformForSource(sourceId).signInUrl).toBe(url);
    }
  });

  it("list a tracker's applications page as a confirmed program page", () => {
    for (const tracker of BUILTIN_TRACKERS) {
      const platform = platformForTracker(tracker.id);
      const pages = [...platform.programPages, { url: platform.home }];
      const listPage = new URL(tracker.listUrl);
      expect(pages.map((p) => p.url), tracker.id).toContain(`${listPage.origin}${listPage.pathname}`);
    }
  });

  it("use https addresses only, and well-formed ones", () => {
    for (const p of BUILTIN_PLATFORMS) {
      for (const page of [...p.profilePages, ...p.programPages, ...p.notificationPages, { url: p.home }]) {
        expect(new URL(page.url).protocol, `${p.id} ${page.url}`).toBe("https:");
      }
    }
  });
});

describe("platform registry", () => {
  it("adds a user-layer platform and refuses a duplicate id", () => {
    registerPlatform({
      id: "example-board",
      label: "Example Board",
      home: "https://board.example/",
      sourceIds: ["example-src"],
      trackerIds: ["example-tracker"],
      profilePages: [],
      programPages: [],
      notificationPages: [],
    });
    expect(platformForSource("example-src").id).toBe("example-board");
    expect(platformForTracker("example-tracker").id).toBe("example-board");
    expect(listPlatforms().map((p) => p.id)).toContain("example-board");
    expect(() => registerPlatform({ ...BUILTIN_PLATFORMS[0]! })).toThrow(/duplicate platform id/);
  });

  it("gives an unclaimed source a bare descriptor named after it", () => {
    const p = platformForSource("my-custom-board");
    expect(p).toMatchObject({ id: "my-custom-board", label: "my-custom-board", sourceIds: ["my-custom-board"] });
  });

  it("maps a tracker no descriptor lists through its source", () => {
    expect(platformForTracker("community-recipe", "wellfound").id).toBe("wellfound");
  });
});
