// applicationsBySentFrom feeds a Client Component on "/". node:sqlite rows have a
// null prototype, which React refuses to serialize ("Only plain objects ... can be
// passed to Client Components"), so the rows must come back as plain objects.
import { expect, it } from "vitest";
import { recordApplication } from "../applications.js";
import { ensureGig } from "../gigs.js";
import { applicationsBySentFrom } from "../mailbox-runs.js";
import { useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("mailbox-runs-plain-rows");

it("returns plain objects that React can pass to a Client Component", () => {
  for (const id of ["a", "b"]) {
    const { key } = ensureGig({
      sourceId: "board", externalId: id, title: `Widget Engineer ${id}`, company: "Example Labs", url: `https://example.test/jobs/${id}`,
    }, { db: temp.db() });
    recordApplication({
      gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null,
      submittedAt: "2026-11-01T00:00:00.000Z", sentFrom: "owner@example.test",
    }, { db: temp.db() });
  }
  const rows = applicationsBySentFrom({ db: temp.db() });
  expect(rows).toEqual([{ address: "owner@example.test", applications: 2 }]);
  for (const row of rows) expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
});
