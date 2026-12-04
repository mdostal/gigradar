// needs_answer (PANT-1838, store half): one inbox item per question,
// linked to every posting that asked it.
import { describe, expect, it } from "vitest";
import { dismissNeedsAnswer, listNeedsAnswer, needsAnswerKey, raiseNeedsAnswer, resolveNeedsAnswer } from "../needs-answer.js";
import { at, useTempDb } from "./apply-store-helpers.js";

const t = useTempDb("needs-answer");
const QUESTION = "Are you legally authorized to work in the United States? *";

function raise(gigKey: string, question = QUESTION, platform = "greenhouse", minute = 0) {
  return raiseNeedsAnswer({ question, kind: "select", options: ["Yes", "No"], gigKey, platform }, { db: t.db(), now: at(minute) });
}

describe("needsAnswerKey", () => {
  it("ignores case, punctuation, spacing and required markers", () => {
    expect(needsAnswerKey(QUESTION)).toBe("are you legally authorized to work in the united states");
    expect(needsAnswerKey("  ARE you legally authorized to work in the United States (required)")).toBe(needsAnswerKey(QUESTION));
    expect(needsAnswerKey("Are you legally authorized to work in Canada?")).not.toBe(needsAnswerKey(QUESTION));
  });
});

describe("raiseNeedsAnswer", () => {
  it("keeps the question verbatim with its kind, options and posting", () => {
    const { item, created } = raise("src:1");
    expect(created).toBe(true);
    expect(item).toMatchObject({
      question: QUESTION,
      kind: "select",
      options: ["Yes", "No"],
      status: "open",
      answerTopic: null,
      createdAt: at(0),
      answeredAt: null,
      gigs: [{ gigKey: "src:1", platform: "greenhouse" }],
    });
  });

  it("the same question from a second posting is one item linked to both", () => {
    const first = raise("src:1").item;
    const second = raise("src:2", "are you legally authorized to work in the United States?", "lever", 5);
    expect(second.created).toBe(false);
    expect(second.item.id).toBe(first.id);
    expect(second.item.question).toBe(QUESTION);
    expect(second.item.gigs).toEqual([
      { gigKey: "src:1", platform: "greenhouse" },
      { gigKey: "src:2", platform: "lever" },
    ]);
    raise("src:2", QUESTION, "lever");
    expect(listNeedsAnswer({}, { db: t.db() })).toHaveLength(1);
    expect(listNeedsAnswer({}, { db: t.db() })[0]?.gigs).toHaveLength(2);
  });

  it("a different question is a different item", () => {
    raise("src:1");
    expect(raise("src:1", "What is your notice period?").created).toBe(true);
    expect(listNeedsAnswer({}, { db: t.db() })).toHaveLength(2);
  });

  it("does not reopen an answered or dismissed item, but still links the posting", () => {
    const answered = raise("src:1").item;
    resolveNeedsAnswer(answered.id, { answerTopic: "work-authorization" }, { db: t.db(), now: at(1) });
    const again = raise("src:2", QUESTION, "greenhouse", 2).item;
    expect(again).toMatchObject({ id: answered.id, status: "answered", answerTopic: "work-authorization" });
    expect(again.gigs.map((g) => g.gigKey)).toEqual(["src:1", "src:2"]);

    const dismissed = raise("src:3", "What is your notice period?").item;
    dismissNeedsAnswer(dismissed.id, { db: t.db() });
    expect(raise("src:4", "What is your notice period?").item.status).toBe("dismissed");
  });

  it("refuses a blank question", () => {
    expect(() => raise("src:1", "  ?  ")).toThrow(/question/);
  });
});

describe("listNeedsAnswer / resolveNeedsAnswer / dismissNeedsAnswer", () => {
  it("resolving returns every posting that was waiting", () => {
    const { id } = raise("src:1").item;
    raise("src:2", QUESTION, "lever");
    raise("src:2", QUESTION, "greenhouse");

    const resolved = resolveNeedsAnswer(id, { answerTopic: "work-authorization" }, { db: t.db(), now: at(9) });
    expect(resolved.gigKeys).toEqual(["src:1", "src:2"]);
    expect(resolved.item).toMatchObject({ status: "answered", answerTopic: "work-authorization", answeredAt: at(9) });
    expect(resolved.item.gigs).toHaveLength(3);
  });

  it("lists by status, oldest first", () => {
    const a = raise("src:1", QUESTION, "greenhouse", 0).item;
    const b = raise("src:1", "What is your notice period?", "greenhouse", 1).item;
    const c = raise("src:1", "Why do you want this role?", "greenhouse", 2).item;
    resolveNeedsAnswer(b.id, { answerTopic: "notice-period" }, { db: t.db() });
    dismissNeedsAnswer(c.id, { db: t.db() });

    expect(listNeedsAnswer({ status: "open" }, { db: t.db() }).map((i) => i.id)).toEqual([a.id]);
    expect(listNeedsAnswer({ status: "answered" }, { db: t.db() }).map((i) => i.id)).toEqual([b.id]);
    expect(listNeedsAnswer({ status: "dismissed" }, { db: t.db() }).map((i) => i.id)).toEqual([c.id]);
    expect(listNeedsAnswer({}, { db: t.db() }).map((i) => i.id)).toEqual([a.id, b.id, c.id]);
  });

  it("dismissing keeps the item and its postings on record", () => {
    const { id } = raise("src:1").item;
    expect(dismissNeedsAnswer(id, { db: t.db() })).toMatchObject({ status: "dismissed", gigs: [{ gigKey: "src:1", platform: "greenhouse" }] });
  });

  it("throws for an unknown item", () => {
    expect(() => resolveNeedsAnswer(42, { answerTopic: "x" }, { db: t.db() })).toThrow(/no needs-answer item/i);
    expect(() => dismissNeedsAnswer(42, { db: t.db() })).toThrow(/no needs-answer item/i);
  });
});
