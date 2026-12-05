import { answerQuestionKey } from "./answer-question.js";
import { splitSentences, words } from "../content/retrieval.js";
import type { ConfirmedDraftAnswer } from "../content/answer-sources.js";
import type { ContentItem } from "../content/schema.js";
import type { Gig, Profile } from "../types.js";
import type { RoundType } from "../store/round-types.js";

const TIPS: Record<RoundType, string> = {
  recruiter: "Confirm the scope, work arrangement, budgeted range and next step.",
  "hiring-manager": "Start with the outcome. Explain your own contribution and one decision you would make differently.",
  technical: "Clarify constraints, talk through trade-offs and test edge cases.",
  panel: "Answer the person who asked, then connect the example to the wider team's priorities.",
  "ai-recorded": "Check the recording setup and time limit. Give the outcome early and leave time to finish.",
  assessment: "Read the instructions first. Reserve time to test edge cases and submit.",
  offer: "After the offer, ask whether a sign-on bonus could bridge a capped base. If applicable, explain the transition as winding down your practice. Consider trading start-date flexibility and ask about repayment terms.",
  other: "Confirm what the conversation will cover and agree on the next step.",
};

const QUESTIONS: Partial<Record<RoundType, string[]>> = {
  recruiter: ["Tell me about yourself", "What interests you about this role?", "When could you start?"],
  technical: ["How do you clarify an ambiguous technical requirement?", "How did you evaluate trade-offs in a recent project?"],
  assessment: ["What edge cases should you test?", "How will you verify your result?"],
  offer: ["What would help you accept the offer?", "When could you start?"],
};

// The sheet has a dedicated compensation section using the posted band only.
// Screen free-text excerpts for compensation data, including legacy packets.
const COMPENSATION = /\b(?:pay|salary|salaries|compensation|floor|minimum|wage|hourly|annual|bonus|OTE|TC|rates?|USD|CAD|EUR|GBP)\b|\p{Sc}|\b\d+(?:\.\d+)?\s*k\b/iu;

function compact(text: string, limit = 180): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  return clean.length <= limit ? clean : `${clean.slice(0, limit - 1).replace(/\s+\S*$/u, "")}…`;
}

function safeLines(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((line): line is string =>
    typeof line === "string" && !!line.trim() && !COMPENSATION.test(line));
}

export function interviewNotes(input: {
  gig: Pick<Gig, "title" | "description" | "rate">;
  type: RoundType;
  prep: unknown;
  content: ContentItem[];
  answers: ConfirmedDraftAnswer[];
  profile?: Pick<Profile, "roles" | "skills">;
}) {
  const { gig, type, content, answers, profile } = input;
  const prep = input.prep as { likelyQuestions?: unknown; questionsToAsk?: unknown } | null;
  const roleWords = new Set(words(`${gig.title} ${gig.description ?? ""}`).filter((word) => word.length > 3));
  const stories = content.filter((item) => item.enabled && item.useFor !== "voice" && !item.neverQuote)
    .flatMap((item) => {
      const evidence = splitSentences(item.text).find((line) =>
        line.length <= 220 && /\d/u.test(line) && !COMPENSATION.test(line));
      if (!evidence) return [];
      const score = new Set(words(`${item.title} ${evidence}`).filter((word) => roleWords.has(word))).size;
      return [{ evidence, score }];
    })
    .sort((a, b) => b.score - a.score)
    .map(({ evidence }) => evidence);
  const fallback = QUESTIONS[type] ?? ["Which project best shows your fit?", "What did you contribute personally?", "What would you do differently?"];
  const questions = new Map<string, string>();
  for (const question of [...safeLines(prep?.likelyQuestions), ...fallback]) {
    const key = answerQuestionKey(question);
    if (!questions.has(key)) questions.set(key, question);
  }
  const memory = new Map(answers.map(({ question, answer }) => [answerQuestionKey(question), answer]));
  const rate = gig.rate;
  const format = (value: number) => new Intl.NumberFormat("en", { maximumFractionDigits: 2 }).format(value);
  const band = [rate?.min, rate?.max].filter((value): value is number => value !== undefined);
  return {
    stories: [...new Set(stories)].slice(0, 3),
    questions: [...questions].slice(0, 3).map(([key, question]) => {
      const background = key === "tell me about yourself" && profile
        ? [...profile.roles.slice(0, 2), ...profile.skills.slice(0, 3)].join(" · ")
        : "";
      const answer = memory.get(key) ?? background;
      return { question: compact(question, 120), answer: answer && !COMPENSATION.test(answer) ? compact(answer, 110) : null };
    }),
    questionsToAsk: safeLines(prep?.questionsToAsk).concat([
      "What would success look like in the first 90 days?",
      "What are the next steps and expected timing?",
    ]).slice(0, 2).map((line) => compact(line, 120)),
    postedPay: band.length ? `${[...new Set(band)].map(format).join("–")} per ${rate!.unit}` : null,
    payLine: band.length
      ? "Could we discuss where this role sits in the posted range and what the full package includes?"
      : "What range has been budgeted for this role?",
    tip: TIPS[type],
  };
}
