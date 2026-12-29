// Board care end to end (#661) on an isolated store, invented accounts and
// a fake clock. 2026-12-28 is a Monday.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { openIsolatedDb } from "../../../store/db.js";
import { listCareItems, readRotaAssignments, setCareItemStatus } from "../../../store/board-care.js";
import { recordProfileSnapshots } from "../../../store/profile-snapshots.js";
import * as profileAudit from "../../profile-audit.js";
import { readBoardCare, recordBoardCareCheck, refreshBoardCareRota } from "../index.js";

const db = openIsolatedDb();
afterAll(() => db.close());
afterEach(() => vi.restoreAllMocks());
afterEach(() => db.exec("DELETE FROM board_care_rota; DELETE FROM board_care_checks; DELETE FROM board_care_items; DELETE FROM profile_snapshots"));

const accounts = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"].map((id) => ({ id, platform: "example-board", editUrl: `https://board.example/${id}/edit` }));
const raw = {
  profile: { timezone: "UTC", homeBase: { city: "Springfield", lat: 0, lng: 0 } },
  accounts,
  applyProfile: { resumes: [{ id: "r1", label: "Resume 2026", path: "resume-2026.pdf", uploadedAt: "2026-01-01T00:00:00Z" }] },
  boardCare: { fixPolicy: { confirmedFacts: "apply" } },
};
const at = (iso: string) => new Date(iso);
const monday = at("2026-12-28T08:00:00Z");

