// withTransaction() joins a transaction already open on the connection, so
// store functions that each use one can be composed into a single unit.
import { describe, expect, it } from "vitest";
import { enqueueApplication, listApplyQueue } from "../apply-queue.js";
import { withTransaction } from "../db.js";
import { useTempDb } from "./apply-store-helpers.js";

const t = useTempDb("transaction");
const item = (id: string) => ({ gigKey: `src:${id}`, platform: "lever", url: `https://jobs.lever.co/example/${id}`, role: "Staff Engineer" });

describe("withTransaction nesting", () => {
  it("commits nested work once, with the outermost call", () => {
    withTransaction(t.db(), () => {
      withTransaction(t.db(), () => enqueueApplication(item("1"), { db: t.db() }));
      // Still inside the outer transaction: the inner call did not commit it.
      expect(() => t.db().exec("BEGIN IMMEDIATE")).toThrow();
    });
    // Committed and closed: a new transaction can start.
    t.db().exec("BEGIN IMMEDIATE");
    t.db().exec("ROLLBACK");
    expect(listApplyQueue({}, { db: t.db() })).toHaveLength(1);
  });

  it("a throw after nested work rolls all of it back", () => {
    expect(() =>
      withTransaction(t.db(), () => {
        enqueueApplication(item("1"), { db: t.db() });
        withTransaction(t.db(), () => enqueueApplication(item("2"), { db: t.db() }));
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(listApplyQueue({}, { db: t.db() })).toEqual([]);
    // The connection is usable again afterwards.
    withTransaction(t.db(), () => enqueueApplication(item("3"), { db: t.db() }));
    expect(listApplyQueue({}, { db: t.db() })).toHaveLength(1);
  });
});
