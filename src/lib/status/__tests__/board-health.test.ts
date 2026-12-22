import { describe, expect, it } from "vitest";
import type { PlatformDescriptor } from "../../accounts/platforms.js";
import type { StoredSourceRun } from "../../store/source-runs.js";
import { configuredBoards, getBoardHealth, localDay, type BoardHealthReaders, type BoardInput, type HeldGig } from "../board-health.js";

// #506: every light from fixtures. Pure: injected readers, no store.
const DAY = "2026-12-10";
const LATE = "2026-12-10T22:00:00Z";

function platform(id: string, signInUrl?: string): PlatformDescriptor {
  return {
    id, label: id, home: `https://${id}.example/`, sourceIds: [id], trackerIds: [],
    profilePages: [], programPages: [], notificationPages: [], ...(signInUrl ? { signInUrl } : {}),
  };
}

const PUBLIC: BoardInput = { platform: platform("openboard"), sourceIds: ["openboard"], signedIn: false };
const SIGNED_IN: BoardInput = { platform: platform("members", "https://members.example/login"), sourceIds: ["members"], signedIn: true };

let nextId = 1;
function run(sourceId: string, partial: Partial<StoredSourceRun> = {}): StoredSourceRun {
  return {
    id: nextId++, sourceId, cycleId: null, ranAt: "2026-12-10T09:05:00Z", outcome: "ok",
    fetched: 20, new: 2, passed: 1, complete: true, errorClass: null,
    attestedBy: null, tabUrl: null, listingsSeen: null, lastListingUrl: null, ...partial,
  };
}

type Coverage = ReturnType<BoardHealthReaders["openCoverage"]>;

function readers(rows: StoredSourceRun[], extra: { openCoverage?: Coverage; applied?: number; history?: boolean; held?: HeldGig[]; done?: number } = {}): BoardHealthReaders {
  return {
    runs: (ids, since, until) => rows.filter((r) => ids.includes(r.sourceId) && r.ranAt >= since && r.ranAt < until),
    hasAnyRun: (ids) => extra.history === true || rows.some((r) => ids.includes(r.sourceId)),
    openCoverage: () => extra.openCoverage ?? 0,
    applied: () => extra.applied ?? 0,
    held: () => extra.held ?? [],
    done: () => extra.done ?? 0,
  };
}

function health(board: BoardInput, rows: StoredSourceRun[], extra: Parameters<typeof readers>[1] & { now?: string; schedule?: string } = {}) {
  const report = getBoardHealth(DAY, { now: extra.now ?? LATE, timeZone: "UTC", schedule: extra.schedule, boards: [board], readers: readers(rows, extra) });
  return report.boards[0]!;
}

