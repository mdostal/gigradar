// Board care site check (#661) on invented profiles.
import { describe, expect, it } from "vitest";
import { checkSite, type OwnerFacts, type SiteObservations } from "../check.js";
import { careFixPolicy } from "../fixes.js";
import { offerOwnerTasks, ownerTask } from "../owner-queue.js";
import { comparePeers, peerMetrics } from "../peers.js";

const facts: OwnerFacts = { location: "Springfield", availability: "20 hours a week", currentResumes: [{ label: "Resume 2026", file: "jdoe-resume-v7.pdf", uploadedAt: "2026-02-01T00:00:00Z" }], retiredResumes: ["Resume 2023"] };
const approve = careFixPolicy({});
const apply = careFixPolicy({ fixPolicy: { confirmedFacts: "apply" } });
const run = (observed: SiteObservations, policy = approve) =>
  checkSite({ accountId: "example-board", checkedAt: "2026-12-28T12:00:00Z", observed, facts, policy, editUrl: "https://board.example/edit" });
const area = (check: ReturnType<typeof run>, name: string) => check.areas.find((a) => a.area === name)!;

const editor = { headline: "Fractional operator", location: "Springfield", availability: "20 hours a week", completenessHints: [] };

describe("published and visible to clients", () => {
  it("finds a hidden profile", () => {
    const check = run({ editor, public: { reachable: true, fields: { ...editor, visibility: "hidden" } } });
    expect(area(check, "published")).toMatchObject({ status: "finding", notes: ["The profile is set to hidden."] });
    expect(check.fixes.filter((f) => f.area === "published")).toMatchObject([{ kind: "publish", mode: "approve" }]);
  });

  it("finds a profile the public page does not show", () => {
    expect(area(run({ editor, public: { reachable: false } }), "published").status).toBe("finding");
  });

  it("finds a saved edit missing from the public page", () => {
    const check = run({ editor, public: { reachable: true, fields: { ...editor, headline: "Old headline" } } });
    expect(area(check, "published")).toEqual({ area: "published", status: "finding", notes: ["A saved edit to headline is not on the public page."] });
  });

  it("ignores fields the public page never shows, and order or spacing", () => {
    const full = { ...editor, rate: "$150/hour", imageCount: 3, skills: ["Ops", "Finance"] };
    const pub = { headline: "Fractional  operator", location: "Springfield", availability: "20 hours a week", skills: ["finance", "ops"] };
    expect(area(run({ editor: full, public: { reachable: true, fields: pub } }), "published").status).toBe("ok");
  });

  it("is ok when the public page matches the editor, and unknown when nothing was read", () => {
    expect(area(run({ editor, public: { reachable: true, fields: editor } }), "published").status).toBe("ok");
    expect(run({}).areas.every((a) => a.status === "unknown")).toBe(true);
  });
});

describe("fixes", () => {
  it("applies a confirmed fact only under an apply policy", () => {
    const moved = { editor: { ...editor, location: "Shelbyville" } };
    expect(run(moved).fixes).toMatchObject([{ area: "location", kind: "fact", text: "Springfield", mode: "approve" }]);
    expect(run(moved, apply).fixes).toMatchObject([{ area: "location", kind: "fact", text: "Springfield", mode: "apply" }]);
  });

  it("flags a retired resume as a fix now, suggests the current file, and waits for approval", () => {
    const check = run({ editor, resume: { title: "Resume 2023.pdf", uploadedAt: "2023-04-01" } }, apply);
    expect(area(check, "resume")).toMatchObject({ status: "finding", notes: ['A retired resume is on file: "Resume 2023.pdf", uploaded 2023-04-01 (before your current resume).'] });
    expect(check.fixes).toMatchObject([{ area: "resume", kind: "deletion", text: 'Replace "Resume 2023.pdf" with "Resume 2026".', mode: "approve" }]);
  });

  it("flags an unknown resume and accepts the current one", () => {
    expect(area(run({ resume: { title: "cv-final-v9.docx" } }), "resume").notes[0]).toMatch(/^An unknown resume/);
    expect(area(run({ resume: { title: "Resume 2026.pdf" } }), "resume").status).toBe("ok");
    expect(area(run({ resume: { title: "jdoe-resume-v7.pdf", uploadedAt: "2026-02-01" } }), "resume").status).toBe("ok");
    expect(run({ resume: null }, apply).fixes).toMatchObject([{ kind: "fact", text: 'Upload "Resume 2026".', mode: "apply" }]);
  });

  it("never suggests a paid upgrade when the owner said free only", () => {
    const observed = { newFeatures: [{ title: "Boosted listing", paid: true }, { title: "Portfolio section" }] };
    const free = run(observed, careFixPolicy({ freeOnly: true }));
    expect(free.fixes.map((f) => f.text)).toEqual(["Start using Portfolio section."]);
    expect(free.suppressed).toBe(1);
    expect(JSON.stringify(area(free, "features"))).not.toContain("Boosted");
    expect(run(observed).fixes.map((f) => f.mode)).toEqual(["approve", "approve"]);
  });
});

describe("owner queue", () => {
  it("routes owner-only setup steps to the queue and offers at most three", () => {
    const check = run({ editor: { ...editor, completenessHints: ["Record an intro video", "Add a skill", "Book your vetting interview"] }, signedIn: false });
    expect(check.ownerTasks.map((t) => t.kind).sort()).toEqual(["interview", "sign-in", "video"]);
    const tasks = [...check.ownerTasks, ownerTask("other", "agreement", "Sign the agreement"), ownerTask("other", "test", "Take the skills test")];
    const { offered, waiting } = offerOwnerTasks(tasks);
    expect(offered.map((t) => t.kind)).toEqual(["sign-in", "agreement", "video"]);
    expect(waiting).toBe(2);
    expect(offered.every((t) => t.minutes > 0 && t.why && t.url !== "")).toBe(true);
  });
});

describe("similar members", () => {
  it("reports differences as numbers without copying any text", () => {
    const peerText = ["A long and very particular introduction about widgets", "Another member's own words", "Third member"];
    const peers = peerText.map((summary, i) => peerMetrics({ summary: summary.repeat(20), imageCount: 4 + i, offer: "Strategy sprint, $2,000" }));
    const check = run({ editor: { ...editor, summary: "Short.", imageCount: 1, offer: "Strategy sprint" }, peers });
    expect(check.peerDifferences.map((d) => d.metric)).toEqual(["introLength", "images", "offerWords", "offerNamesPrice"]);
    for (const text of [...peerText, "$2,000"]) expect(JSON.stringify(check)).not.toContain(text);
    expect(comparePeers({ introLength: 10 }, peers.slice(0, 2))).toEqual([]);
  });
});
