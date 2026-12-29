// Board care end to end (#661) on an isolated store, invented accounts and
// a fake clock. 2026-12-28 is a Monday.
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { openIsolatedDb } from "../../../store/db.js";
import { listCareItems, readRotaAssignments, setCareItemStatus } from "../../../store/board-care.js";
import { recordProfileSnapshots } from "../../../store/profile-snapshots.js";
import { readBoardCare, recordBoardCareCheck, refreshBoardCareRota } from "../index.js";

const db = openIsolatedDb();
afterAll(() => db.close());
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

  it("refuses an account that is not in the registry", async () => {
    await expect(recordBoardCareCheck(raw, "nope", {}, { db, now: monday })).rejects.toThrow(/no account/);
  });
});
