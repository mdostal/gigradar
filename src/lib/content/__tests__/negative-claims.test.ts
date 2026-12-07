import { describe, expect, it } from "vitest";
import { hasUnresolvedPlaceholder, isSelfDisqualifyingNegativeClaim, reviewGrounding } from "../review.js";

describe("isSelfDisqualifyingNegativeClaim (PANT-2010)", () => {
  it.each([
    "I have no LangGraph experience.",
    "I haven't used Spring Boot.",
    "I have not built a ChatGPT store app.",
    "No direct banking background, but I built payment systems.",
    "My background doesn't include grocery.",
    "I'm not familiar with RAG pipelines.",
    "I lack hands-on Kubernetes experience.",
    "While I have limited exposure to fintech, I shipped PCI systems.",
    "I am unfamiliar with Rust.",
    "I don’t have client RAG experience.",
  ])("flags %j", (sentence) => {
    expect(isSelfDisqualifyingNegativeClaim(sentence)).toBe(true);
  });

  it.each([
    "I built a RAG system for a client.",
    "I led the migration with zero downtime.",
    "I shipped it without a single outage.",
    "I don't just build features, I own outcomes.",
    "Never missed a deadline across the projects I worked on.",
    // Eligibility and compliance negatives are answers about status, not ability.
    "I do not require visa sponsorship.",
    "I have no felony convictions.",
    "I have no conflicts of interest with this client.",
    "I am not bound by a non-compete.",
  ])("leaves %j alone", (sentence) => {
    expect(isSelfDisqualifyingNegativeClaim(sentence)).toBe(false);
  });
});

describe("hasUnresolvedPlaceholder (PANT-2010)", () => {
  it.each(["Dear [Hiring Manager],", "Hi {{name}},", "I'd love to join <insert company>.", "Start date: TBD.", "Rate: XXX/hour", "lorem ipsum"])(
    "flags %j",
    (text) => expect(hasUnresolvedPlaceholder(text)).toBe(true),
  );
  it.each(["See [my portfolio](https://example.com).", "As noted in [1], latency fell.", "I can start Monday.", "C++ and C# services."])(
    "leaves %j alone",
    (text) => expect(hasUnresolvedPlaceholder(text)).toBe(false),
  );
});

describe("reviewGrounding: unverified negatives (PANT-2010)", () => {
  const draft = { coverText: "I have built payment systems. I have no LangGraph experience.", answers: {} };
  const sources = new Map([
    ["resume", "Built payment systems for retail clients."],
    ["answer:a1", "I have no LangGraph experience."],
  ]);
  const assess = (status: "no-claim" | "supported" | "unsupported", id?: string, quote?: string) => ({
    assessments: [
      { index: 0, status: "supported" as const, sources: [{ id: "resume", quote: "Built payment systems" }] },
      { index: 1, status, sources: id ? [{ id, quote: quote ?? "" }] : [] },
    ],
  });

  it("warns when the audit calls a negative no-claim", () => {
    const review = reviewGrounding(draft, [], sources, assess("no-claim"));
    expect(review.warnings).toEqual([{ question: null, sentence: "I have no LangGraph experience.", reason: "unverified-negative" }]);
    expect(review.citations.map(({ sentence }) => sentence)).toEqual(["I have built payment systems."]);
  });

  it("warns when a negative is 'supported' by a source other than an owner-confirmed answer", () => {
    const review = reviewGrounding(draft, [], sources, assess("supported", "resume", "Built payment systems"));
    expect(review.warnings.map(({ reason }) => reason)).toEqual(["unverified-negative"]);
  });

  it("warns when the answer quote is not exact", () => {
    const review = reviewGrounding(draft, [], sources, assess("supported", "answer:a1", "no LangGraph experience at all"));
    expect(review.warnings.map(({ reason }) => reason)).toEqual(["unverified-negative"]);
  });

  it("passes a negative backed by an exact quote from an owner-confirmed answer", () => {
    const review = reviewGrounding(draft, [], sources, assess("supported", "answer:a1", "I have no LangGraph experience."));
    expect(review.warnings).toEqual([]);
    expect(review.citations[1]).toEqual({ question: null, sentence: "I have no LangGraph experience.", ids: ["answer:a1"] });
  });

  it("leaves compliance negatives to the ordinary check", () => {
    const visa = { coverText: "I do not require visa sponsorship.", answers: {} };
    const review = reviewGrounding(visa, [], new Map([["answer:v", "No sponsorship needed."]]), { assessments: [
      { index: 0, status: "supported", sources: [{ id: "answer:v", quote: "No sponsorship needed." }] },
    ] });
    expect(review.warnings).toEqual([]);
  });
});
