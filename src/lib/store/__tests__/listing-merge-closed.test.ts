// PANT-1960: a repost whose off-site Apply URL names another board's
// listing merges with that listing, and a source's own closed state marks
// the stored gig unavailable even on an incremental scan. Invented listings.
import { expect, it } from "vitest";
import { getGig, listGigs, recordScan } from "../index.js";
import { resolveGigKey } from "../gigs.js";
import { useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("listing-merge-closed");

const direct = {
  sourceId: "ladders", externalId: "5550001", title: "VP of Engineering", company: "Acme Widgets Co",
  url: "https://www.theladders.com/job/vp-engineering-acme-widgets-remote_5550001",
};
const repost = {
  sourceId: "linkedin", externalId: "4100000001", title: "VP of Engineering",
  url: "https://www.linkedin.com/jobs/view/vp-of-engineering-at-ladders-4100000001",
  applyUrl: "https://www.theladders.com/job/vp-engineering-acme-widgets-remote_5550001",
  rate: { unit: "year" as const, min: 220_000, max: 260_000 },
};

it("merges a LinkedIn repost into the direct Ladders listing by the Apply URL's job id, in either order", () => {
  const db = temp.db();
  const first = recordScan([{ sourceId: "ladders", gigs: [direct], isFullScan: false }], { db });
  const key = first.upserted[0]!.key;
  expect(recordScan([{ sourceId: "linkedin", gigs: [repost] }], { db }).upserted).toEqual([{ key, inserted: false }]);
  expect(listGigs({}, { db })).toHaveLength(1);
  expect(resolveGigKey("linkedin:4100000001", { db })).toBe(key);

  // An alert email naming the same Ladders job lands on the same gig too.
  const email = { sourceId: "gmail-digest", externalId: direct.url, title: "VP of Engineering", url: direct.url };
  expect(recordScan([{ sourceId: "gmail-digest", gigs: [email], isFullScan: false }], { db }).upserted).toEqual([{ key, inserted: false }]);
  expect(listGigs({}, { db })).toHaveLength(1);
});

it("keeps a repost whose Apply URL names a different Ladders job as its own gig", () => {
  const db = temp.db();
  recordScan([{ sourceId: "ladders", gigs: [direct], isFullScan: false }], { db });
  const other = { ...repost, externalId: "4100000009", applyUrl: "https://www.theladders.com/job/vp-engineering-other_5550009" };
  expect(recordScan([{ sourceId: "linkedin", gigs: [other] }], { db }).upserted[0]!.inserted).toBe(true);
  expect(listGigs({}, { db })).toHaveLength(2);
});

it("marks a stored gig unavailable when an incremental source shows it closed, and never inserts a closed one", () => {
  const db = temp.db();
  const key = recordScan([{ sourceId: "ladders", gigs: [direct], isFullScan: false }], { db }).upserted[0]!.key;
  expect(getGig(key, { db })?.unavailableSince).toBeNull();

  // The LinkedIn repost of the same job now says "No longer accepting applications".
  const closed = { ...repost, closed: true };
  const summary = recordScan([{ sourceId: "linkedin-feed", gigs: [{ ...closed, sourceId: "linkedin-feed" }], isFullScan: false }], { db, now: "2026-12-05T12:00:00Z" });
  expect(summary.flaggedUnavailable).toEqual([key]);
  expect(getGig(key, { db })?.unavailableSince).toBe("2026-12-05T12:00:00Z");

  const neverSeen = { ...direct, externalId: "5550003", url: "https://www.theladders.com/job/head-of-data-globex-chicago-il_5550003", closed: true };
  expect(recordScan([{ sourceId: "ladders", gigs: [neverSeen], isFullScan: false }], { db }).upserted).toEqual([]);
  expect(listGigs({}, { db })).toHaveLength(1);
});
