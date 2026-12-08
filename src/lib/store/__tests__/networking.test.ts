import { describe, expect, it } from "vitest";
import { listApplicationDue } from "../application-due.js";
import { recordApplication } from "../applications.js";
import { recordScan } from "../gigs.js";
import { recordInboxMessages } from "../inbox-followups.js";
import {
  listNetworkingOpportunities, NETWORKING_KINDS, recordNetworkingOpportunity,
  updateNetworkingOpportunity, weeklyNetworkingSuggestions,
} from "../networking.js";
import { listPeople } from "../people.js";
import { at, useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("networking");

describe("networking opportunities", () => {
  it("captures a connected Gmail intro with both contacts and a due follow-up; a sweep retry preserves the outcome", () => {
    const db = temp.db();
    const opts = { db };
    const mailbox = "owner@studio.example.test";
    const mail = {
      id: "intro-1", threadId: "intro-thread", receivedAt: Date.parse(at(0)), subject: "Introduction: Ada and Noor",
      sender: "Noor Venn <noor@studio.example.test>", cc: "Ada Quill <ada@studio.example.test>",
      body: "I'd like to introduce you to Ada. This private text should stay in the mailbox.",
    };
    recordInboxMessages(mailbox, [mail], opts, "gmail");
    const [intro] = listNetworkingOpportunities(opts);
    expect(intro).toMatchObject({
      kind: "intro", platform: "email", date: at(0), status: "open",
      people: [{ name: "Ada Quill" }, { name: "Noor Venn" }],
    });
    expect(listPeople({}, opts)).toHaveLength(2);
    expect(listApplicationDue({}, Date.parse(at(1)), opts)).toContainEqual(expect.objectContaining({
      kind: "networking-follow-up", at: at(0), url: intro!.url,
    }));
    expect(weeklyNetworkingSuggestions(new Date(at(1)), opts)).toMatchObject([
      { action: "Reply to the introduction", url: expect.stringContaining("#all/intro-thread") },
    ]);
    recordScan([{ sourceId: "example", gigs: [{
      sourceId: "example", externalId: "1", title: "Fractional Architect", url: "https://example.test/1",
    }] }], opts);
    const gigKey = "example:1";
    recordApplication({ gigKey, channel: "manual", submittedAt: at(2), resumeUsed: null, answersUsed: null, confirmation: null }, opts);
    expect(updateNetworkingOpportunity(intro!.id, { outcome: "application", gigKey }, opts))
      .toMatchObject({ outcome: "application", status: "done", gigKey });
    recordInboxMessages(mailbox, [mail], opts, "gmail");
    expect(listNetworkingOpportunities(opts)).toMatchObject([{ id: intro!.id, outcome: "application", status: "done", gigKey }]);
    expect(listApplicationDue({}, Date.parse(at(3)), opts).some((item) => item.kind === "networking-follow-up")).toBe(false);
    expect(weeklyNetworkingSuggestions(new Date(at(3)), opts)).toEqual([]);
  });

  it("caps distinct suggestions over a whole week and keeps dismissed items out of later weeks", () => {
    const opts = { db: temp.db() };
    for (const [index, kind] of NETWORKING_KINDS.entries()) {
      recordNetworkingOpportunity({
        sourceRef: `fictional:${kind}`, kind, platform: "fictional",
        title: kind === "community-post" ? "Welcome a new member in platform engineering" : `Example ${kind}`,
        date: at(index), url: `https://fictional.example.test/${kind}`,
      }, opts);
    }
    expect(listNetworkingOpportunities(opts).map(({ kind }) => kind)).toEqual([...NETWORKING_KINDS]);
    const now = new Date(at(15));
    const first = weeklyNetworkingSuggestions(now, opts);
    expect(first.map(({ action }) => action)).toEqual([
      "Reply to the introduction", "Sign up for the event", "Welcome the new member",
    ]);
    updateNetworkingOpportunity(first[0]!.id, { outcome: "no-reply" }, opts);
    updateNetworkingOpportunity(first[2]!.id, { status: "dismissed" }, opts);
    expect(weeklyNetworkingSuggestions(now, opts).map(({ id }) => id)).toEqual([first[1]!.id]);
    expect(weeklyNetworkingSuggestions(new Date("2026-03-09T12:00:00Z"), opts)).toEqual([]);
  });

  it("records a meeting and multiple possible outcomes using existing people records", () => {
    const opts = { db: temp.db() };
    const input = {
      platform: "fictional", title: "Architecture roundtable", date: at(10), followUpAt: at(20),
      people: [{ name: "Ada Quill", handles: [{ channel: "email", handle: "ada@example.test" }] }],
    };
    const meeting = recordNetworkingOpportunity({ ...input, followUpAt: undefined, kind: "event", sourceRef: "meeting-1" }, opts);
    expect(meeting.followUpAt).toBe("2026-03-03T09:10:00.000Z");
    const podcast = recordNetworkingOpportunity({ ...input, kind: "podcast-call", sourceRef: "podcast-1" }, opts);
    expect(podcast.people).toEqual(meeting.people);
    expect(listApplicationDue({}, Date.parse(at(0)), opts)).toHaveLength(2);
    expect(updateNetworkingOpportunity(meeting.id, { outcome: "met" }, opts).outcome).toBe("met");
    expect(updateNetworkingOpportunity(podcast.id, { outcome: "lead" }, opts).outcome).toBe("lead");
  });
});
