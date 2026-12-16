import { describe, expect, it } from "vitest";
import { isLegalCommitment, matchSavedAnswer, resolveAnswers, type ApplyKnowledge, type RecalledAnswer } from "../answers.js";
import type { FormQuestion } from "../types.js";

function q(over: Partial<FormQuestion> & { label: string }): FormQuestion {
  return { id: over.label, kind: "text", required: true, control: "native", selector: `[id="${over.label}"]`, ...over };
}

const SAVED: RecalledAnswer[] = [
  { topic: "work-authorization", question: "Are you legally authorized to work in the United States?", answer: "Yes" },
  { topic: "salary-expectation", question: "What are your salary expectations?", answer: "$185,000" },
  { topic: "why-this-role", question: "Why do you want to work here?", answer: "I like building data platforms." },
  { topic: "privacy-consent", question: "I agree to the Example Corp privacy policy", answer: "Yes" },
  { topic: "talent-pool", question: "Keep my details on file for future roles", answer: "No" },
  { topic: "languages", question: "Which languages do you speak?", answer: "English; Spanish" },
];

function knowledge(over: Partial<ApplyKnowledge> = {}): ApplyKnowledge {
  return {
    profile: {
      firstName: "Alex",
      lastName: "Rivera",
      fullName: "Alex Rivera",
      email: "alex@example.com",
      phone: "+1 555 0100",
      linkedin: "https://www.linkedin.com/in/alex-rivera-example",
      website: "https://alex.example.com",
      location: "Austin, TX",
    },
    // A deliberately loose search, like the real one: resolveAnswers must do the strict part.
    recall: () => SAVED,
    resumes: { resume: { id: "resume-eng", fileRef: "/files/resume-eng.pdf" } },
    ...over,
  };
}

describe("resolveAnswers: profile", () => {
  it("answers the standard identity questions from the profile by label", () => {
    const { resolved, unanswered } = resolveAnswers(
      [
        q({ label: "First Name" }),
        q({ label: "Last Name" }),
        q({ label: "Email", kind: "email" }),
        q({ label: "Phone", kind: "tel" }),
        q({ label: "LinkedIn Profile", kind: "url" }),
        q({ label: "Website", kind: "url", required: false }),
      ],
      knowledge(),
    );

    expect(unanswered).toEqual([]);
    expect(resolved.map((r) => [r.value, r.source])).toEqual([
      ["Alex", "profile:firstName"],
      ["Rivera", "profile:lastName"],
      ["alex@example.com", "profile:email"],
      ["+1 555 0100", "profile:phone"],
      ["https://www.linkedin.com/in/alex-rivera-example", "profile:linkedin"],
      ["https://alex.example.com", "profile:website"],
    ]);
  });

  it("matches the whole label, not a word inside it", () => {
    const { resolved, unanswered } = resolveAnswers(
      [q({ label: "Name of your current employer" }), q({ label: "Emergency contact phone" })],
      knowledge(),
    );
    expect(resolved).toEqual([]);
    expect(unanswered).toHaveLength(2);
  });

  it("prefers the profile key that spells the label over an alias", () => {
    const profile = { location: "Austin, TX", city: "Austin", website: "https://alex.example.com", portfolio: "https://portfolio.example.com/alex" };
    const { resolved } = resolveAnswers([q({ label: "City" }), q({ label: "Portfolio URL" }), q({ label: "Location" }), q({ label: "Website" })], knowledge({ profile }));
    expect(resolved.map((r) => r.source)).toEqual(["profile:city", "profile:portfolio", "profile:location", "profile:website"]);
  });

  it("does not answer City from a location that may hold more than the city", () => {
    expect(resolveAnswers([q({ label: "City" })], knowledge()).resolved).toEqual([]);
  });

  it("uses a profile key that spells the label", () => {
    const { resolved } = resolveAnswers([q({ label: "Preferred Name" })], knowledge({ profile: { preferredName: "Al" } }));
    expect(resolved[0]).toMatchObject({ value: "Al", source: "profile:preferredName" });
  });
});