describe("getBoardHealth lights", () => {
  it("worked and fullyWorked: a public board with a complete headless ok and no open coverage", () => {
    const b = health(PUBLIC, [run("openboard")], { applied: 2 });
    expect(b).toMatchObject({ light: "worked", fullyWorked: true, evidence: "headless", fix: null, crawled: 20, applied: 2 });
  });

  it("worked but not fully: open green gigs remain", () => {
    const b = health(PUBLIC, [run("openboard")], { openCoverage: 3 });
    expect(b).toMatchObject({ light: "worked", fullyWorked: false, openCoverage: 3 });
    expect(b.cause).toContain("3 open green gigs");
  });

  it("partial: a signed-in board with a headless ok and no attested visit is not worked", () => {
    const b = health(SIGNED_IN, [run("members")]);
    expect(b).toMatchObject({ light: "partial", fullyWorked: false, fix: "open-in-t3-tab", evidence: "headless" });
    expect(b.cause).toContain("Open it in the T3 tab");
  });

  it("a source needing auth makes a board without a sign-in page signed-in too", () => {
    const [board] = configuredBoards([{ id: "openboard", enabled: true }], () => "browser-session", () => platform("openboard"));
    expect(board!.signedIn).toBe(true);
    expect(health(board!, [run("openboard")]).light).toBe("partial");
  });

  it("worked with agent-attested evidence: a signed-in board after a T3-tab visit", () => {
    const visit = run("members", { attestedBy: "agent", fetched: null, complete: null, tabUrl: "https://members.example/jobs", listingsSeen: 14 });
    const b = health(SIGNED_IN, [visit]);
    expect(b).toMatchObject({ light: "worked", fullyWorked: true, evidence: "agent-attested", crawled: 14 });
  });

  it("a platform-only visit counts for its board", () => {
    const visit = run("platform:members", { attestedBy: "agent", fetched: null, complete: null, listingsSeen: 3 });
    expect(health(SIGNED_IN, [visit]).light).toBe("worked");
  });

  it("complete 0 is partial and never fullyWorked", () => {
    const b = health(PUBLIC, [run("openboard", { complete: false })]);
    expect(b).toMatchObject({ light: "partial", fullyWorked: false, fix: "retry-source" });
  });

  it("complete NULL is never fullyWorked", () => {
    const b = health(PUBLIC, [run("openboard", { complete: null }), run("openboard", { complete: null, ranAt: "2026-12-10T15:00:00Z" })]);
    expect(b.fullyWorked).toBe(false);
    expect(b.light).not.toBe("worked");
  });

  it("not-worked: only failed, headless-blocked or needs-sign-in runs and no visit", () => {
    const rows = [
      run("openboard", { outcome: "failed", complete: null }),
      run("openboard", { outcome: "headless-blocked", complete: null, ranAt: "2026-12-10T10:00:00Z" }),
      run("openboard", { outcome: "needs-sign-in", complete: null, ranAt: "2026-12-10T11:00:00Z" }),
    ];
    expect(health(PUBLIC, rows)).toMatchObject({ light: "not-worked", fullyWorked: false, fix: "retry-source" });
    const signed = health(SIGNED_IN, rows.map((r) => ({ ...r, sourceId: "members" })));
    expect(signed).toMatchObject({ light: "not-worked", fix: "open-in-t3-tab" });
  });

  it("not-yet: today before the scan schedule first fires, with nothing yet", () => {
    const b = health(PUBLIC, [], { history: true, now: "2026-12-10T07:00:00Z", schedule: "0 9 * * *" });
    expect(b).toMatchObject({ light: "not-yet", fullyWorked: false });
  });

  it("after the schedule fired with nothing that day, a board is not-worked", () => {
    expect(health(PUBLIC, [], { history: true, now: "2026-12-10T10:00:00Z", schedule: "0 9 * * *" }).light).toBe("not-worked");
    expect(health(PUBLIC, [], { history: true, now: "2026-12-12T10:00:00Z", schedule: "0 9 * * *" }).light).toBe("not-worked");
  });

  it("no-data: no source_runs row for the board at all", () => {
    expect(health(PUBLIC, [])).toMatchObject({ light: "no-data", fullyWorked: false });
  });

  it("a reader that throws gives no-data with a cause and one warning, never a throw", () => {
    const broken: BoardHealthReaders = { ...readers([]), hasAnyRun: () => { throw new Error("bad row"); } };
    const report = getBoardHealth(DAY, { now: LATE, timeZone: "UTC", boards: [PUBLIC, SIGNED_IN], readers: broken });
    expect(report.boards.map((b) => b.light)).toEqual(["no-data", "no-data"]);
    expect(report.warnings).toHaveLength(1);
  });

  it("the day is the owner's local day", () => {
    expect(localDay("2026-12-11T03:00:00Z", "America/Chicago")).toBe("2026-12-10");
    // A run at 03:00Z on the 11th is the 10th in Chicago.
    const report = getBoardHealth(DAY, {
      now: "2026-12-11T05:00:00Z", timeZone: "America/Chicago", boards: [PUBLIC],
      readers: readers([run("openboard", { ranAt: "2026-12-11T03:00:00Z" })]),
    });
    expect(report.boards[0]!.light).toBe("worked");
  });

  it("boards come from the configured sources; disabled sources and mailboxes are left out", () => {
    const boards = configuredBoards(
      [{ id: "a", enabled: true }, { id: "b", enabled: true }, { id: "off", enabled: false }, { id: "mail", enabled: true, kind: "imap-mailbox" }],
      () => "none",
      (id) => (id === "b" ? platform("a") : platform(id)),
    );
    expect(boards.map((b) => [b.platform.id, b.sourceIds])).toEqual([["a", ["a", "b"]]]);
    expect(boards[0]!.signedIn).toBe(false);
  });
});

