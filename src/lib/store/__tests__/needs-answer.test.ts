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
    expect(needsAnswerKey(QUESTION)).toBe("text|are you legally authorized to work in the united states");
    expect(needsAnswerKey("  ARE you legally authorized to work in the United States (required)")).toBe(needsAnswerKey(QUESTION));
    expect(needsAnswerKey("Are you legally authorized to work in Canada?")).not.toBe(needsAnswerKey(QUESTION));
  });

  it("keeps the symbols that tell one question from another", () => {
    expect(needsAnswerKey("Years of C++ experience?")).not.toBe(needsAnswerKey("Years of C# experience?"));
    expect(needsAnswerKey("Years of C++ experience?")).toBe("text|years of c++ experience");
    expect(needsAnswerKey("Experience with Node.js?")).not.toBe(needsAnswerKey("Experience with Node?"));
  });

  it("keeps words in any script", () => {
    const adult = needsAnswerKey("Вам уже исполнилось 18 лет?");
    const experience = needsAnswerKey("У вас есть 18 месяцев опыта?");
    expect(adult).toBe("text|вам уже исполнилось 18 лет");
    expect(adult).not.toBe(experience);
    expect(needsAnswerKey("就労ビザは必要ですか？")).not.toBe(needsAnswerKey("日本語を話せますか？"));
    expect(needsAnswerKey("Й")).not.toBe(needsAnswerKey("И"));
    expect(needsAnswerKey("Résumé attached?")).toBe(needsAnswerKey("Resume attached?"));
  });

  it("separates a choice question from free text, and one option set from another", () => {
    const yesNo = needsAnswerKey(QUESTION, { kind: "select", options: ["Yes", "No"] });
    expect(yesNo).not.toBe(needsAnswerKey(QUESTION, { kind: "text" }));
    expect(yesNo).toBe(needsAnswerKey(QUESTION, { kind: "radio", options: ["no", " YES "] }));
    expect(yesNo).not.toBe(needsAnswerKey(QUESTION, { kind: "select", options: ["Yes", "No", "Prefer not to say"] }));
    expect(needsAnswerKey(QUESTION, { kind: "textarea" })).toBe(needsAnswerKey(QUESTION, { kind: "text" }));
  });

  it("a posting-scoped question is keyed on its gig", () => {
    const why = "Why do you want to work here?";
    const one = needsAnswerKey(why, { scope: "posting", gigKey: "src:1" });
    expect(one).not.toBe(needsAnswerKey(why, { scope: "posting", gigKey: "src:2" }));
    expect(one).not.toBe(needsAnswerKey(why));
    expect(() => needsAnswerKey(why, { scope: "posting" })).toThrow(/gig/);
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

  it("reopens an answered item (the saved answer did not fit), leaves a dismissed one dismissed, and links the posting either way", () => {
    const answered = raise("src:1").item;
    resolveNeedsAnswer(answered.id, { answerTopic: "work-authorization" }, { db: t.db(), now: at(1) });
    const raised = raise("src:2", QUESTION, "greenhouse", 2);
    const again = raised.item;
    expect(raised).toMatchObject({ created: false, reopened: true });
    expect(again).toMatchObject({ id: answered.id, status: "open", answerTopic: "work-authorization" });
    expect(again.gigs.map((g) => g.gigKey)).toEqual(["src:1", "src:2"]);

    const dismissed = raise("src:3", "What is your notice period?").item;
    dismissNeedsAnswer(dismissed.id, { db: t.db() });
    expect(raise("src:4", "What is your notice period?").item.status).toBe("dismissed");
  });

  it("a select and a later free-text field with the same wording are two items, each with its own options", () => {
    const select = raise("src:1").item;
    const text = raiseNeedsAnswer({ question: QUESTION, kind: "text", gigKey: "src:2", platform: "lever" }, { db: t.db(), now: at(1) });
    expect(text.created).toBe(true);
    expect(text.item).toMatchObject({ kind: "text", options: null });
    expect(select.options).toEqual(["Yes", "No"]);
  });

  it("accepts a question in a non-Latin script and keeps different ones apart", () => {
    const a = raise("src:1", "Вам уже исполнилось 18 лет?");
    const b = raise("src:1", "У вас есть 18 месяцев опыта?");
    expect(a.created && b.created).toBe(true);
    expect(a.item.id).not.toBe(b.item.id);
  });

  it("a posting-scoped question does not collapse across postings", () => {
    const why = "Why do you want to work here?";
    const ask = (gigKey: string, platform = "greenhouse") =>
      raiseNeedsAnswer({ question: why, kind: "textarea", gigKey, platform, scope: "posting" }, { db: t.db(), now: at(0) });
    const one = ask("src:1");
    const two = ask("src:2");
    expect(one.item.scope).toBe("posting");
    expect(two.created).toBe(true);
    expect(two.item.id).not.toBe(one.item.id);
    // The same posting asking it again (or on its other platform) is still one item.
    expect(ask("src:1", "lever")).toMatchObject({ created: false, item: { id: one.item.id } });
    expect(raise("src:9").item.scope).toBe("global");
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
    expect(resolved.gigs).toEqual(resolved.item.gigs);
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