describe("resolveAnswers: answer memory", () => {
  it("uses a saved answer whose question is this question, ignoring case and punctuation", () => {
    const { resolved } = resolveAnswers([q({ label: "are you legally authorized to work in the united states" })], knowledge());
    expect(resolved[0]).toMatchObject({ value: "Yes", source: "answer:work-authorization" });
  });

  it("uses a saved answer for the same question reworded: same meaningful words, topic words present", () => {
    const k = knowledge({ recall: () => [{ topic: "visa-sponsorship", question: "Do you require visa sponsorship?", answer: "No" }] });
    const { resolved } = resolveAnswers([q({ label: "Visa sponsorship: do you require it?" })], k);
    expect(resolved[0]).toMatchObject({ value: "No", source: "answer:visa-sponsorship" });
  });

  it("does not answer a bare heading from a longer saved question: the heading hides what the question asked", () => {
    const { resolved, unanswered } = resolveAnswers([q({ label: "Work Authorization" })], knowledge());
    expect(resolved).toEqual([]);
    expect(unanswered).toHaveLength(1);
  });

  it.each([
    ["Are you authorized to work in the US without sponsorship?", "Are you authorized to work in the US?", "us-work-authorized"],
    ["Have you been convicted of a felony other than a traffic violation?", "Have you been convicted of a felony?", "felony-convicted"],
    ["Will you now or in the future require visa sponsorship?", "Do you require visa sponsorship now?", "visa-sponsorship"],
  ])("does not carry the answer to %j over to %j", (savedQuestion, label, topic) => {
    const k = knowledge({ recall: () => [{ topic, question: savedQuestion, answer: "Yes" }] });
    const { resolved, unanswered } = resolveAnswers([q({ label })], k);
    expect(resolved).toEqual([]);
    expect(unanswered).toHaveLength(1);
  });

  it.each([
    ["How many years of experience do you have with C++?", "How many years of experience do you have with C#?"],
    ["How many years of experience do you have with C++?", "How many years of experience do you have with C?"],
    ["Do you have experience with .NET?", "Do you have experience with NET?"],
    ["Do you have > 5 years of experience?", "Do you have < 5 years of experience?"],
    ["Do you have 5+ years of experience?", "Do you have 5 years of experience?"],
  ])("keeps meaning-bearing symbols: %j is not %j", (savedQuestion, label) => {
    const k = knowledge({ recall: () => [{ topic: "experience", question: savedQuestion, answer: "6" }] });
    expect(resolveAnswers([q({ label })], k).resolved).toEqual([]);
    expect(resolveAnswers([q({ label: savedQuestion.toUpperCase() })], k).resolved).toHaveLength(1);
  });

  it("never infers one answer from another: work authorisation is not a citizenship answer", () => {
    const { resolved, unanswered } = resolveAnswers([q({ label: "Are you a citizen of the United States?" })], knowledge());
    expect(resolved).toEqual([]);
    expect(unanswered.map((u) => u.label)).toEqual(["Are you a citizen of the United States?"]);
  });

  it("rejects a near miss that contains the whole topic but asks something else", () => {
    const { resolved, unanswered } = resolveAnswers(
      [
        q({ label: "Will you now or in the future require sponsorship for work authorization?" }),
        q({ label: "Are you not legally authorized to work in the United States?" }),
      ],
      knowledge(),
    );
    expect(resolved).toEqual([]);
    expect(unanswered).toHaveLength(2);
  });

  it("treats two saved answers that disagree on the same question as not known", () => {
    const k = knowledge({
      recall: () => [
        { topic: "notice", question: "What is your notice period?", answer: "2 weeks" },
        { topic: "notice-period", question: "What is your notice period?", answer: "1 month" },
      ],
    });
    expect(resolveAnswers([q({ label: "What is your notice period?" })], k).resolved).toEqual([]);
  });

  it("answers a long free-text question only from an exact saved answer", () => {
    const exact = resolveAnswers([q({ label: "Why do you want to work here?", kind: "textarea" })], knowledge());
    expect(exact.resolved[0]).toMatchObject({ value: "I like building data platforms.", source: "answer:why-this-role" });

    const byTopic = resolveAnswers([q({ label: "Why this role?", kind: "textarea" })], knowledge());
    expect(byTopic.resolved).toEqual([]);
    expect(byTopic.unanswered).toHaveLength(1);
  });
});

