import { expect, it } from "vitest";
import { exportPeopleMemory } from "../../people/index.js";
import { listApplicationDue } from "../../store/application-due.js";
import { getDb } from "../../store/db.js";
import { listInteractions } from "../../store/people.js";
import { listTrackerSnapshots } from "../../store/tracker-snapshots.js";
import { pageExtractor } from "../extract.js";
import { syncTracker } from "../reconcile.js";
import { registerTracker, type TrackerThread } from "../tracker.js";
import { seedApplication, seedGig, useTrackerDb } from "./tracker-test-helpers.js";

useTrackerDb();

it("syncs an inbound thread, links it and keeps its excerpt out of exports", async () => {
  const origin = "https://board.example.com";
  const key = seedGig({
    sourceId: "import", externalId: "other-3", title: "Head of Platform",
    company: "Juniper Labs", url: `${origin}/jobs/3`,
  });
  seedApplication(key);
  const inbound: TrackerThread = {
    id: "thread-8", counterpart: "Mara Field", company: "Juniper Labs",
    jobUrl: `${origin}/jobs/3`, url: `${origin}/messages/thread-8`,
    lastMessageAt: "2026-12-01T09:00:00Z", direction: "inbound",
    excerpt: "PRIVATE: invented message content",
  };
  const unplaced: TrackerThread = {
    ...inbound, id: "thread-9", counterpart: "Taylor Gray", company: "Arbor Systems",
    jobUrl: undefined, url: `${origin}/messages/thread-9`, excerpt: "Message on WhatsApp",
  };
  const outbound: TrackerThread = {
    ...inbound, direction: "outbound", jobUrl: undefined,
    lastMessageAt: "2026-12-01T10:00:00Z",
  };
  let threads = [inbound, unplaced];
  const extractor = pageExtractor((doc): TrackerThread[] =>
    JSON.parse(doc.querySelector("script")?.textContent ?? "[]"));
  const trackerId = "fixture-board-threads";
  registerTracker({
    id: trackerId, label: "Invented Board", auth: "browser-session", labels: {},
    listUrl: `${origin}/applications`, fetchApplications: async () => [],
    threads: {
      pageUrls: [`${origin}/messages`],
      extractorScript: extractor.script,
      parse: extractor.parse,
      fetch: async () => extractor.parse(`<script type="application/json">${JSON.stringify(threads)}</script>`),
    },
  });
  const config = { sources: [{ id: trackerId, enabled: true, settings: {} }] } as Parameters<typeof syncTracker>[1];
  const dueReplies = () => listApplicationDue().filter((row) => row.kind === "needs-reply");

  await syncTracker(trackerId, config, { now: "2026-12-01T09:01:00Z" });
  expect(dueReplies()).toMatchObject([
    { gigKey: null, title: "Taylor Gray", company: "Arbor Systems", recruiterLabel: "likely-scam" },
    { gigKey: key, title: "Head of Platform", evidence: inbound.url },
  ]);
  expect(listInteractions()).toEqual(expect.arrayContaining([
    expect.objectContaining({ gigKey: key, personId: expect.any(Number), companyId: expect.any(Number) }),
    expect.objectContaining({ gigKey: null, personId: expect.any(Number), companyId: expect.any(Number) }),
  ]));
  expect(getDb().prepare("SELECT excerpt FROM board_message_threads WHERE thread_id = ?").get(inbound.id))
    .toMatchObject({ excerpt: inbound.excerpt });

  threads = [outbound];
  await syncTracker(trackerId, config, { now: "2026-12-01T10:01:00Z" });
  threads = [inbound];
  await syncTracker(trackerId, config, { now: "2026-12-01T11:01:00Z" });
  expect(dueReplies().map((row) => row.evidence)).toEqual([unplaced.url]);
  expect(listInteractions({ gigKeys: [key] })).toHaveLength(2);
  expect(JSON.stringify(exportPeopleMemory({ includeContactDetails: true }))).not.toContain(inbound.excerpt);
  expect(JSON.stringify(listTrackerSnapshots({ trackerId }))).not.toContain(inbound.excerpt);
});

it("keeps the application snapshot and reports a messaging fetch failure separately", async () => {
  const trackerId = "fixture-board-message-failure";
  const origin = "https://board.example.com";
  registerTracker({
    id: trackerId, label: "Invented Board", auth: "browser-session",
    labels: { Pending: { stage: "applied" } },
    listUrl: `${origin}/applications`,
    fetchApplications: async () => [{ company: "Juniper Labs", title: "Platform Lead", stageLabel: "Pending" }],
    threads: {
      pageUrls: [`${origin}/messages`],
      extractorScript: "[]",
      parse: () => [],
      fetch: async () => { throw new Error("Private browser error"); },
    },
  });
  const config = { sources: [{ id: trackerId, enabled: true, settings: {} }] } as Parameters<typeof syncTracker>[1];

  const result = await syncTracker(trackerId, config);
  expect(result.found).toMatchObject([{ stage: "applied" }]);
  expect(result.threadError).toBe("Board messages could not be synced.");
  expect(listTrackerSnapshots({ trackerId })).toHaveLength(1);
});
