// deriveApplicationTags (PANT-3110): every channel shape seen in practice,
// anonymized. Every board, host and employer below is invented or a public
// built-in platform.
import { afterEach, describe, expect, it } from "vitest";
import { deriveApplicationTags } from "../application-tags.js";
import { registerPlatform, resetPlatformRegistryForTests, resolveBoardId } from "../platforms.js";

const ATS = "https://boards.greenhouse.io/northwind/jobs/4012345";
const EMPLOYER = "https://careers.example.org/openings/4411";

afterEach(() => resetPlatformRegistryForTests());

const tags = (channel: string, gig?: { url?: string; sourceId?: string }, row: { atsUrl?: string; boardUrl?: string } = {}) =>
  deriveApplicationTags({ channel, ...row }, gig ?? { url: EMPLOYER, sourceId: "import" });

describe("resolveBoardId", () => {
  it("matches an id, an alias, a source id and a host, case-insensitively", () => {
    expect(resolveBoardId("wellfound")).toBe("wellfound");
    expect(resolveBoardId("LinkedIn")).toBe("linkedin");
    expect(resolveBoardId("a.team")).toBe("ateam");
    expect(resolveBoardId("builtin-signed-in")).toBe("builtin");
    expect(resolveBoardId("www.Wellfound.com")).toBe("wellfound");
    expect(resolveBoardId("https://www.fractionaljobs.io/jobs/x")).toBe("fractionaljobs");
    expect(resolveBoardId("uk.indeed.com")).toBe("indeed");
    expect(resolveBoardId("recruiter-referral")).toBeUndefined();
    expect(resolveBoardId("")).toBeUndefined();
  });

  it("reads config aliases after the registry, keys included", () => {
    const aliases = { exampleboard: { aliases: ["xb"], hosts: ["exampleboard.test"] } };
    expect(resolveBoardId("XB", aliases)).toBe("exampleboard");
    expect(resolveBoardId("jobs.exampleboard.test", aliases)).toBe("exampleboard");
    expect(resolveBoardId("exampleboard", aliases)).toBe("exampleboard");
    expect(resolveBoardId("xb")).toBeUndefined();
  });
});