describe("resolveAnswers: choices", () => {
  it("picks the option by its text, wherever it sits in the list", () => {
    const label = "Are you legally authorized to work in the United States?";
    const first = resolveAnswers([q({ label, kind: "select", options: ["Yes", "No"] })], knowledge());
    const last = resolveAnswers([q({ label, kind: "radio", options: ["No", "Prefer not to say", "yes "] })], knowledge());
    expect(first.resolved[0]?.value).toBe("Yes");
    expect(last.resolved[0]?.value).toBe("yes ");
  });

  it("leaves the question unanswered when no option is the saved answer", () => {
    const { resolved, unanswered } = resolveAnswers(
      [q({ label: "Are you legally authorized to work in the United States?", kind: "select", options: ["US citizen", "Green card", "Need sponsorship"] })],
      knowledge(),
    );
    expect(resolved).toEqual([]);
    expect(unanswered).toHaveLength(1);
  });

  it("passes the answer text through when the options are not rendered yet", () => {
    const { resolved } = resolveAnswers([q({ label: "Are you legally authorized to work in the United States?", kind: "select", control: "react-select" })], knowledge());
    expect(resolved[0]?.value).toBe("Yes");
  });

  it("resolves a multiselect to each option text, and to nothing when one part is not an option", () => {
    const label = "Which languages do you speak?";
    const ok = resolveAnswers([q({ label, kind: "multiselect", options: ["French", "Spanish", "English"] })], knowledge());
    expect(ok.resolved[0]).toMatchObject({ values: ["English", "Spanish"], value: "English; Spanish" });

    const missing = resolveAnswers([q({ label, kind: "multiselect", options: ["French", "English"] })], knowledge());
    expect(missing.resolved).toEqual([]);
  });

  it("turns a yes/no answer into a checkbox state and nothing else", () => {
    const k = knowledge({ recall: () => [{ topic: "relocation", question: "Open to relocation", answer: "Yes" }] });
    expect(resolveAnswers([q({ label: "Open to relocation", kind: "checkbox" })], k).resolved[0]?.value).toBe("checked");

    const vague = knowledge({ recall: () => [{ topic: "relocation", question: "Open to relocation", answer: "Maybe for the right role" }] });
    expect(resolveAnswers([q({ label: "Open to relocation", kind: "checkbox" })], vague).resolved).toEqual([]);
  });
});

describe("resolveAnswers: formats", () => {
  it("strips currency symbols, separators and units for digits-only and number fields", () => {
    const { resolved } = resolveAnswers(
      [
        q({ label: "What are your salary expectations?", format: { digitsOnly: true } }),
        q({ id: "n", label: "What are your salary expectations?", kind: "number" }),
      ],
      knowledge(),
    );
    expect(resolved.map((r) => r.value)).toEqual(["185000", "185000"]);
  });

  it("leaves a digits-only field unanswered when nothing numeric, or more than one number, remains", () => {
    const k = (answer: string) => knowledge({ recall: () => [{ topic: "rate", question: "Hourly rate", answer }] });
    const field = q({ label: "Hourly rate", format: { digitsOnly: true } });
    expect(resolveAnswers([field], k("negotiable")).resolved).toEqual([]);
    expect(resolveAnswers([field], k("150-200")).resolved).toEqual([]);
  });

  it("only reformats an answer that is plainly one number, and expands a k suffix exactly", () => {
    const k = (answer: string) => knowledge({ recall: () => [{ topic: "pay", question: "Expected pay", answer }] });
    const digits = q({ label: "Expected pay", format: { digitsOnly: true } });
    const fit = (answer: string) => resolveAnswers([digits], k(answer)).resolved[0]?.value;
    expect(fit("$185,000")).toBe("185000");
    expect(fit("185000")).toBe("185000");
    expect(fit("185,000 USD")).toBe("185000");
    expect(fit("185000.00")).toBe("185000");
    expect(fit("$185k")).toBe("185000");
    expect(fit("185.5K")).toBe("185500");
    for (const changed of ["2 weeks", "$250/hr", "185k-200k", "about 185000", "185000.50", "1,85,000", "185.5555k"]) {
      expect(fit(changed), changed).toBeUndefined();
    }
    const number = q({ label: "Expected pay", kind: "number" });
    expect(resolveAnswers([number], k("185000.50")).resolved[0]?.value).toBe("185000.50");
  });

  it("never truncates: an answer over maxLength is unanswered", () => {
    const { resolved, unanswered } = resolveAnswers(
      [q({ label: "Why do you want to work here?", kind: "textarea", format: { maxLength: 10 } })],
      knowledge(),
    );
    expect(resolved).toEqual([]);
    expect(unanswered).toHaveLength(1);
  });
});

