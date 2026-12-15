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

export interface CallOpeners {
  openingLine: string;
  thirtySecondBridge: string;
  closer: string;
}

function buildOpeners(input: {
  title: string;
  company?: string | null;
  type: RoundType;
  firstPersonName?: string;
  topStory?: string;
  profile?: Pick<Profile, "roles" | "skills">;
  safe: (text: string) => boolean;
}): CallOpeners {
  const { title, company, type, firstPersonName, topStory, profile, safe } = input;
  const greeting = firstPersonName ? `Thanks for making time, ${firstPersonName}. ` : "Thanks for making time today. ";
  const org = company?.trim() ? ` at ${company.trim()}` : "";
  const rolePhrase = `${title}${org}`;

  const openingByType: Record<RoundType, string> = {
    recruiter: `${greeting}I'm excited to learn more about the ${rolePhrase} scope — happy to give a quick 60-second overview of my background or jump right into what you're looking for.`,
    "hiring-manager": `${greeting}I've been looking forward to digging into the ${rolePhrase} role — I'd love to hear what the biggest priorities are for the first 90 days so I can focus on the most relevant work.`,
    technical: `${greeting}Looking forward to working through the technical problems together — feel free to jump right into the architecture or exercise, and I'll talk through constraints and trade-offs as we go.`,
    panel: `${greeting}Great to meet everyone — I'm happy to tailor my examples to each of your areas on the ${rolePhrase} team.`,
    "ai-recorded": `Thanks for the opportunity to interview for ${rolePhrase}. I'll keep each answer crisp — starting with the outcome, my direct contribution, and the key trade-off.`,
    assessment: `Confirming the prompt, constraints, and submission format first before writing code or analysis.`,
    offer: `${greeting}I'm excited about the ${rolePhrase} opportunity and the team — I'd love to walk through the full package and alignment details together.`,
    other: `${greeting}Before we dive in, what would make the next 20–30 minutes most useful for you on ${rolePhrase}?`,
  };

  const closerByType: Record<RoundType, string> = {
    recruiter: "Before we wrap, what are the next steps in the process, who would I speak with next, and what's your target timeline?",
    "hiring-manager": "Is there anything in my background you'd like me to go deeper on or clarify before next steps?",
    technical: "If we had another week on this problem, here's the first thing I'd harden next — any other areas you'd like to probe?",
    panel: "Thanks everyone — really enjoyed the conversation. What's the best next step from here?",
    "ai-recorded": "Thanks again for your time — I'm excited about the role and happy to go deeper on any of these examples in the next round.",
    assessment: "Double-check edge cases, README/notes, and submission link before sending.",
    offer: "Thanks for walking through the details — I'll review everything carefully and follow up by [date] with any final questions.",
    other: "Appreciate the time — what's the clearest next step from here, and is it better to follow up async or on a focused follow-up?",
  };

  const profileSummary = profile
    ? [...profile.roles.slice(0, 2), ...profile.skills.slice(0, 3)].join(" · ")
    : "";
  const bridgeCandidate = topStory && safe(topStory)
    ? `Most relevant to ${rolePhrase}: ${compact(topStory, 160)}`
    : profileSummary && safe(profileSummary)
    ? `My core background spans ${compact(profileSummary, 140)} — directly aligned with ${rolePhrase}.`
    : `I've focused on hands-on delivery and leadership directly relevant to ${rolePhrase} — happy to walk through the closest example.`;

  return {
    openingLine: compact(openingByType[type], 220),
    thirtySecondBridge: compact(bridgeCandidate, 220),
    closer: compact(closerByType[type], 200),
  };
}

export function interviewNotes(input: {
  gig: Pick<Gig, "title" | "description" | "rate" | "employmentType"> & { company?: string | null };
  type: RoundType;
  prep: unknown;
  content: ContentItem[];
  answers: ConfirmedDraftAnswer[];
  profile?: Pick<Profile, "roles" | "skills">;
  terms?: ApplicationTerms;
  privateRates?: number[];
  topFixes?: string[];
  verifiedGaps?: string[];
  people?: Array<{ name?: string; title?: string; email?: string }>;
}) {
  const { gig, type, content, answers, profile, people } = input;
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
  const uniqueStories = [...new Set(stories)].slice(0, 3);
  const firstPersonName = people?.find((p) => p.name?.trim())?.name?.trim().split(/\s+/u)[0];
  const openers = buildOpeners({
    title: gig.title,
    company: gig.company,
    type,
    firstPersonName,
    topStory: uniqueStories[0],
    profile,
    safe,
  });
  const fixes = safeLines(input.topFixes);
  const verifiedGaps = safeLines(input.verifiedGaps);
  return {
    ...(verifiedGaps.length ? { verifiedGaps } : {}),
    ...(fixes.length ? { topFixes: fixes } : {}),
    openers,
    stories: uniqueStories,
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

export type InterviewNotes = ReturnType<typeof interviewNotes>;