describe("deriveApplicationTags", () => {
  it("linkedin-feed: found on LinkedIn, sent where the gig URL says", () => {
    expect(tags("linkedin-feed", { url: ATS, sourceId: "linkedin-feed" })).toEqual({
      discoveryBoard: "linkedin",
      applyPlatforms: ["greenhouse"],
      provenance: "backfill-channel",
    });
  });

  it("tracker:<id> goes through platformForTracker", () => {
    expect(tags("tracker:wellfound")).toMatchObject({ discoveryBoard: "wellfound", provenance: "backfill-channel" });
    expect(tags("tracker:mygreenhouse")).toMatchObject({ discoveryBoard: "mygreenhouse" });
    // A tracker no platform claims names no board.
    expect(tags("tracker:nowhere-tracker").discoveryBoard).toBe("unknown");
  });

  it("applied-<x>: apply platform x, discovery unknown", () => {
    expect(tags("applied-ziprecruiter", { url: ATS, sourceId: "import" })).toEqual({
      discoveryBoard: "unknown",
      applyPlatforms: ["ziprecruiter"],
      provenance: "backfill-channel",
    });
    expect(tags("applied-jobs.lever.co").applyPlatforms).toEqual(["lever"]);
  });

  it("a>b and a/b split into hops, a being discovery when it is a board", () => {
    expect(tags("talenthop>greenhouse")).toEqual({ discoveryBoard: "talenthop", applyPlatforms: ["greenhouse"], provenance: "backfill-channel" });
    expect(tags("Wellfound/Ashby")).toEqual({ discoveryBoard: "wellfound", applyPlatforms: ["ashby"], provenance: "backfill-channel" });
    expect(tags("indeed>jobs.lever.co")).toEqual({ discoveryBoard: "indeed", applyPlatforms: ["indeed", "lever"], provenance: "backfill-channel" });
    // A first hop that is no board is not discovery.
    expect(tags("referral>greenhouse")).toMatchObject({ discoveryBoard: "unknown", applyPlatforms: ["greenhouse"] });
  });

  it("case variants give the same tags", () => {
    expect(tags("LINKEDIN-FEED", { url: ATS })).toEqual(tags("linkedin-feed", { url: ATS }));
    expect(tags(" Indeed ")).toEqual(tags("indeed"));
  });

  it("a host and an id name the same board", () => {
    expect(tags("wellfound.com", { url: ATS }).discoveryBoard).toBe("wellfound");
    expect(tags("wellfound", { url: ATS }).discoveryBoard).toBe("wellfound");
    expect(tags("www.theladders.com")).toMatchObject({ discoveryBoard: "ladders", applyPlatforms: ["ladders"] });
  });

  it("linkedin-easy-apply: found and sent on LinkedIn", () => {
    expect(tags("linkedin-easy-apply")).toMatchObject({ discoveryBoard: "linkedin", applyPlatforms: ["linkedin-easy-apply"] });
  });

  it("email-alerts and import give discovery unknown; the URL still gives the apply hop", () => {
    expect(tags("email-alerts", { url: ATS, sourceId: "import" })).toEqual({ discoveryBoard: "unknown", applyPlatforms: ["greenhouse"], provenance: "backfill-url" });
    expect(tags("import", { url: ATS, sourceId: "import" })).toEqual({ discoveryBoard: "unknown", applyPlatforms: ["greenhouse"], provenance: "backfill-url" });
  });

  it("a channel naming no board falls back to the URLs, then the gig's source, then unknown", () => {
    expect(tags("recruiter-referral", { url: EMPLOYER, sourceId: "import" })).toEqual({
      discoveryBoard: "unknown",
      applyPlatforms: ["careers.example.org"],
      provenance: "backfill-url",
    });
    expect(tags("manual", { url: EMPLOYER, sourceId: "import" }, { boardUrl: "https://www.linkedin.com/jobs/view/3900000001/", atsUrl: ATS })).toEqual({
      discoveryBoard: "linkedin",
      applyPlatforms: ["greenhouse"],
      provenance: "backfill-url",
    });
    expect(tags("manual", { url: "not a url", sourceId: "builtin-signed-in" })).toEqual({
      discoveryBoard: "builtin",
      applyPlatforms: [],
      provenance: "backfill-source",
    });
    expect(deriveApplicationTags({ channel: "unknown" }, null)).toEqual({ discoveryBoard: "unknown", applyPlatforms: [], provenance: "unknown" });
  });

  it("a board registered from the user layer is tagged with no core edit", () => {
    expect(tags("examplegigs>greenhouse").discoveryBoard).toBe("unknown");
    registerPlatform({
      id: "examplegigs",
      label: "Example Gigs",
      home: "https://examplegigs.test/",
      aliases: ["example gigs"],
      sourceIds: ["examplegigs"],
      trackerIds: ["examplegigs-tracker"],
      profilePages: [],
      programPages: [],
      notificationPages: [],
    });
    expect(tags("examplegigs>greenhouse").discoveryBoard).toBe("examplegigs");
    expect(tags("Example Gigs").discoveryBoard).toBe("examplegigs");
    expect(tags("tracker:examplegigs-tracker").discoveryBoard).toBe("examplegigs");
    expect(tags("manual", { url: "https://app.examplegigs.test/jobs/1", sourceId: "import" }).discoveryBoard).toBe("examplegigs");
  });

  it("a board named only in config platformAliases is tagged with no core edit", () => {
    const aliases = { privateboard: { aliases: ["pb", "private-board"], hosts: ["privateboard.test"] } };
    const derive = (channel: string, url = ATS) => deriveApplicationTags({ channel }, { url, sourceId: "import" }, { aliases });
    expect(derive("PB>greenhouse")).toEqual({ discoveryBoard: "privateboard", applyPlatforms: ["greenhouse"], provenance: "backfill-channel" });
    expect(derive("manual", "https://jobs.privateboard.test/r/1")).toMatchObject({ discoveryBoard: "privateboard", provenance: "backfill-url" });
    expect(deriveApplicationTags({ channel: "pb" }, { url: ATS })).toMatchObject({ discoveryBoard: "unknown" });
  });
});