describe("resolveAnswers: files", () => {
  it("answers a resume question with the chosen resume and names its id as the source", () => {
    const { resolved } = resolveAnswers([q({ label: "Resume/CV", kind: "file" })], knowledge());
    expect(resolved[0]).toMatchObject({ value: "/files/resume-eng.pdf", source: "resume:resume-eng" });
  });

  it("leaves a cover letter empty when none was supplied", () => {
    const { resolved, unanswered } = resolveAnswers([q({ label: "Cover Letter", kind: "file", required: false })], knowledge());
    expect(resolved).toEqual([]);
    expect(unanswered).toHaveLength(1);
  });
});

describe("resolveAnswers: consents", () => {
  it("records a consent given and a consent declined, each with the verbatim text", () => {
    const { resolved, consents } = resolveAnswers(
      [
        q({ label: "I agree to the Example Corp privacy policy", kind: "consent" }),
        q({ label: "Keep my details on file for future roles", kind: "consent", required: false }),
      ],
      knowledge(),
    );
    expect(resolved.map((r) => r.value)).toEqual(["checked", "unchecked"]);
    expect(consents).toEqual([
      { questionId: "I agree to the Example Corp privacy policy", text: "I agree to the Example Corp privacy policy", decision: "given", source: "answer:privacy-consent" },
      { questionId: "Keep my details on file for future roles", text: "Keep my details on file for future roles", decision: "declined", source: "answer:talent-pool" },
    ]);
  });

  it("does not give a consent it has no saved answer for, even when the topic is close", () => {
    const { resolved, unanswered, consents } = resolveAnswers(
      [q({ label: "I agree to the privacy policy and to receive marketing email", kind: "consent" }), q({ label: "Privacy consent", kind: "consent" })],
      knowledge(),
    );
    expect(resolved).toEqual([]);
    expect(consents).toEqual([]);
    expect(unanswered).toHaveLength(2);
  });

  it("never gives a legal commitment, even with a saved answer", () => {
    const label = "Type your full name as your electronic signature";
    const k = knowledge({ recall: () => [{ topic: "signature", question: label, answer: "Alex Rivera" }] });
    const { resolved, unanswered } = resolveAnswers(
      [q({ label }), q({ label: "I agree to the mutual arbitration agreement", kind: "consent" }), q({ label: "I accept the NDA", kind: "consent" })],
      k,
    );
    expect(resolved).toEqual([]);
    expect(unanswered).toHaveLength(3);
    expect(isLegalCommitment("Full Name")).toBe(false);
  });
});

describe("matchSavedAnswer", () => {
  it("keeps two labels apart that differ only in non-Latin text, and matches a non-Latin label to its own answer", () => {
    const saved = [{ topic: "annual-pay-usd", question: "年収 (USD)", answer: "185000" }];
    expect(matchSavedAnswer("希望通貨 (USD)", saved, true)).toBeUndefined();
    expect(matchSavedAnswer("年収 (USD)", saved, true)?.answer).toBe("185000");
  });

  it("returns nothing for an empty label or an empty topic", () => {
    expect(matchSavedAnswer("", SAVED, true)).toBeUndefined();
    expect(matchSavedAnswer("Anything", [{ topic: "", question: "Something else", answer: "x" }], true)).toBeUndefined();
  });

  it.each([
    ["Have you migrated from Python to Rust?", "Have you migrated from Rust to Python?"],
    ["Do you prefer React over Vue?", "Do you prefer Vue over React?"],
    ["Would you choose Postgres rather than MySQL?", "Would you choose MySQL rather than Postgres?"],
    ["Have you transitioned from IC to Manager?", "Have you transitioned from Manager to IC?"],
  ])("rejects directional / order-sensitive collisions: %j vs %j", (savedQuestion, label) => {
    const saved = [{ topic: "directional", question: savedQuestion, answer: "Yes" }];
    expect(matchSavedAnswer(label, saved, true)).toBeUndefined();
    expect(matchSavedAnswer(savedQuestion, saved, true)?.answer).toBe("Yes");
  });
});

