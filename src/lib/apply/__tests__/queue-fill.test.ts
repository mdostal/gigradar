// fillApplyQueue(): which open gigs enter the apply queue, in what order, and
// why the rest did not. Invented gigs, levels and figures only.
import { describe, expect, it, vi } from "vitest";
import { at, useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { openIsolatedDb } from "../../store/db.js";
import { importIncidents } from "../../store/incident-log.js";
import {
  enqueueApplication, getGig, listApplyQueue, markApplyItemNeedsCheck, recordApplication, recordScan, saveDraft, setDraftStatus, setPriorityLevel, setStatus,
} from "../../store/index.js";
import type { Config, Gig } from "../../types.js";
import { rescoreAndPruneApplyQueue } from "../pacing.js";
import { listApplyBatch } from "../queue.js";
import { fillApplyQueue, lastQueueFill, type LeftOutReason } from "../queue-fill.js";

vi.mock("../../notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

/** What another program does while the fill checks for duplicates. */
let meanwhile = () => {};
let duplicateChecks = 0;
vi.mock("../dedupe.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../dedupe.js")>();
  return { ...original, findDuplicateApplication: (...args: Parameters<typeof original.findDuplicateApplication>) => {
    duplicateChecks++;
    const run = meanwhile;
    meanwhile = () => {};
    run();
    return original.findDuplicateApplication(...args);
  } };
});

const t = useTempDb("queue-fill");
const now = at(0);
const yearly = (max: number) => ({ min: max, max, unit: "year" as const });

function config(queueFill: NonNullable<Config["apply"]>["queueFill"] = { enabled: true }, apply: Config["apply"] = {}): Config {
  return {
    profile: { name: "Ada", roles: ["Engineer"], skills: ["TypeScript"], timezone: "UTC" },
    sources: [{ id: "src", enabled: true }, { id: "other", enabled: true }],
    groups: [{
      id: "main", label: "Main",
      roleArea: { coreTitles: ["Staff Engineer"], keywords: ["typescript"], redKeywords: ["junior"] },
      needs: { freshStageOnly: false, remoteOnly: false, engagementProfiles: [
        { id: "ft", label: "Full-time", types: ["full-time"], rateUnit: "year", minRate: 100_000, highRate: 300_000 },
      ] },
    }],
    apply: {
      priorityLevels: [{ id: "top", label: "Top" }, { id: "mid", label: "Mid" }, { id: "low", label: "Low" }],
      queueFill,
      ...apply,
    },
  } as unknown as Config;
}

function add(id: string, levelId: string | null = "top", gig: Partial<Gig> = {}) {
  const sourceId = gig.sourceId ?? "src";
  recordScan([{ sourceId, isFullScan: false, gigs: [{
    sourceId, externalId: id, title: "Staff Engineer", company: `Example ${id}`, url: `https://example.test/${id}`,
    employmentType: "full-time", tier: "green", matchBand: "in-band", matchScore: 0.8, rate: yearly(200_000), ...gig,
  }] }], { db: t.db(), now });
  setPriorityLevel(`${sourceId}:${id}`, { levelId, reasons: [], source: "rule", ...(levelId === null && { cause: "no-rate" as const }) }, { db: t.db() });
  return `${sourceId}:${id}`;
}
/** The same role on two boards, applied to on the other one. */
function applyElsewhere(levelId = "top", gig: Partial<Gig> = {}) {
  add("copy", levelId, { company: "Example Robotics", ...gig });
  const key = add("applied", levelId, { sourceId: "other", company: "Example Robotics", title: "Another role" });
  recordApplication({ gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: now }, { db: t.db() });
  t.db().prepare("UPDATE gigs SET title = 'Staff Engineer' WHERE key = ?").run(key);
}
const unposted = { rate: undefined };
const fill = (c = config(), dryRun = false) => fillApplyQueue(c, { db: t.db(), now, dryRun });
/** Queued gigs in the order the fill added them. */
const queued = () => listApplyQueue({ state: ["queued", "deferred"] }, { db: t.db() }).sort((a, b) => a.id - b.id).map((row) => row.gigKey);
const dump = () => t.db().prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
  .map(({ name }) => [name, t.db().prepare(`SELECT * FROM "${String(name)}"`).all()]);
const sum = (counts: Record<string, number>) => Object.values(counts).reduce((a, b) => a + b, 0);
const NONE = { limit: 0, "no-position": 0, "level-not-chosen": 0, "red-title": 0, "already-applied": 0, "already-queued": 0, "check-failed": 0 };

