// #700: a gig the scan itself closed is open again once a scan sees it live.
// What a person, an agent, mail or a tracker closed stays closed, and a gig
// with an application never goes back to "new". All data here is invented.
import { describe, expect, it } from "vitest";
import type { Gig } from "../../types.js";
import { applyApplicationDueRules, listApplicationDue } from "../application-due.js";
import type { ApplicationStage } from "../application-stages.js";
import { listStageHistory, recordApplication, recordApplicationEvent, setApplicationStage } from "../applications.js";
import { getGig, recordScan, setOutcome, setStatus } from "../gigs.js";
import { getMarketForensicsReport } from "../market-forensics.js";
import { useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("reopen-returned");
const T = (day: number) => `2026-01-0${day}T00:00:00.000Z`;
const KEY = "board:1";
const gig = (externalId: string, over: Partial<Gig> = {}): Gig => ({
  sourceId: "board", externalId, title: `Role ${externalId}`, company: `Example ${externalId}`, url: `https://example.test/jobs/${externalId}`, ...over,
});
const other = gig("2");

const scan = (gigs: Gig[], day: number) => recordScan([{ sourceId: "board", gigs }], { db: temp.db(), now: T(day) });
const stored = () => getGig(KEY, { db: temp.db() })!;
const apply = () => recordApplication(
  { gigKey: KEY, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: T(1) }, { db: temp.db() });
const history = () => listStageHistory({ gigKey: KEY }, { db: temp.db() });
const OPEN = { status: "new", outcomeSource: null, outcomeReason: null, outcomeNote: null, unavailableSince: null };

/** Seen on day 1, gone on day 2: closed by the scan. */
function closedByScan() {
  scan([gig("1"), other], 1);
  scan([other], 2);
  expect(stored()).toMatchObject({ status: "archived", outcomeSource: "scan", outcomeReason: "expired_unapplied" });
}

describe("a gig the scan closed before we applied", () => {
  it("is new again, with no outcome, when a scan sees it", () => {
    closedByScan();
    expect(scan([gig("1"), other], 3).reappeared).toEqual([KEY]);
    expect(stored()).toMatchObject({ ...OPEN, reappearedAt: T(3) });
  });

  it("heals on its next sighting when it came back in an earlier scan", () => {
    closedByScan();
    // What the store held before this fix: seen again, still archived.
    temp.db().prepare("UPDATE gigs SET unavailable_since = NULL, reappeared_at = ? WHERE key = ?").run(T(3), KEY);
    scan([gig("1"), other], 4);
    expect(stored()).toMatchObject({ ...OPEN, reappearedAt: T(3) });
  });

  it.each(["board", "another-board", "my boards: b2b (eu)"])("opens an older row whose note says it disappeared from %s", (source) => {
    closedByScan();
    // Closed and seen again before the closing kind was stored.
    temp.db().prepare("UPDATE gigs SET closed_as = NULL, unavailable_since = NULL, reappeared_at = ?, outcome_note = ? WHERE key = ?")
      .run(T(3), `Listing disappeared from ${source} before we ever applied.`, KEY);
    scan([gig("1"), other], 4);
    expect(stored()).toMatchObject(OPEN);
  });

  it.each([
    "Listing was marked closed on another-board before we ever applied.",
    "Listing expired before we ever applied.",
    "Not a fit. Listing disappeared from board before we ever applied.",
    null,
  ])("keeps an older row whose note does not say it disappeared: %s", (note) => {
    closedByScan();
    temp.db().prepare("UPDATE gigs SET closed_as = NULL, outcome_note = ? WHERE key = ?").run(note, KEY);
    scan([gig("1"), other], 3);
    expect(stored()).toMatchObject({ status: "archived", outcomeNote: note });
  });

  it("closes again when it goes away again", () => {
    closedByScan();
    scan([gig("1"), other], 3);
    scan([other], 4);
    expect(stored()).toMatchObject({ status: "archived", outcomeReason: "expired_unapplied", unavailableSince: T(4) });
  });

  it("stays closed while its source lists it as closed, in any order within the scan", () => {
    const closed = gig("1", { closed: true });
    closedByScan();
    scan([closed, other], 3);
    expect(stored().status).toBe("archived");
    scan([closed, gig("1"), other], 4);
    expect(stored()).toMatchObject({ status: "archived", unavailableSince: T(4) });
  });
});

describe("what someone else decided stays", () => {
  it.each(["archived", "ignored"] as const)("keeps a gig a person set to %s before it went away", (status) => {
    scan([gig("1"), other], 1);
    setStatus(KEY, status, { db: temp.db() });
    scan([other], 2);
    scan([gig("1"), other], 3);
    expect(stored()).toMatchObject({ status, unavailableSince: null });
  });

  it("keeps a gig a person archived after the scan had closed it", () => {
    closedByScan();
    setStatus(KEY, "archived", { db: temp.db() });
    scan([gig("1"), other], 3);
    expect(stored()).toMatchObject({ status: "archived", outcomeSource: "manual" });
  });

  it("keeps a gig a person reopened and then archived", () => {
    closedByScan();
    setStatus(KEY, "new", { db: temp.db() });
    expect(stored()).toMatchObject(OPEN);
    setStatus(KEY, "archived", { db: temp.db() });
    scan([gig("1"), other], 3);
    expect(stored().status).toBe("archived");
  });

  it("keeps an older row whose scan note a person had replaced", () => {
    closedByScan();
    temp.db().prepare("UPDATE gigs SET outcome_note = 'Not a fit' WHERE key = ?").run(KEY);
    scan([gig("1"), other], 3);
    expect(stored()).toMatchObject({ status: "archived", outcomeNote: "Not a fit" });
  });

  it.each([["rejected", "tracker"], ["filled", "mail"], ["expired_unapplied", "manual"], ["filled", "scan"]] as const)(
    "keeps outcome %s learned from %s", (reason, learnedFrom) => {
      closedByScan();
      setOutcome(KEY, reason, "Said so", { db: temp.db(), learnedFrom });
      scan([gig("1"), other], 3);
      expect(stored()).toMatchObject({ status: "archived", outcomeReason: reason });
    });
});

describe("a gig with an application never becomes new", () => {
  it("takes the ledger's status when the application was recorded after the scan closed it", () => {
    closedByScan();
    apply();
    scan([gig("1"), other], 3);
    expect(stored()).toMatchObject({ ...OPEN, status: "applied" });
    expect(history()).toHaveLength(1);
  });

  it("stays closed when only a submitted draft says it was sent", () => {
    closedByScan();
    temp.db().prepare("INSERT INTO application_drafts (gig_key, content, status, generated_at) VALUES (?, '{}', 'submitted', ?)").run(KEY, T(1));
    scan([gig("1"), other], 3);
    expect(stored().status).toBe("archived");
  });

  it.each<[ApplicationStage, string]>([["applied", "applied"], ["screen", "interview"], ["ghosted", "applied"]])(
    "restores the %s stage a scan had moved to expired", (stage, status) => {
      scan([gig("1"), other], 1);
      apply();
      setApplicationStage(KEY, stage, { source: "manual", at: T(1) }, { db: temp.db() });
      scan([other], 2);
      expect(stored()).toMatchObject({ status: "archived", outcomeReason: "withdrawn" });
      scan([gig("1"), other], 3);
      expect(stored()).toMatchObject({ ...OPEN, status });
      expect(history().at(-1)).toMatchObject({ fromStage: "expired", toStage: stage, learnedFrom: "scan", at: T(3) });
    });

  it("keeps an expired application that someone else closed, or whose board says the posting closed", () => {
    scan([gig("1"), other], 1);
    apply();
    setApplicationStage(KEY, "expired", { source: "tracker", evidence: "Expired" }, { db: temp.db() });
    scan([gig("1"), other], 2);
    expect(stored().status).toBe("archived");

    setApplicationStage(KEY, "applied", { source: "manual" }, { db: temp.db() });
    recordApplicationEvent(KEY, "posting closed", { source: "tracker" }, { db: temp.db() });
    scan([other], 3);
    scan([gig("1"), other], 4);
    expect(stored()).toMatchObject({ status: "archived", outcomeReason: "withdrawn" });
  });

  it("keeps a withdrawn gig that has no application on record", () => {
    scan([gig("1"), other], 1);
    apply();
    scan([other], 2);
    temp.db().prepare("DELETE FROM application_stage_history WHERE gig_key = ?").run(KEY);
    temp.db().prepare("DELETE FROM applications WHERE gig_key = ?").run(KEY);
    scan([gig("1"), other], 3);
    expect(stored()).toMatchObject({ status: "archived", outcomeReason: "withdrawn" });
  });

  it("does not count the restore as movement by the employer or as a second application", () => {
    scan([gig("1"), other], 1);
    apply();
    scan([other], 2);
    // Came back before the fix, restored on a later sighting.
    temp.db().prepare("UPDATE gigs SET unavailable_since = NULL, reappeared_at = ? WHERE key = ?").run(T(3), KEY);
    scan([gig("1"), other], 4);
    expect(getMarketForensicsReport({ db: temp.db(), now: T(5) }).ghosting.cohorts.sameIdRelist).toMatchObject({ total: 1, reapplied: 0 });
    const due = listApplicationDue({ nudgeAfterDays: 0 }, Date.parse(T(9)), { db: temp.db() });
    expect(due.find((item) => item.gigKey === KEY)).toMatchObject({ kind: "waiting", at: T(1) });
    applyApplicationDueRules({ closeWhenPostingCloses: true }, Date.parse(T(5)), { db: temp.db() });
    expect(stored().status).toBe("applied");
  });
});

it("reopening by hand makes the record available again", () => {
  closedByScan();
  setStatus(KEY, "new", { db: temp.db(), note: "Seen live" });
  expect(stored()).toMatchObject({ ...OPEN, outcomeNote: "Seen live" });
});