describe("resolveAnswers: requestedRateUnit does not hijack compound multi-part prompts", () => {
  const withRates = knowledge({ recall: () => [], rateAsks: { hourly: 185, annual: 220000 } });

  it("fills single-topic salary and hourly rate fields from rateAsks", () => {
    const { resolved, unanswered } = resolveAnswers(
      [
        q({ label: "Desired annual salary", kind: "text" }),
        q({ label: "Expected hourly rate", kind: "number" }),
      ],
      withRates,
    );
    expect(unanswered).toEqual([]);
    expect(resolved.map((r) => [r.value, r.source])).toEqual([
      ["220000", "config:annualAsk"],
      ["185", "config:hourlyAsk"],
    ]);
  });

  it.each([
    "Please share your desired salary, notice period, and location.",
    "What are your salary expectations? When can you start?",
    "1. Expected salary\n2. Availability\n3. Time zone",
    "Tell us about your relevant experience and desired annual salary.",
    "Please explain your salary expectations and compensation philosophy for this role.",
  ])("does not hijack compound textarea prompt: %j", (label) => {
    const { resolved, unanswered } = resolveAnswers([q({ label, kind: "textarea" })], withRates);
    expect(resolved).toEqual([]);
    expect(unanswered).toHaveLength(1);
    expect(unanswered[0]?.rateUnit).toBeUndefined();
  });
});

describe("resolveAnswers: the career graph stops a saved negative it contradicts (PANT-2012)", () => {
  const NEGATIVES: RecalledAnswer[] = [
    { topic: "kubernetes-experience", question: "Do you have Kubernetes experience?", answer: "No" },
    { topic: "fintech-experience", question: "Describe your fintech experience", answer: "None." },
    { topic: "healthcare-experience", question: "Do you have healthcare experience?", answer: "No" },
    { topic: "relocate", question: "Are you willing to relocate?", answer: "No" },
  ];
  const graph = (question: string) =>
    /kubernetes/i.test(question) ? [{ requirement: "Kubernetes", status: "direct" as const }]
    : /fintech/i.test(question) ? [{ requirement: "fintech", status: "cross_knowledge" as const }]
    : /healthcare/i.test(question) ? [{ requirement: "Healthcare", status: "unknown" as const }]
    : [];
  const withGraph = knowledge({ recall: () => NEGATIVES, careerGraph: graph });

  it("a saved 'No' against direct experience goes back to the applicant, for a choice too", () => {
    const text = q({ label: "Do you have Kubernetes experience?" });
    const choice = q({ label: "Do you have Kubernetes experience?", kind: "select", options: ["Yes", "No"] });
    const { resolved, unanswered } = resolveAnswers([text, choice], withGraph);
    expect(resolved).toEqual([]);
    expect(unanswered.map((u) => u.kind)).toEqual(["text", "select"]);
  });

  it("in free text, a bare negative against transferable experience goes back to the applicant to frame", () => {
    const { resolved, unanswered } = resolveAnswers([q({ label: "Describe your fintech experience", kind: "textarea" })], withGraph);
    expect(resolved).toEqual([]);
    expect(unanswered).toHaveLength(1);
  });

  it("a yes/no choice against only transferable experience keeps the owner's own 'No'", () => {
    const saved: RecalledAnswer[] = [{ topic: "fintech", question: "Do you have fintech experience?", answer: "No" }];
    const { resolved } = resolveAnswers(
      [q({ label: "Do you have fintech experience?", kind: "radio", options: ["Yes", "No"] })],
      knowledge({ recall: () => saved, careerGraph: graph }),
    );
    expect(resolved.map((r) => [r.value, r.source])).toEqual([["No", "answer:fintech"]]);
  });

  it("an unknown requirement, a non-experience question, or no graph port leaves recall as it was", () => {
    const questions = [q({ label: "Do you have healthcare experience?" }), q({ label: "Are you willing to relocate?" })];
    expect(resolveAnswers(questions, withGraph).resolved.map((r) => r.value)).toEqual(["No", "No"]);
    const noPort = knowledge({ recall: () => NEGATIVES });
    expect(resolveAnswers([q({ label: "Do you have Kubernetes experience?" })], noPort).resolved.map((r) => r.value)).toEqual(["No"]);
  });

  it("a positive saved answer is used whatever the graph says", () => {
    const saved: RecalledAnswer[] = [{ topic: "k8s", question: "Do you have Kubernetes experience?", answer: "Yes, four years" }];
    const { resolved } = resolveAnswers([q({ label: "Do you have Kubernetes experience?" })], knowledge({ recall: () => saved, careerGraph: graph }));
    expect(resolved.map((r) => r.value)).toEqual(["Yes, four years"]);
  });
});