// #565: gigs held on purpose are counted and listed apart from unworked ones.
describe("getBoardHealth held gigs", () => {
  const capHeld: HeldGig = {
    gigKey: "openboard:1", title: "Fractional CTO", company: "Acme", kind: "employer-cap",
    reason: "held: this employer's cap is used by an application sent 2026-12-01; frees 2026-12-31", releaseAt: "2026-12-31T00:00:00.000Z",
  };
  const dateHeld: HeldGig = { gigKey: "openboard:2", title: "Fractional CFO", company: "Beta", kind: "date", reason: "Deferred", releaseAt: "2026-12-14T09:00:00Z" };
  const ownerHeld: HeldGig = { gigKey: "openboard:3", title: "Fractional COO", company: "Gamma", kind: "owner", reason: "Waiting on the owner", releaseAt: null };

  it("reports unworked, held and done counts per board", () => {
    const b = health(PUBLIC, [run("openboard")], { openCoverage: 2, held: [capHeld, dateHeld], done: 5 });
    expect(b.counts).toEqual({ unworked: 2, held: 2, done: 5 });
    expect(b).toMatchObject({ light: "worked", fullyWorked: false, openCoverage: 2 });
    expect(b.cause).toBe("2 open green gigs to work · 2 held, next release 2026-12-14");
  });

  it("held gigs carry their reason and release date when there is one", () => {
    const b = health(PUBLIC, [run("openboard")], { held: [capHeld, dateHeld, ownerHeld] });
    expect(b.held).toEqual([capHeld, dateHeld, ownerHeld]);
    expect(b.held.map((g) => [g.kind, g.releaseAt])).toEqual([
      ["employer-cap", "2026-12-31T00:00:00.000Z"], ["date", "2026-12-14T09:00:00Z"], ["owner", null],
    ]);
  });

  it("a board whose only remaining gigs are held is green with a held note", () => {
    const b = health(PUBLIC, [run("openboard")], { openCoverage: 0, held: [capHeld, ownerHeld], done: 3 });
    expect(b).toMatchObject({ light: "worked", fullyWorked: true, openCoverage: 0, counts: { unworked: 0, held: 2, done: 3 } });
    expect(b.cause).toBe("Worked · 2 held, next release 2026-12-31");
  });

  it("held-only with levels: green, the breakdown shows nothing open and the held note follows", () => {
    const b = health(PUBLIC, [run("openboard")], { openCoverage: [{ label: "Alpha", count: 0 }], held: [ownerHeld] });
    expect(b).toMatchObject({ light: "worked", fullyWorked: true, counts: { unworked: 0, held: 1, done: 0 } });
    expect(b.cause).toBe("Worked · Alpha: 0 · 1 held");
  });

  it("held gigs never turn a board green without evidence", () => {
    const b = health(SIGNED_IN, [run("members")], { held: [capHeld] });
    expect(b).toMatchObject({ light: "partial", fullyWorked: false, counts: { unworked: 0, held: 1, done: 0 } });
  });

  it("no-data and an unreadable board report zero counts and nothing held", () => {
    expect(health(PUBLIC, [], { held: [capHeld], done: 2 })).toMatchObject({ counts: { unworked: 0, held: 0, done: 0 }, held: [] });
  });
});
