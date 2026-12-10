import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import { expect, it } from "vitest";
import { listApplicationDue } from "../../store/application-due.js";
import { listInteractions } from "../../store/people.js";
import { isOnLinkedInMessages, linkedinTracker } from "../linkedin.js";
import { VerificationChallengeError } from "../../sources/verification-challenge.js";
import { reconcileTrackerThreads } from "../reconcile.js";
import { isOnWellfoundMessages, wellfoundTracker } from "../wellfound.js";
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
  const primary = inbound.find((thread) => thread.counterpart === counterpart);
  expect(primary).toMatchObject({
    counterpart, company, excerpt, direction: "inbound", lastMessageAt: "2026-12-01T09:00:00.000Z",
  });
  expect(inbound.map((thread) => thread.counterpart).sort()).toEqual([counterpart, "Quinn Hale"].sort());
  expect(inbound.some((thread) => /yesterday|no sender|lee shore/i.test(thread.counterpart))).toBe(false);
  expect(runInNewContext(threads.extractorScript, { document: parseHTML(html).document, URL })).toEqual(inbound);

  reconcileTrackerThreads(tracker, inbound, { now: "2026-12-01T09:01:00Z" });
  expect(dueReplies()).toEqual(expect.arrayContaining([expect.objectContaining({ gigKey, company, evidence: primary!.url })]));
  expect(listInteractions()).toEqual(expect.arrayContaining([
    expect.objectContaining({ gigKey, personId: expect.any(Number), companyId: expect.any(Number) }),
  ]));

  const outbound = threads.parse(fixture(`${tracker.id}-messages-replied`));
  expect(outbound).toHaveLength(1);
  expect(outbound.find((thread) => thread.counterpart === counterpart)).toMatchObject({
    id: primary!.id, direction: "outbound", lastMessageAt: "2026-12-01T10:00:00.000Z",
  });
  reconcileTrackerThreads(tracker, outbound, { now: "2026-12-01T10:01:00Z" });
  expect(dueReplies().map((row) => row.evidence)).not.toContain(primary!.url);
  expect(dueReplies().some((row) => row.company === "Northwind Studio")).toBe(true);
});

it.each([
  { url: "https://wellfound.com/jobs/messages", title: "Messages | Wellfound", signedIn: true },
  { url: "https://wellfound.com/jobs/messages/1234", title: "Messages | Wellfound", signedIn: true },
  // A stale session lands on the public home page, not the sign-in page.
  { url: "https://wellfound.com/", title: "Wellfound | Startup Jobs", signedIn: false },
  { url: "https://wellfound.com/login", title: "Log In | Wellfound", signedIn: false },
])("Wellfound inbox auth check: $url -> $signedIn", async ({ url, title, signedIn }) => {
  const page = { url: () => url, title: async () => title, textContent: async () => "Continue with Google" };
  expect(await isOnWellfoundMessages(page)).toBe(signedIn);
});

it.each([
  { url: "https://www.linkedin.com/messaging/", signedIn: true },
  { url: "https://www.linkedin.com/messaging/thread/cedar-42/", signedIn: true },
  { url: "https://www.linkedin.com/feed/", signedIn: false },
  { url: "https://www.linkedin.com/uas/login", signedIn: false },
])("LinkedIn inbox auth check: $url -> $signedIn", ({ url, signedIn }) => {
  expect(isOnLinkedInMessages({ url: () => url })).toBe(signedIn);
});

it("LinkedIn inbox auth check throws on a checkpoint", () => {
  expect(() => isOnLinkedInMessages({ url: () => "https://www.linkedin.com/checkpoint/challenge/" })).toThrow(VerificationChallengeError);
});
