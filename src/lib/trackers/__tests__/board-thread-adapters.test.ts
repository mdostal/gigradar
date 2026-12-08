import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import { expect, it } from "vitest";
import { listApplicationDue } from "../../store/application-due.js";
import { listInteractions } from "../../store/people.js";
import { linkedinTracker } from "../linkedin.js";
import { reconcileTrackerThreads } from "../reconcile.js";
import { wellfoundTracker } from "../wellfound.js";
import { seedApplication, seedGig, useTrackerDb } from "./tracker-test-helpers.js";

useTrackerDb();

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}.html`, import.meta.url), "utf8");

it.each([
  { tracker: wellfoundTracker, counterpart: "Mara Field", company: "Fern Labs", excerpt: "Could we discuss the role?" },
  { tracker: linkedinTracker, counterpart: "Taylor Gray", company: "Cedar Systems", excerpt: "Could we set up a screen?" },
])("$tracker.id extracts inbound and outbound messages and clears the due item", ({ tracker, counterpart, company, excerpt }) => {
  const threads = tracker.threads!;
  const dueReplies = () => listApplicationDue().filter((row) => row.kind === "needs-reply");
  let gigKey: string | null = null;
  if (tracker.id === "wellfound") {
    gigKey = seedGig({
      sourceId: "import", externalId: "other-832", title: "Head of Platform", company,
      url: "https://wellfound.com/jobs/832-platform",
    });
    seedApplication(gigKey);
  }

  const html = fixture(`${tracker.id}-messages`);
  const inbound = threads.parse(html);
  expect(inbound).toHaveLength(1);
  expect(inbound[0]).toMatchObject({
    counterpart, company, excerpt, direction: "inbound", lastMessageAt: "2026-12-01T09:00:00.000Z",
  });
  expect(runInNewContext(threads.extractorScript, { document: parseHTML(html).document, URL })).toEqual(inbound);

  reconcileTrackerThreads(tracker, inbound, { now: "2026-12-01T09:01:00Z" });
  expect(dueReplies()).toMatchObject([{ gigKey, company, evidence: inbound[0]!.url }]);
  expect(listInteractions()).toMatchObject([{ gigKey, personId: expect.any(Number), companyId: expect.any(Number) }]);

  const outbound = threads.parse(fixture(`${tracker.id}-messages-replied`));
  expect(outbound).toHaveLength(1);
  expect(outbound[0]).toMatchObject({
    id: inbound[0]!.id, direction: "outbound", lastMessageAt: "2026-12-01T10:00:00.000Z",
  });
  reconcileTrackerThreads(tracker, outbound, { now: "2026-12-01T10:01:00Z" });
  expect(dueReplies()).toHaveLength(0);
});
