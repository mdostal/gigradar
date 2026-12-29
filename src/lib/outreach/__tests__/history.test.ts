import { describe, expect, it } from "vitest";
import { assessReply, buildPersonHistory, cardeaContext, historyNote, isPleasantry, type ChannelRead, type HistoryMessage } from "../history.js";

const msg = (channel: string, at: string, mine: boolean, text: string, more: Partial<HistoryMessage> = {}): HistoryMessage =>
  ({ channel, account: channel === "email" ? "owner@example.com" : null, from: mine ? "Owner <owner@example.com>" : "Robin <robin@example.org>", at, text, mine, ...more });
const read = (channel: string, account: string | null, messages: HistoryMessage[]): ChannelRead => ({ channel, account, messages });

describe("a person's history across channels", () => {
  it("says who spoke last, on which channel and when", () => {
    const history = buildPersonHistory([
      read("email", "owner@example.com", [msg("email", "2026-11-02T10:00:00Z", true, "Here is my rate card."), msg("email", "2026-11-03T09:00:00Z", false, "Thanks, reviewing it.")]),
      read("linkedin", null, [msg("linkedin", "2026-11-04T15:30:00Z", false, "Can we talk on Friday about the scope?")]),
    ], [{ channel: "email", account: "owner@example.com" }, { channel: "linkedin", account: null }]);
    expect(history.lastSpoke).toEqual({ who: "them", channel: "linkedin", account: null, at: "2026-11-04T15:30:00Z", from: "Robin <robin@example.org>" });
    expect(history.messages.map((m) => m.channel)).toEqual(["email", "email", "linkedin"]);
    expect(history.complete).toBe(true);
    expect(assessReply(history)).toMatchObject({ verdict: "reply", status: "ready" });
  });

  it("names a channel that could not be read, and the draft is incomplete, not ready", () => {
    const history = buildPersonHistory([
      read("email", "owner@example.com", [msg("email", "2026-11-03T09:00:00Z", false, "Could you share your availability for next week?")]),
      { channel: "email", account: "second-mailbox", error: "The mailbox's sign-in no longer works." },
    ], [{ channel: "email", account: "owner@example.com" }, { channel: "linkedin", account: null }]);
    expect(history.unread).toEqual([
      { channel: "email", account: "second-mailbox", reason: "The mailbox's sign-in no longer works." },
      { channel: "linkedin", account: null, reason: "Nobody read this channel." },
    ]);
    expect(history.complete).toBe(false);
    const assessment = assessReply(history);
    expect(assessment).toMatchObject({ verdict: "reply", status: "incomplete" });
    expect(assessment.reasons.join(" ")).toContain("Could not read email (second-mailbox)");
    expect(historyNote(history, assessment)).toContain("INCOMPLETE, not ready: email (second-mailbox), linkedin");
  });

  it("calls the order a guess when a channel's last time can't be read", () => {
    const history = buildPersonHistory([
      read("email", "owner@example.com", [msg("email", "2026-11-03T09:00:00Z", false, "What is your day rate?")]),
      read("linkedin", null, [msg("linkedin", "yesterday", true, "Following up on my mail.")]),
    ]);
    expect(history.complete).toBe(false);
    expect(history.gaps.join(" ")).toContain("who spoke last across channels is a guess");
  });

  it("drafts nothing when the owner's message is last and unanswered, unless the owner asks", () => {
    // Robin wrote by mail; the owner already answered on LinkedIn. A reply from the mail thread alone would stack.
    const history = buildPersonHistory([
      read("email", "owner@example.com", [msg("email", "2026-11-03T09:00:00Z", false, "Are you open to a 3-month engagement?")]),
      read("linkedin", null, [msg("linkedin", "2026-11-03T12:00:00Z", true, "Yes, happy to talk. Does Thursday work?")]),
    ]);
    expect(history.lastSpoke).toMatchObject({ who: "owner", channel: "linkedin" });
    const wait = assessReply(history);
    expect(wait).toMatchObject({ verdict: "wait", status: "no-draft" });
    expect(wait.reasons[0]).toContain("is the last one and nobody has answered it");
    expect(assessReply(history, { ownerAsked: true })).toMatchObject({ verdict: "reply", status: "ready" });
  });

  it("needs no reply to a greeting already returned", () => {
    const history = buildPersonHistory([read("linkedin", null, [
      msg("linkedin", "2026-11-01T10:00:00Z", true, "Hi Robin, great to connect!"),
      msg("linkedin", "2026-11-01T11:00:00Z", false, "Hi, nice to connect too! Best, Robin"),
    ])]);
    const assessment = assessReply(history);
    expect(assessment).toMatchObject({ verdict: "no-reply-needed", status: "no-draft" });
    expect(assessment.reasons[0]).toContain("only returned the greeting");
  });

  it("tells a greeting from a message that says something", () => {
    expect(isPleasantry("Thanks, you too!")).toBe(true);
    expect(isPleasantry("Happy new year, Sam!")).toBe(true);
    expect(isPleasantry("Thanks! Can you send the contract?")).toBe(false);
    expect(isPleasantry("Thanks, sounds good, let's do Tuesday at ten then")).toBe(false);
    // A greeting the owner never gave is not "already returned".
    const first = buildPersonHistory([read("linkedin", null, [msg("linkedin", "2026-11-01T11:00:00Z", false, "Hi, nice to connect!")])]);
    expect(assessReply(first).verdict).toBe("reply");
  });

  it.each(["Yes please, thanks!", "Sure, thanks!", "Thanks, Tuesday works", "Approved, thanks", "No thanks"])(
    "keeps a short answer to a question eligible for a reply: %s", (answer) => {
      const history = buildPersonHistory([read("email", "owner@example.com", [
        msg("email", "2026-11-01T09:00:00Z", true, "Hi Robin, great to connect!"),
        msg("email", "2026-11-01T10:00:00Z", true, "Shall I send over my portfolio and rates?"),
        msg("email", "2026-11-01T11:00:00Z", false, answer),
      ])]);
      expect(assessReply(history).verdict).toBe("reply");
    },
  );

  it("needs no reply to a sales sequence", () => {
    const nudges = buildPersonHistory([read("email", "owner@example.com", [
      msg("email", "2026-11-01T10:00:00Z", false, "We help consultants fill their pipeline."),
      msg("email", "2026-11-04T10:00:00Z", false, "Just following up on my note below."),
      msg("email", "2026-11-08T10:00:00Z", false, "Last try: worth a quick chat?"),
    ])]);
    expect(assessReply(nudges)).toMatchObject({ verdict: "no-reply-needed" });
    const bulk = buildPersonHistory([read("email", "owner@example.com", [
      msg("email", "2026-11-01T10:00:00Z", false, "Our new offer for you. Unsubscribe here.", { from: "Deals <news@updates.example.net>" }),
    ])]);
    expect(assessReply(bulk).reasons[0]).toContain("automated or bulk mailer");
  });

  it("flags cold outreach that calls a job a mandate for a company and sender check", () => {
    const history = buildPersonHistory([read("email", "owner@example.com", [
      msg("email", "2026-11-01T10:00:00Z", false, "I am retained on a confidential interim CTO mandate. Interested?"),
    ])]);
    const assessment = assessReply(history);
    expect(assessment.verdict).toBe("reply");
    expect(assessment.checks).toEqual([{ check: "company-and-sender", reason: expect.stringContaining("calls the job a \"mandate\"") }]);
    expect(historyNote(history, assessment)).toContain("CHECK:");
    // Not cold: the owner wrote first.
    const warm = buildPersonHistory([read("email", "owner@example.com", [
      msg("email", "2026-10-01T10:00:00Z", true, "Do you have anything in data platforms?"),
      msg("email", "2026-11-01T10:00:00Z", false, "Yes, a new mandate came in. Want details?"),
    ])]);
    expect(assessReply(warm).checks).toEqual([]);
  });

  it("keeps unsent drafts out of who spoke last, and names them", () => {
    const history = buildPersonHistory([read("email", "owner@example.com", [
      msg("email", "2026-11-01T10:00:00Z", false, "Could you send a proposal?"),
      msg("email", "2026-11-02T10:00:00Z", true, "Draft proposal text", { draft: true }),
    ])]);
    expect(history.lastSpoke?.who).toBe("them");
    expect(history.drafts).toHaveLength(1);
    const assessment = assessReply(history);
    expect(assessment.reasons.join(" ")).toContain("1 unsent draft(s)");
    const context = cardeaContext(history, assessment);
    expect(context).toMatchObject({ verdict: "reply", status: "ready", complete: true, lastSpoke: { who: "them" } });
    expect(JSON.parse(JSON.stringify(context))).toEqual(context);
  });

  it("never refuses on a guessed order: a LinkedIn answer without a readable time after the owner's mail", () => {
    const history = buildPersonHistory([
      read("email", "owner@example.com", [msg("email", "2026-12-01T09:00:00Z", true, "Would Tuesday suit for a call?")]),
      read("linkedin", null, [msg("linkedin", "yesterday", false, "Tuesday works, which time?")]),
    ]);
    expect(history.orderKnown).toBe(false);
    const assessment = assessReply(history);
    expect(assessment).toMatchObject({ verdict: "reply", status: "incomplete" });
    expect(assessment.reasons[0]).toContain("is a guess, so this is not a refusal");
  });

  it("judges what the sender wrote, not the quoted mail or the signature below it", () => {
    const history = buildPersonHistory([read("email", "owner@example.com", [
      msg("email", "2026-11-01T10:00:00Z", true, "Hi Robin, great to meet you today!"),
      msg("email", "2026-11-01T11:00:00Z", false, "Thanks Owner, likewise!\n-- \nRobin Example\nSenior Recruiter, Example Corp\n\nOn Mon, Nov 1 Owner wrote:\n> Hi Robin, great to meet you today!"),
    ])]);
    expect(history.messages.at(-1)!.text).toBe("Thanks Owner, likewise!");
    expect(assessReply(history).verdict).toBe("no-reply-needed");
    const quoted = buildPersonHistory([read("email", "owner@example.com", [
      msg("email", "2026-11-01T11:00:00Z", false, "Happy to chat.\n\nOn Mon, Nov 1 Owner wrote:\n> Is this a mandate or a contract?"),
    ])]);
    expect(assessReply(quoted).checks).toEqual([]);
  });

  it("doesn't call a person a sequence because a third party's automated mail sits in the history", () => {
    const history = buildPersonHistory([read("email", "owner@example.com", [
      msg("email", "2026-11-01T10:00:00Z", false, "Thanks for applying, a few questions."),
      msg("email", "2026-11-02T10:00:00Z", false, "Your interview is booked. Unsubscribe from these notices.", { from: "Scheduler <no-reply@ats.example.com>" }),
      msg("email", "2026-11-03T10:00:00Z", false, "Can you do Tuesday instead?"),
    ])]);
    expect(assessReply(history).verdict).toBe("reply");
  });

  it("keeps the answers of an inline reply", () => {
    const history = buildPersonHistory([read("email", "owner@example.com", [
      msg("email", "2026-11-01T10:00:00Z", true, "Hi Robin, are you available in January? What rate?"),
      msg("email", "2026-11-02T10:00:00Z", false, "Hi Sam,\n\n> Are you available in January?\nYes, from the 5th.\n> What rate?\n150 an hour."),
    ])]);
    expect(history.messages.at(-1)!.text).toBe("Hi Sam,\n\nYes, from the 5th.\n150 an hour.");
    expect(assessReply(history).verdict).toBe("reply");    const below = buildPersonHistory([read("email", "owner@example.com", [
      msg("email", "2026-11-01T10:00:00Z", true, "Are you available in January? What rate?"),
      msg("email", "2026-11-02T10:00:00Z", false, "Thanks! See below.\n\nOn Mon, Nov 1, 2026 at 10:00 Owner <owner@example.com>\nwrote:\n> Are you available in January?\nYes, from the 5th.\n> What rate?\n150 an hour."),
    ])]);
    expect(below.messages.at(-1)!.text).toBe("Thanks! See below.\n\nYes, from the 5th.\n150 an hour.");
    expect(assessReply(below).verdict).toBe("reply");
    const sentence = buildPersonHistory([read("email", "owner@example.com", [
      msg("email", "2026-11-02T10:00:00Z", false, "Sounds good.\nOn Monday I can start.\nOn Tue, Nov 1, 2026, Owner <owner@example.com> wrote:\n> Are you free?"),
    ])]);
    expect(sentence.messages.at(-1)!.text).toBe("Sounds good.\nOn Monday I can start.");
    const own = (text: string) => buildPersonHistory([read("email", "owner@example.com", [msg("email", "2026-11-02T10:00:00Z", false, text)])]).messages[0]!.text;
    expect(own("Yes\nOn Tue, Nov 1, 2026 at 10:00 a.m.\nOwner <owner@example.com> wrote:\n> Are you free?")).toBe("Yes");
    expect(own("Yes\nOn Tue, Nov 1, 2026, Owner Jr.\n<owner@example.com> wrote:\n> Are you free?")).toBe("Yes");
    expect(own("On second thought, Friday\nis better, as Owner wrote:\n> Are you free?")).toBe("On second thought, Friday\nis better, as Owner wrote:");
    expect(own("Yes, from the 5th.\n\nFrom: Owner <owner@example.com>\nSent: Tuesday, November 1, 2026 10:00\nTo: Robin\nSubject: January\n\nHello Robin, are you free?")).toBe("Yes, from the 5th.");
    expect(own("Yes, from the 5th.\n________________________________\nFrom: Owner <owner@example.com>\nSent: Tuesday, November 1, 2026 10:00\nHello Robin, are you free?")).toBe("Yes, from the 5th.");
    expect(own("Setlist below.\nFrom: the venue\nDate: Friday the 9th works for us.\nThanks")).toBe("Setlist below.\nFrom: the venue\nDate: Friday the 9th works for us.\nThanks");
    expect(own("Name: ________\nSign here\n__________\nThanks, Robin")).toBe("Name: ________\nSign here\n__________\nThanks, Robin");
    expect(own("On reflection, here is what I wrote:\nI mean it.")).toBe("On reflection, here is what I wrote:\nI mean it.");
    expect(own("Yes\n-----Original Message-----\nFrom: Owner\nAre you free?")).toBe("Yes");
    expect(own("Yes\n\n-- \nRobin\nDrummer")).toBe("Yes");
    expect(own("On Friday we play.\nRobin <robin@example.org> wrote:\n> Are you free?")).toBe("On Friday we play.\nRobin <robin@example.org> wrote:");
  });

  it("counts mail from another of the owner's mailboxes as the owner's", () => {
    const history = buildPersonHistory([
      read("email", "owner@example.com", [msg("email", "2026-11-01T10:00:00Z", false, "Could we talk on Monday?")]),
      read("email", "owner@work.example", [msg("email", "2026-11-01T12:00:00Z", false, "Monday at ten works for me.", { account: "owner@work.example", from: "Owner <owner@work.example>" })]),
    ], [], ["robin@example.org"]);
    expect(history.lastSpoke).toMatchObject({ who: "owner", account: "owner@work.example" });
    expect(assessReply(history).verdict).toBe("wait");
  });

  it("lets mail from someone else in copy speak for nobody", () => {
    const history = buildPersonHistory([read("email", "owner@example.com", [
      msg("email", "2026-11-01T10:00:00Z", true, "Would next week work?"),
      msg("email", "2026-11-02T10:00:00Z", false, "Can you do Tuesday?"),
      msg("email", "2026-11-02T11:00:00Z", false, "Interview invitation. Unsubscribe.", { from: "Scheduler <no-reply@ats.example.com>" }),
    ])], [], ["robin@example.org"]);
    expect(history.messages.at(-1)!.thirdParty).toBe(true);
    expect(history.lastSpoke).toMatchObject({ who: "them", from: "Robin <robin@example.org>" });
    expect(assessReply(history).verdict).toBe("reply");
  });
});