describe("fillApplyQueue", () => {
  it("adds chosen levels in position order, then by score, up to perRun, and counts them per level", () => {
    add("mid", "mid");
    add("top-weak", "top", { matchScore: 0.5 });
    add("low", "low");
    add("top-strong", "top", { matchScore: 0.9 });
    add("mid-rest", "mid", { matchScore: 0.4 });
    const result = fill(config({ enabled: true, levels: ["top", "mid"], perRun: 3 }));
    expect(queued()).toEqual(["src:top-strong", "src:top-weak", "src:mid"]);
    expect(result).toMatchObject({ dryRun: false, added: { top: 2, mid: 1 }, leftOut: { ...NONE, limit: 1, "level-not-chosen": 1 } });
    // The same order in which the queue hands them out.
    expect(listApplyBatch(config(), {}, { db: t.db(), now }).items.map((item) => item.gigKey)).toEqual(queued());
  });

  it("adds nothing the second time", () => {
    add("a");
    add("b", null, unposted);
    expect(fill().added).toEqual({ top: 1, "pay-not-posted": 1 });
    const rows = listApplyQueue({}, { db: t.db() });
    expect(fill()).toMatchObject({ added: {}, leftOut: { ...NONE, "already-queued": 2 }, topLeftOut: [] });
    expect(listApplyQueue({}, { db: t.db() })).toEqual(rows);
  });

  it("does not add a gig applied to at another board, or being sent now", () => {
    applyElsewhere();
    for (const status of ["submitting", "submitted"]) {
      const key = add(status);
      saveDraft(key, { coverText: "Yes.", answers: {} }, { db: t.db(), now });
      t.db().prepare("UPDATE application_drafts SET status = ? WHERE gig_key = ?").run(status, key);
    }
    expect(fill()).toMatchObject({ added: {}, leftOut: { ...NONE, "already-applied": 3 } });
    expect(queued()).toEqual([]);
  });

  it("does not name a gig applied to at another board as left out", () => {
    applyElsewhere("low", { rate: yearly(400_000) });
    expect(fill(config({ enabled: true, levels: ["top"] }))).toMatchObject({ leftOut: { ...NONE, "already-applied": 1 }, topLeftOut: [] });
  });

  it("a dry run changes nothing and counts what a real fill then does", () => {
    for (const [id, level] of [["a", "top"], ["b", "mid"], ["c", "low"], ["d", null]] as const) add(id, level);
    add("nowhere", null, { ...unposted, title: "Engineer", description: "Text.", tier: "yellow" });
    add("red", "top", { title: "Junior Engineer", description: "Learn." });
    evicted("back");
    const c = config({ enabled: true, perRun: 3 });
    const before = dump();
    const { dryRun, ...dry } = fill(c, true);
    expect(dryRun).toBe(true);
    expect(dump()).toEqual(before);
    expect(lastQueueFill({ db: t.db() })).toBeNull();
    const { dryRun: _, ...real } = fill(c);
    expect(real).toEqual(dry);
    expect(sum(real.added)).toBe(3);
  });

  it("names at most ten gigs that were left out, highest yearly pay first, without pay figures", () => {
    add("first", "top", { rate: yearly(150_000) });
    add("rich", "low", { rate: { min: 190, max: 190, unit: "hour" } }); // 395,200 a year
    add("flagged", "low", { rate: yearly(900_000_000), compAnomaly: { status: "flagged-unverified", source: "heuristic", reasons: [], detectedAt: now } as unknown as Gig["compAnomaly"] });
    add("nowhere", null, { rate: yearly(390_000) });
    add("red", "top", { title: "Junior Engineer", description: "Learn.", rate: yearly(380_000) });
    add("done", "top", { rate: yearly(500_000) });
    enqueueApplication({ gigKey: "src:done", platform: "example.test", url: "https://example.test/done", role: "x" }, { db: t.db(), now });
    for (let i = 0; i < 9; i++) add(`m${i}`, "mid", { rate: yearly(300_000 - i * 1000) });
    const result = fill(config({ enabled: true, levels: ["top", "mid"], perRun: 1 }));
    expect(result.topLeftOut).toHaveLength(10);
    expect(result.topLeftOut.slice(0, 5)).toEqual([
      { gigKey: "src:rich", title: "Staff Engineer", company: "Example rich", reason: "level-not-chosen" },
      { gigKey: "src:nowhere", title: "Staff Engineer", company: "Example nowhere", reason: "no-position" },
      { gigKey: "src:red", title: "Junior Engineer", company: "Example red", reason: "red-title" },
      { gigKey: "src:m0", title: "Staff Engineer", company: "Example m0", reason: "limit" },
      { gigKey: "src:m1", title: "Staff Engineer", company: "Example m1", reason: "limit" },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/395|190|390|380|300|900/);
  });

  it("adds without research on file, also when research is required", () => {
    add("a");
    expect(fill({ ...config(), researchGate: { applicationsMode: "required" } } as unknown as Config).added).toEqual({ top: 1 });
  });

  it("looks only at open, available gigs, and accounts for each of them", () => {
    add("open");
    add("weak", null, { title: "Engineer", description: "Text.", tier: "yellow", ...unposted });
    setStatus(add("archived"), "archived", { db: t.db() });
    t.db().prepare("UPDATE gigs SET unavailable_since = ? WHERE key = ?").run(now, add("gone"));
    const { added, leftOut } = fill();
    expect(sum(added) + sum(leftOut)).toBe(2);
    expect(queued()).toEqual(["src:open"]);
  });

  it("limits a fill to twice the daily target, or 20 without one", () => {
    for (let i = 0; i < 23; i++) add(`g${i}`);
    expect(fill(config(undefined, { pacing: { dailyTarget: 2 } }), true)).toMatchObject({ added: { top: 4 }, leftOut: { limit: 19 } });
    expect(fill(config(), true)).toMatchObject({ added: { top: 20 }, leftOut: { limit: 3 } });
  });

  it("places pay not posted before the last level, and leaves it out when told to", () => {
    add("low", "low");
    add("unposted", null, unposted);
    add("mid", "mid");
    expect(fill(config({ enabled: true, includePayNotPosted: false }), true)).toMatchObject({ added: { mid: 1, low: 1 }, leftOut: { "level-not-chosen": 1 } });
    // Naming levels does not switch it off.
    expect(fill(config({ enabled: true, levels: ["mid"] }), true).added).toEqual({ mid: 1, "pay-not-posted": 1 });
    fill();
    expect(queued()).toEqual(["src:mid", "src:unposted", "src:low"]);
  });

  it("does not add a gig the owner pinned to no level", () => {
    const key = add("pinned", null, unposted);
    setPriorityLevel(key, { levelId: null, reasons: [], source: "manual" }, { db: t.db() });
    expect(fill()).toMatchObject({ added: {}, leftOut: { "no-position": 1 } });
  });

  it("leaves everything without a position when no levels are configured", () => {
    add("a");
    expect(fill({ ...config(), apply: { queueFill: { enabled: true } } })).toMatchObject({ added: {}, leftOut: { ...NONE, "no-position": 1 } });
  });

  it.each<[string, Partial<Gig>, LeftOutReason | null]>([
    ["a red title word", {}, "red-title"],
    ["a red title word, matched groups gone", { matchedGroupIds: ["gone"] }, "red-title"],
    ["a red title word and a keyword", { title: "Junior TypeScript Engineer" }, null],
    ["a red tier without a red word", { title: "Engineer", matchScore: 0.2 }, null],
  ])("%s", (_name, gig, reason) => {
    const c = config();
    if (gig.title === "Engineer") c.groups[0]!.tierScoring = { kind: "score-threshold", green: 0.7, yellow: 0.4 };
    add("g", "top", { title: "Junior Engineer", description: "Learn.", tier: "red", ...gig });
    expect(fill(c)).toMatchObject(reason ? { added: {}, leftOut: { [reason]: 1 } } : { added: { top: 1 } });
  });

  it("adds nothing that cleanup would take out at once", () => {
    const c = config();
    Object.assign(c.groups[0]!.needs.engagementProfiles[0]!, { privateFloor: 150_000 });
    add("floor", "top", { rate: yearly(120_000) });
    add("weak-unposted", null, { ...unposted, matchScore: 0.2 });
    // The stored tier is out of date: by the current criteria the title is red.
    add("stale-tier", "top", { title: "Junior Engineer", description: "Learn." });
    add("good");
    expect(fill(c)).toMatchObject({ added: { top: 1 }, leftOut: { ...NONE, "red-title": 1, "check-failed": 2 } });
    expect(rescoreAndPruneApplyQueue(c, { db: t.db(), now }).evicted).toEqual([]);
  });

  it("adds a gig only when a group in the config takes it, also when it is in a level", () => {
    add("rejected", "top", { matchedGroupIds: [] });
    add("deleted-group", "top", { matchedGroupIds: ["gone"] });
    evicted("deleted-group-back", undefined, "top", { matchedGroupIds: ["gone"] });
    add("one-left", "top", { matchedGroupIds: ["gone", "main"] });
    add("never-matched");
    expect(fill()).toMatchObject({ added: { top: 2 }, leftOut: { ...NONE, "check-failed": 3 } });
    expect(queued().sort()).toEqual(["src:never-matched", "src:one-left"]);
  });

  it("adds a gig the owner placed by hand when a group in the config would take it now", () => {
    const pin = (id: string, gig: Partial<Gig>) =>
      setPriorityLevel(add(id, "top", gig), { levelId: "top", reasons: [], source: "manual" }, { db: t.db() });
    const description = "TypeScript services.";
    pin("taken", { matchedGroupIds: ["gone"], description });
    pin("was-rejected", { matchedGroupIds: [], description });
    pin("not-taken", { matchedGroupIds: ["gone"], description, rate: yearly(50_000) });
    pin("ai-said-no", { matchedGroupIds: ["gone"], description, aiFlags: { main: { confirmed: false, reason: "Not this." } } as unknown as Gig["aiFlags"] });
    expect(fill()).toMatchObject({ added: { top: 2 }, leftOut: { ...NONE, "check-failed": 2 } });
    expect(queued().sort()).toEqual(["src:taken", "src:was-rejected"]);
    // The try-out match is not kept.
    expect(getGig("src:taken", { db: t.db() })?.matchedGroupIds).toEqual(["gone"]);
  });

  it("names a gig the owner placed by hand first when it is left out, but not for a scam mark or a rejected draft", () => {
    const pin = (id: string, gig: Partial<Gig> = {}) => {
      const key = add(id, "top", { matchedGroupIds: [], title: "Beekeeper", description: "Bees.", ...gig });
      setPriorityLevel(key, { levelId: "top", reasons: [], source: "manual" }, { db: t.db() });
      return key;
    };
    pin("picked", { rate: yearly(110_000) });
    importIncidents(JSON.stringify({ id: "1", occurredAt: now, channel: "mail", type: "x", verdict: "scam", gigKey: pin("scam") }), { db: t.db() });
    saveDraft(pin("turned-down"), { coverText: "No.", answers: {} }, { db: t.db() });
    setDraftStatus("src:turned-down", "rejected", { db: t.db() });
    add("nobody-takes-it", "top", { matchedGroupIds: [] });
    for (let n = 0; n < 12; n++) add(`paid-${n}`, null, { rate: yearly(300_000 + n) });
    for (const dryRun of [true, false]) {
      const { leftOut, topLeftOut } = fill(config(), dryRun);
      expect(leftOut).toMatchObject({ "check-failed": 4, "no-position": 12 });
      expect(topLeftOut).toHaveLength(10);
      expect(topLeftOut.slice(0, 2).map(({ gigKey, reason }) => [gigKey, reason])).toEqual([["src:picked", "check-failed"], ["src:paid-11", "no-position"]]);
      expect(topLeftOut.filter(({ reason }) => reason === "check-failed")).toHaveLength(1);
    }
  });

  it("does not add a gig marked as a scam, by its key or its company", () => {
    const mark = { occurredAt: now, channel: "mail", type: "x", verdict: "scam" };
    importIncidents([
      { ...mark, id: "1", gigKey: add("by-key", "top", { company: undefined }) },
      { ...mark, id: "2", claimedOrg: "Example Bad, Inc." },
    ].map((row) => JSON.stringify(row)).join("\n"), { db: t.db() });
    add("by-company", "top", { company: "Example Bad" });
    evicted("by-company-back", undefined, "top", { company: "Example Bad", title: "Principal Engineer" });
    add("good");
    expect(fill()).toMatchObject({ added: { top: 1 }, leftOut: { ...NONE, "check-failed": 3 }, topLeftOut: [] });
    expect(queued()).toEqual(["src:good"]);
  });

  it("does not add a gig behind a paywall without an employer link", () => {
    add("paywalled", "top", { paywalled: true });
    add("employer-link", "top", { paywalled: true, applyUrl: "https://jobs.example.test/1" });
    expect(fill()).toMatchObject({ added: { top: 1 }, leftOut: { ...NONE, "check-failed": 1 } });
    expect(queued()).toEqual(["src:employer-link"]);
  });

  it("checks for duplicates down the order only until perRun gigs are free, and for what it names", () => {
    applyElsewhere("top", { matchScore: 0.95 });
    for (let i = 0; i < 40; i++) add(`g${i}`, "mid", { matchScore: 0.9 - i / 100 });
    duplicateChecks = 0;
    // The gig applied to elsewhere takes no place in the limit.
    expect(fill(config({ enabled: true, perRun: 5 }))).toMatchObject({ added: { mid: 5 }, leftOut: { ...NONE, "already-applied": 1, limit: 35 } });
    expect(queued()).toEqual([0, 1, 2, 3, 4].map((i) => `src:g${i}`));
    expect(duplicateChecks).toBe(6 + 10);
  });

  it("does not name a gig over the limit that was applied to elsewhere", () => {
    add("first", "top", { matchScore: 0.95 });
    applyElsewhere("low", { rate: yearly(400_000) });
    expect(fill(config({ enabled: true, perRun: 1 }))).toMatchObject({ added: { top: 1 }, leftOut: { ...NONE, "already-applied": 1 }, topLeftOut: [] });
  });

  it("does not add a gig whose draft the owner turned down", () => {
    const key = add("no");
    saveDraft(key, { coverText: "No.", answers: {} }, { db: t.db(), now });
    setDraftStatus(key, "rejected", { db: t.db() });
    expect(fill()).toMatchObject({ added: {}, leftOut: { "check-failed": 1 } });
  });

  /** A gig in a level whose row cleanup parked before it had one. */
  function evicted(id: string, note = "evicted before apply: fit score 0.20 is below minFitScore 0.35", level = "top", gig: Partial<Gig> = {}) {
    const key = add(id, level, gig);
    enqueueApplication({ gigKey: key, platform: "example.test", url: `https://example.test/${id}`, company: `Example ${id}`, role: id }, { db: t.db(), now });
    t.db().prepare("UPDATE apply_queue SET state = 'parked', last_status = 'skipped', last_note = ? WHERE gig_key = ?").run(note, key);
    return key;
  }

  it("brings back an evicted row within the limit, and leaves every other row alone", () => {
    evicted("back");
    evicted("over-limit", undefined, "mid");
    evicted("not-chosen", undefined, "low");
    evicted("by-hand", "not a fit");
    evicted("still-red", undefined, "top", { title: "Junior Engineer", description: "Learn." });
    markApplyItemNeedsCheck(listApplyQueue({ gigKey: evicted("check") }, { db: t.db() })[0]!.id, { db: t.db() });
    const c = config({ enabled: true, levels: ["top", "mid"], perRun: 1 });
    expect(fill(c)).toMatchObject({ added: { top: 1 }, leftOut: { ...NONE, limit: 1, "level-not-chosen": 1, "already-queued": 3 } });
    expect(queued()).toEqual(["src:back"]);
    expect(fill(c).added).toEqual({ mid: 1 });
  });

  it("queues a gig at a capped employer for later", () => {
    add("a", "top", { company: "Example" });
    recordApplication({ gigKey: add("sent", "top", { company: "Example", title: "Principal Engineer" }), channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: now }, { db: t.db() });
    const c = config(undefined, { companyCaps: { Example: { maxApplications: 1, windowDays: 30 } } });
    expect(fill(c).added).toEqual({ top: 1 });
    expect(listApplyQueue({ gigKey: "src:a" }, { db: t.db() })).toMatchObject([{ state: "deferred", lastStatus: "company-cap-hold" }]);
  });

  it("holds no write lock while it checks for duplicates, and counts only what it really added", () => {
    for (const id of ["ok", "taken", "closed", "merged"]) add(id);
    evicted("back");
    const other = openIsolatedDb(String(t.db().prepare("PRAGMA database_list").get()!.file), 50);
    meanwhile = () => {
      enqueueApplication({ gigKey: "src:taken", platform: "example.test", url: "https://example.test/taken", role: "x" }, { db: other, now });
      setStatus("src:closed", "ignored", { db: other });
      other.exec("DELETE FROM gigs WHERE key = 'src:merged'; UPDATE apply_queue SET state = 'queued' WHERE gig_key = 'src:back'");
    };
    try {
      expect(fill()).toMatchObject({ added: { top: 1 }, leftOut: { ...NONE, "already-queued": 2, "check-failed": 2 } });
      expect(queued().sort()).toEqual(["src:back", "src:ok", "src:taken"]);
    } finally {
      other.close();
    }
  });

  it.each<[string, LeftOutReason, (key: string) => void]>([
    ["its draft was rejected", "check-failed", (key) => { saveDraft(key, { coverText: "No.", answers: {} }, { db: t.db(), now }); setDraftStatus(key, "rejected", { db: t.db() }); }],
    ["its draft is being sent", "already-applied", (key) => {
      saveDraft(key, { coverText: "Yes.", answers: {} }, { db: t.db(), now });
      t.db().prepare("UPDATE application_drafts SET status = 'submitting' WHERE gig_key = ?").run(key);
    }],
    ["the owner pinned it to no level", "no-position", (key) => setPriorityLevel(key, { levelId: null, reasons: [], source: "manual" }, { db: t.db() })],
    ["it moved to a level that is not chosen", "level-not-chosen", (key) => setPriorityLevel(key, { levelId: "low", reasons: [], source: "manual" }, { db: t.db() })],
    ["its listing went away", "check-failed", (key) => { t.db().prepare("UPDATE gigs SET unavailable_since = ? WHERE key = ?").run(now, key); }],
    ["it was applied to", "already-applied", (key) => { recordApplication({ gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: now }, { db: t.db() }); }],
    ["it was marked as a scam", "check-failed", (key) => { importIncidents(JSON.stringify({ id: "1", occurredAt: now, channel: "mail", type: "x", verdict: "scam", gigKey: key }), { db: t.db() }); }],
    ["it got a parked row on another platform", "already-queued", (key) => {
      enqueueApplication({ gigKey: key, platform: "elsewhere.test", url: "https://elsewhere.test/1", role: "x" }, { db: t.db(), now });
      t.db().prepare("UPDATE apply_queue SET state = 'parked', last_status = 'skipped', last_note = 'not a fit' WHERE gig_key = ?").run(key);
    }],
  ])("judges a chosen gig again before adding it: %s", (_name, reason, change) => {
    add("ok", "mid");
    const key = add("changed");
    // Not before the second check: the gig itself has passed its own by then.
    meanwhile = () => { meanwhile = () => change(key); };
    expect(fill(config({ enabled: true, levels: ["top", "mid"], includePayNotPosted: false })))
      .toMatchObject({ added: { mid: 1 }, leftOut: { ...NONE, [reason]: 1 } });
    expect(queued()).toEqual(["src:ok"]);
  });

  it("judges an evicted row again before bringing it back", () => {
    add("ok", "mid");
    const [rejected, pinned, scam] = [evicted("rejected"), evicted("pinned"), evicted("scam")];
    meanwhile = () => {
      saveDraft(rejected, { coverText: "No.", answers: {} }, { db: t.db(), now });
      setDraftStatus(rejected, "rejected", { db: t.db() });
      setPriorityLevel(pinned, { levelId: null, reasons: [], source: "manual" }, { db: t.db() });
      importIncidents(JSON.stringify({ id: "1", occurredAt: now, channel: "mail", type: "x", verdict: "scam", gigKey: scam }), { db: t.db() });
    };
    // A row that would not come back counts as the row it is.
    expect(fill()).toMatchObject({ added: { mid: 1 }, leftOut: { ...NONE, "already-queued": 2, "check-failed": 1 } });
    expect(queued()).toEqual(["src:ok"]);
  });

  it("takes the write lock only to try out evicted rows and to write", () => {
    // A stored tier that is out of date is not corrected by judging.
    add("a", "top", { tier: "yellow" });
    const exec = vi.spyOn(t.db(), "exec");
    const changes = () => Number(t.db().prepare("SELECT total_changes() AS n").get()!.n);
    const before = changes();
    fill(config(), true);
    expect(changes()).toBe(before);
    expect(exec.mock.calls.filter(([sql]) => sql.startsWith("BEGIN"))).toHaveLength(1);
    exec.mockRestore();
  });

  it("stores each real fill", () => {
    add("a");
    const first = fill();
    expect(lastQueueFill({ db: t.db() })).toEqual({ ranAt: now, ...first });
    fill();
    expect(t.db().prepare("SELECT id, ran_at FROM queue_fill_runs").all()).toEqual([{ id: 1, ran_at: now }, { id: 2, ran_at: now }]);
    expect(lastQueueFill({ db: t.db() })?.added).toEqual({});
  });

  it("leaves the store as it was when it fails halfway", () => {
    add("a", "top", { tier: "yellow" });
    t.db().exec("CREATE TRIGGER broken BEFORE INSERT ON queue_fill_runs BEGIN SELECT RAISE(ABORT, 'broken'); END");
    expect(() => fill()).toThrow("broken");
    expect(queued()).toEqual([]);
    expect(getGig("src:a", { db: t.db() })?.tier).toBe("yellow");
  });
});
