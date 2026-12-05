import { answerQuestionKey } from "./answer-question.js";
import { splitSentences, words } from "../content/retrieval.js";
import type { ConfirmedDraftAnswer } from "../content/answer-sources.js";
import type { ContentItem } from "../content/schema.js";
import type { ApplicationTerms, Gig, Profile } from "../types.js";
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

// Screen question and answer text from legacy packets and answer memory.
// Library evidence can contain business metrics expressed as money or rates.
const COMPENSATION = /\b(?:pay|salary|salaries|compensation|floor|minimum|wage|hourly|annual|bonus|OTE|TC|rates?|USD|CAD|EUR|GBP)\b|\p{Sc}|\b\d+(?:\.\d+)?\s*k\b/iu;

function notesQuestionKey(question: string): string {
  return answerQuestionKey(question.trimEnd().replace(/[.!?…。！？]+$/u, ""));
}

function compact(text: string, limit = 180): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  return clean.length <= limit ? clean : `${clean.slice(0, limit - 1).replace(/\s+\S*$/u, "")}…`;
}

export function interviewNotes(input: {
  gig: Pick<Gig, "title" | "description" | "rate" | "employmentType">;
  type: RoundType;
  prep: unknown;
  content: ContentItem[];
  answers: ConfirmedDraftAnswer[];
  profile?: Pick<Profile, "roles" | "skills">;
  terms?: ApplicationTerms;
  privateRates?: number[];
}) {
  const { gig, type, content, answers, profile } = input;
  const prep = input.prep as { likelyQuestions?: unknown; predictedQuestions?: unknown; questionsToAsk?: unknown } | null;
  const { terms } = input;
  const privateRates = new Set([terms?.hourlyFloor, terms?.annualFloor, ...(input.privateRates ?? [])]);
  function hasPrivateRate(text: string): boolean {
    for (const [, amount, suffix] of text.matchAll(/(\d+(?:,\d{3})*(?:\.\d+)?)(?:\s*([km])\b)?/giu)) {
      const scale = suffix?.toLowerCase() === "k" ? 1_000 : suffix ? 1_000_000 : 1;
      if (amount && privateRates.has(Number(amount.replaceAll(",", "")) * scale)) return true;
    }
    return false;
  }
  function safe(text: string): boolean {
    return !COMPENSATION.test(text) && !hasPrivateRate(text);
  }
  function safeLines(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value.filter((line): line is string => typeof line === "string" && !!line.trim() && safe(line));
  }
  const roleWords = new Set(words(`${gig.title} ${gig.description ?? ""}`).filter((word) => word.length > 3));
  const stories = content.filter((item) => item.enabled && item.useFor !== "voice" && !item.neverQuote)
    .flatMap((item) => {
      const evidence = splitSentences(item.text).find((line) =>
        line.length <= 220 && /\d/u.test(line) && !hasPrivateRate(line));
      if (!evidence) return [];
      const score = new Set(words(`${item.title} ${evidence}`).filter((word) => roleWords.has(word))).size;
      return [{ evidence, score }];
    })
    .sort((a, b) => b.score - a.score)
    .map(({ evidence }) => evidence);
  const fallback = QUESTIONS[type] ?? ["Which project best shows your fit?", "What did you contribute personally?", "What would you do differently?"];
  const questions = new Map<string, string>();
  for (const question of [...safeLines(prep?.likelyQuestions ?? prep?.predictedQuestions), ...fallback]) {
    const key = notesQuestionKey(question);
    if (!questions.has(key)) questions.set(key, question);
  }
  const memory = new Map(answers
    .filter(({ answer }) => answer.trim() && safe(answer))
    .map(({ question, answer }) => [notesQuestionKey(question), answer]));
  const rankedQuestions = [...questions]
    .sort(([a], [b]) => Number(memory.has(b)) - Number(memory.has(a)))
    .slice(0, 3);
  const rate = gig.rate;
  const format = (value: number) => new Intl.NumberFormat("en", { maximumFractionDigits: 2 }).format(value);
  const min = rate?.min;
  const max = rate?.max;
  const postedPay = !rate ? null : min !== undefined && max !== undefined
    ? `$${format(min)}–$${format(max)} per ${rate.unit}`
    : min !== undefined ? `From $${format(min)} per ${rate.unit}`
    : max !== undefined ? `Up to $${format(max)} per ${rate.unit}` : null;
  const unit = rate?.unit ?? (gig.employmentType === "full-time" ? "year" : undefined);
  const ask = unit === "year" ? terms?.annualAsk : unit === "hour" ? terms?.hourlyAsk : undefined;
  const quote = ask !== undefined && !privateRates.has(ask) ? `USD ${format(ask)} per ${unit}` : null;
  return {
    stories: [...new Set(stories)].slice(0, 3),
    questions: rankedQuestions.map(([key, question]) => {
      const background = key === "tell me about yourself" && profile
        ? [...profile.roles.slice(0, 2), ...profile.skills.slice(0, 3)].join(" · ")
        : "";
      const answer = memory.get(key) ?? background;
      return { question: compact(question, 120), answer: answer && safe(answer) ? compact(answer, 110) : null };
    }),
    questionsToAsk: safeLines(prep?.questionsToAsk).concat([
      "What would success look like in the first 90 days?",
      "What are the next steps and expected timing?",
    ]).slice(0, 2).map((line) => compact(line, 120)),
    postedPay,
    quote,
    payLine: quote
      ? `For this scope, I’m targeting ${quote}. How does that fit the total package?`
      : postedPay
      ? "Could we discuss where this role sits in the posted range and what the full package includes?"
      : "What range has been budgeted for this role?",
    tip: TIPS[type],
  };
}