describe("board care", () => {
  it("reads without writing, then stores the rota once refreshed", () => {
    const view = readBoardCare(raw, { db, now: monday })!;
    expect(view.rota.assignments.map((a) => a.day)).toEqual(["monday", "tuesday", "wednesday", "thursday", "friday", "monday"]);
    expect(readRotaAssignments({ db }).size).toBe(0);
    expect(refreshBoardCareRota(raw, { db, now: monday })).toHaveLength(6);
    expect(refreshBoardCareRota(raw, { db, now: monday })).toEqual([]);
    expect(readBoardCare(raw, { db, now: monday })!.today.due.map((d) => d.accountId)).toEqual(["alpha", "zeta"]);
  });

  it("is off only when the owner turns it off", () => {
    expect(readBoardCare({ ...raw, boardCare: { enabled: false } }, { db, now: monday })).toBeUndefined();
    expect(refreshBoardCareRota({ ...raw, boardCare: { enabled: false } }, { db, now: monday })).toEqual([]);
  });

  it("finds a hidden profile and a saved edit missing from the public page in the stored snapshots", async () => {
    const fields = { headline: "Fractional operator", location: "Springfield" };
    recordProfileSnapshots([
      { accountId: "alpha", platform: "example-board", takenAt: "2026-12-27T10:00:00Z", view: "editor", fields: { ...fields, headline: "Fractional COO" } },
      { accountId: "alpha", platform: "example-board", takenAt: "2026-12-27T10:01:00Z", view: "public", url: "https://board.example/alpha", fields: { ...fields, visibility: "hidden" } },
    ], { db });
    const check = await recordBoardCareCheck(raw, "alpha", { signedIn: true }, { db, now: monday });
    expect(check.areas.find((a) => a.area === "published")).toMatchObject({
      status: "finding", notes: ["The profile is set to hidden.", "A saved edit to headline is not on the public page."],
    });
    expect(check.areas.find((a) => a.area === "location")?.status).toBe("ok");
    expect(listCareItems({ status: "open" }, { db }).map((i) => i.kind === "fix" && i.item.kind)).toEqual(["publish"]);
  });

  it("briefs what was fixed, what needs the owner, and sites not checked in 7 days", async () => {
    const placed = at("2026-12-14T08:00:00Z");
    refreshBoardCareRota(raw, { db, now: placed });
    const check = await recordBoardCareCheck(raw, "beta", {
      signedIn: false,
      editor: { location: "Shelbyville", completenessHints: ["Record an intro video"] },
      resume: { title: "Resume 2019" },
    }, { db, now: at("2026-12-27T09:00:00Z") });
    const fact = check.fixes.find((f) => f.area === "location")!;
    expect(fact).toMatchObject({ mode: "apply", text: "Springfield" });
    expect(setCareItemStatus(fact.id, "applied", "2026-12-27T09:30:00Z", { db })).toBe(true);
    expect(setCareItemStatus("no-such-item", "done", "2026-12-27T09:30:00Z", { db })).toBe(false);

    const brief = readBoardCare(raw, { db, now: monday })!.brief;
    expect(brief.fixed).toEqual([{ accountId: "beta", text: "Springfield" }]);
    expect(brief.needsOwner.approvals.map((f) => f.kind)).toEqual(["deletion"]);
    expect(brief.needsOwner.ready).toEqual([]);
    expect(brief.needsOwner.tasks.map((t) => t.kind)).toEqual(["sign-in", "video"]);
    expect(brief.unchecked.map((u) => u.accountId)).toEqual(["alpha", "gamma", "delta", "epsilon", "zeta"]);

    // A policy change applies to items already stored.
    const strict = readBoardCare({ ...raw, boardCare: {} }, { db, now: monday })!.brief;
    expect(strict.fixed).toHaveLength(1);
  });

  it("resolves an item a later check no longer finds, but not one in an area it did not read", async () => {
    const first = await recordBoardCareCheck(raw, "gamma", {
      signedIn: false, editor: { location: "Shelbyville", completenessHints: [] },
    }, { db, now: at("2026-12-21T09:00:00Z") });
    expect(first.fixes.map((f) => f.area)).toEqual(["location"]);
    // Fixed by hand on the board; the session was not looked at this time.
    await recordBoardCareCheck(raw, "gamma", { editor: { location: "Springfield", completenessHints: [] } }, { db, now: monday });
    const items = listCareItems({}, { db });
    expect(items.map((i) => `${i.kind}:${i.status}`).sort()).toEqual(["fix:resolved", "owner:open"]);
    expect(readBoardCare(raw, { db, now: monday })!.brief.needsOwner.ready).toEqual([]);
  });

  it("drops an open fact fix once the owner's fact changes, and lists fixes marked approved apart, never as ready", async () => {
    const check = await recordBoardCareCheck(raw, "delta", {
      editor: { location: "Shelbyville", completenessHints: [] }, resume: { title: "Resume 2019" },
    }, { db, now: at("2026-12-27T09:00:00Z") });
    const moved = { ...raw, profile: { ...raw.profile, homeBase: { city: "Shelbyville", lat: 0, lng: 0 } } };
    expect(readBoardCare(moved, { db, now: monday })!.brief.needsOwner.ready).toEqual([]);

    const deletion = check.fixes.find((f) => f.kind === "deletion")!;
    expect(() => setCareItemStatus(deletion.id, "done", "2026-12-27T10:00:00Z", { db })).toThrow(/not "done"/);
    expect(setCareItemStatus(deletion.id, "approved", "2026-12-27T10:00:00Z", { db })).toBe(true);
    const brief = readBoardCare(moved, { db, now: monday })!.brief;
    expect(brief.needsOwner.approvals).toEqual([]);
    // The mark is not proof the owner approved (#751): the fix is never ready on it alone.
    expect(brief.needsOwner.ready).toEqual([]);
    expect(brief.needsOwner.markedApproved.map((f) => f.kind)).toEqual(["deletion"]);
  });

  it("treats an unflagged feature named like a paid one as paid under free only, and trusts the reader's flag", async () => {
    const free = { ...raw, boardCare: { freeOnly: true } };
    const check = await recordBoardCareCheck(free, "epsilon", {
      newFeatures: [{ title: "Premium membership" }, { title: "Portfolio section" }, { title: "Featured work", paid: false }],
    }, { db, now: monday });
    expect(check.fixes.map((f) => f.text)).toEqual(["Start using Portfolio section.", "Start using Featured work."]);
    expect(check.suppressed).toBe(1);
  });

  it("keeps reader-reported tasks and unused features, resolves an approved fix that is gone, and reopens one still there", async () => {
    const editor = { location: "Springfield", completenessHints: [] };
    const first = await recordBoardCareCheck(raw, "zeta", {
      editor, resume: { title: "Resume 2019" }, newFeatures: [{ title: "Portfolio section" }],
      ownerTasks: [{ kind: "interview", title: "Book the vetting call" }],
    }, { db, now: at("2026-12-21T09:00:00Z") });
    const deletion = first.fixes.find((f) => f.kind === "deletion")!;
    setCareItemStatus(deletion.id, "approved", "2026-12-21T10:00:00Z", { db });
    // The owner swapped the resume by hand; the reader listed no tasks and the watch saw a different feature.
    await recordBoardCareCheck(raw, "zeta", { editor, resume: { title: "Resume 2026.pdf" }, newFeatures: [{ title: "Rate card" }] }, { db, now: monday });
    const status = (pred: (i: ReturnType<typeof listCareItems>[number]) => boolean) => listCareItems({}, { db }).find(pred)?.status;
    expect(status((i) => i.item.id === deletion.id)).toBe("resolved");
    expect(status((i) => i.kind === "owner")).toBe("open");
    expect(status((i) => i.kind === "fix" && i.item.text === "Start using Portfolio section.")).toBe("open");

    const rateCard = listCareItems({}, { db }).find((i) => i.kind === "fix" && i.item.text === "Start using Rate card.")!;
    setCareItemStatus(rateCard.item.id, "applied", "2026-12-28T09:00:00Z", { db });
    await recordBoardCareCheck(raw, "zeta", { editor, newFeatures: [{ title: "Rate card" }] }, { db, now: at("2026-12-28T10:00:00Z") });
    expect(status((i) => i.item.id === rateCard.item.id)).toBe("open");
  });

  it("reads the profile audit's findings without asking the model for wording (#751)", async () => {
    const audit = vi.spyOn(profileAudit, "auditProfiles");
    await recordBoardCareCheck(raw, "alpha", {}, { db, now: monday });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ wording: false }));
  });

  it("refuses an account that is not in the registry", async () => {
    await expect(recordBoardCareCheck(raw, "nope", {}, { db, now: monday })).rejects.toThrow(/no account/);
  });
});
