import { expect, it } from "vitest";
import { parseGmailMessage } from "../../inbox/gmail-sweep.js";
import { recordNetworkingMail } from "../../inbox/networking.js";
import { upsertEpisode } from "../episodes.js";
import { listNetworkingFollowUps, listNetworkingOpportunities, recordNetworkingOpportunity, weeklyNetworkingSuggestions } from "../networking.js";
import { recordInteraction } from "../people.js";
import { listOpenReviewActions, saveWeeklyReview } from "../weekly-reviews.js";
import { at, useTempDb } from "./apply-store-helpers.js";

const opts = useTempDb("intro-evidence");
const email = "alex@example.test";
const name = "Alex Smith";
function intro(handle = email) {
  return recordNetworkingOpportunity({
    sourceRef: handle, kind: "intro", platform: "community", title: "Introduction",
    platformLabel: "Unanswered", date: at(0), url: "https://example.test/intro",
    people: [{ name, handles: [{ channel: "email", handle }] }],
  }, { db: opts.db() });
}
function meeting(address = email, minutes = 10) {
  upsertEpisode({
    source: "circleback", externalId: String(minutes), occurredAt: at(minutes), title: "Notes",
    participants: [{ name, email: address }], body: "I'll send the portfolio link.",
  }, { db: opts.db() });
}
function result() {
  return listNetworkingOpportunities({ db: opts.db() })[0]!.reconciliation!;
}

it("keeps a booking separate from attendance", () => {
  const item = intro();
  recordInteraction({ personId: item.people[0]!.id, kind: "interview", occurredAt: at(5),
    source: "calendar", summary: "Meeting booked" }, { db: opts.db() });
  expect(result()).toMatchObject({ platformLabel: "Unanswered", action: "Reply to the introduction",
    evidence: [{ kind: "booked", at: at(5) }] });
});

it("replaces a reserved reply with only the pending promise", () => {
  const db = opts.db();
  const item = intro();
  const weekly = () => weeklyNetworkingSuggestions(new Date(at(20)), { db });
  const action = weekly()[0]!.action;
  saveWeeklyReview({ slot: "test", takenAt: at(2), accounts: [], improvementIdeas: [] }, [{
    introId: item.id, introAction: action, id: "reply", title: action, accountId: "test",
    proposedText: action, url: item.url!, prep: "", rank: 30,
  }], { db });
  meeting();
  expect(listOpenReviewActions({ db })).toEqual([]);
  expect(weekly()[0]!.action).toBe("Send the promised link");
  expect(result().manualCorrection).toContain("met");
  expect(listNetworkingFollowUps({ db })[0]!.title).toContain("promised link");
});

it("suppresses completed asks after delivery and reply without changing status or exposing bodies", () => {
  const db = opts.db();
  intro();
  meeting();
  const sent = parseGmailMessage({ id: "s", threadId: "t", internalDate: String(Date.parse(at(15))), labelIds: ["SENT"],
    payload: { headers: [{ name: "To", value: email }], mimeType: "text/plain",
      body: { data: Buffer.from("Here's the link https://private.example.test").toString("base64url") } } })!;
  const reply = { id: "r", threadId: "t", receivedAt: Date.parse(at(16)), sender: email, subject: "Re: Intro", body: "Thanks!" };
  for (let i = 0; i < 2; i++) recordNetworkingMail("me@example.test", [reply, sent], () => "", { db });
  expect(result().evidence.map(e => e.kind).sort()).toEqual(["attended", "delivered-link", "promised-link", "received", "sent"]);
  expect(JSON.stringify(result())).not.toContain("private");
  expect(listNetworkingOpportunities({ db })[0]!.status).toBe("open");
  expect(listNetworkingFollowUps({ db })).toEqual([]);
  expect(weeklyNetworkingSuggestions(new Date(at(17)), { db })).toEqual([]);
});

it("does not join namesakes, earlier or late meetings, or name-only intros", () => {
  const first = intro();
  expect(intro("other@example.test").people[0]!.id).not.toBe(first.people[0]!.id);
  meeting("other@example.test");
  meeting(email, -1);
  meeting(email, 31 * 1440);
  expect(result().evidence).toEqual([]);
  expect(intro("").id).toBeTruthy();
  expect(listNetworkingOpportunities({ db: opts.db() })[2]!.reconciliation?.unresolved).toBe(true);
});
