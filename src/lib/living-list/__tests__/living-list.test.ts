import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { describe, expect, it } from "vitest";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => DatabaseSyncType;
};
import {
  buildLivingList,
  completeLivingListRow,
  getLastLookAt,
  LIVING_LIST_SECTION_ORDER,
  markLivingListLooked,
  reconcileLivingListRows,
  snoozeLivingListRow,
  type LivingListRow,
} from "../index.js";

function makeRow(overrides: Partial<LivingListRow> & Pick<LivingListRow, "id" | "section">): LivingListRow {
  return {
    mergeKey: overrides.mergeKey ?? overrides.id,
    source: overrides.source ?? "issue",
    what: overrides.what ?? overrides.id,
    whyNow: overrides.whyNow ?? "needs attention",
    dueAt: overrides.dueAt ?? null,
    updatedAt: overrides.updatedAt ?? "2026-12-31T10:00:00.000Z",
    expiresAt: overrides.expiresAt ?? null,
    primaryAction: overrides.primaryAction ?? {
      id: `act-${overrides.id}`,
      label: "Open",
      href: "/",
      actionType: "open",
    },
    ...overrides,
  };
}

describe("living-list core model", () => {
  it("orders sections in the canonical order and sorts needs_you & booked_calls soonest first", () => {
    expect(LIVING_LIST_SECTION_ORDER).toEqual([
      "needs_you",
      "booked_calls",
      "replies",
      "outcomes",
      "ignored",
    ]);

    const snapshot = reconcileLivingListRows(
      [
        makeRow({ id: "need-later", section: "needs_you", dueAt: "2026-12-31T18:00:00.000Z" }),
        makeRow({ id: "need-soon", section: "needs_you", dueAt: "2026-12-31T12:00:00.000Z" }),
        makeRow({ id: "need-nodue", section: "needs_you", dueAt: null }),
        makeRow({ id: "call-later", section: "booked_calls", dueAt: "2026-12-31T17:00:00.000Z" }),
        makeRow({ id: "call-soon", section: "booked_calls", dueAt: "2026-12-31T13:00:00.000Z" }),
        makeRow({ id: "reply-old", section: "replies", updatedAt: "2026-12-31T08:00:00.000Z" }),
        makeRow({ id: "reply-new", section: "replies", updatedAt: "2026-12-31T11:00:00.000Z" }),
        makeRow({ id: "out-1", section: "outcomes", updatedAt: "2026-12-31T09:00:00.000Z" }),
        makeRow({ id: "ign-1", section: "ignored", ignoredReason: "Automated sender" }),
      ],
      { now: "2026-12-31T11:30:00.000Z" },
    );

    expect(snapshot.sections.needs_you.map((r) => r.id)).toEqual(["need-soon", "need-later", "need-nodue"]);
    expect(snapshot.sections.booked_calls.map((r) => r.id)).toEqual(["call-soon", "call-later"]);
    expect(snapshot.sections.replies.map((r) => r.id)).toEqual(["reply-new", "reply-old"]);
    expect(snapshot.sections.outcomes.map((r) => r.id)).toEqual(["out-1"]);
    expect(snapshot.sections.ignored.map((r) => r.id)).toEqual(["ign-1"]);
    expect(snapshot.totalActive).toBe(8);
  });

  it("merges rows by mergeKey so higher-priority facts supersede older ones", () => {
    const snapshot = reconcileLivingListRows(
      [
        makeRow({
          id: "placeholder:1",
          mergeKey: "gig-call:acme:2026-12-31T15:00:00.000Z",
          section: "needs_you",
          source: "calendar",
          what: "Unconfirmed hold",
        }),
        makeRow({
          id: "round:1",
          mergeKey: "gig-call:acme:2026-12-31T15:00:00.000Z",
          section: "booked_calls",
          source: "interview",
          what: "Acme — Technical screen",
        }),
      ],
      { now: "2026-12-31T12:00:00.000Z" },
    );

    expect(snapshot.sections.needs_you).toHaveLength(0);
    expect(snapshot.sections.booked_calls.map((r) => r.id)).toEqual(["round:1"]);
  });

  it("drops expired rows automatically", () => {
    const snapshot = reconcileLivingListRows(
      [
        makeRow({
          id: "expired-call",
          section: "booked_calls",
          expiresAt: "2026-12-31T11:00:00.000Z",
        }),
        makeRow({
          id: "active-call",
          section: "booked_calls",
          expiresAt: "2026-12-31T14:00:00.000Z",
        }),
      ],
      { now: "2026-12-31T12:00:00.000Z" },
    );

    expect(snapshot.sections.booked_calls.map((r) => r.id)).toEqual(["active-call"]);
  });

  it("persists snooze, done, and last_look_at in SQLite and reopens done rows on newer facts", () => {
    const db = new DatabaseSync(":memory:");
    const baseRow = makeRow({
      id: "cardea:1",
      section: "needs_you",
      source: "cardea",
      what: "Approve Cardea brief",
      updatedAt: "2026-12-31T10:00:00.000Z",
    });

    snoozeLivingListRow("cardea:1", "2026-12-31T13:00:00.000Z", { db, now: "2026-12-31T11:00:00.000Z" });
    expect(
      buildLivingList({ db, now: "2026-12-31T12:00:00.000Z", externalRows: [baseRow] }).sections.needs_you,
    ).toHaveLength(0);
    expect(
      buildLivingList({ db, now: "2026-12-31T13:01:00.000Z", externalRows: [baseRow] }).sections.needs_you,
    ).toHaveLength(1);

    completeLivingListRow("cardea:1", { db, now: "2026-12-31T13:05:00.000Z" });
    expect(
      buildLivingList({ db, now: "2026-12-31T13:10:00.000Z", externalRows: [baseRow] }).sections.needs_you,
    ).toHaveLength(0);

    // Newer fact after doneAt re-opens the row automatically.
    const updatedRow = { ...baseRow, updatedAt: "2026-12-31T14:00:00.000Z" };
    expect(
      buildLivingList({ db, now: "2026-12-31T14:05:00.000Z", externalRows: [updatedRow] }).sections.needs_you,
    ).toHaveLength(1);

    markLivingListLooked({ db, now: "2026-12-31T15:00:00.000Z" });
    expect(getLastLookAt({ db })).toBe("2026-12-31T15:00:00.000Z");
  });
});
