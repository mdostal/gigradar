import { extractDeadlines } from "../inbox/deadlines.js";
import type { AssessmentKind } from "../types.js";
import { assessmentMailDomains, assessmentProviders } from "./providers.js";

const oneWay = /\b(?:one[- ]way|pre[- ]recorded|recorded|asynchronous|on[- ]demand) (?:video )?interview\b|\brecord (?:your )?(?:video )?(?:answers|responses)\b/i;
const aiInterview = /\bAI[- ](?:powered |conducted |led |video )?interview\b/i;
const takeHome = /\btake[- ]home(?: (?:assignment|exercise|project|test))?\b/i;
const coding = /\b(?:coding|technical|programming) (?:test|exercise|challenge|assessment)\b/i;
const quiz = /\b(?:quiz(?:zes)?|multiple[- ]choice (?:test|questions?|assessment))\b/i;
const systemDesign = /\bsystem[- ]design (?:conversation|discussion|interview|session|round)\b/i;
const request = /\b(?:assessment (?:invitation|requested|required|pending|deadline|due|expires|is due)|(?:complete|take|start|submit|invited to) (?:[\w-]+ ){0,4}(?:assessment|quiz|challenge)|(?:assessment|quiz)(?=:)|(?:test|quiz) (?:deadline|is due|invitation|invite))\b/i;
const completed = /\b(?:assessment|interview|test|assignment|quiz) (?:was |has been )?(?:complete[d]?|passed|failed|submitted|cancelled|canceled)\b|\bthank you for (?:completing|submitting|taking)\b/i;
const urlPattern = /https?:\/\/[^\s<>"']+/gi;
const countWords: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };

export function extractAssessment(text: string, context: {
  relativeTo?: number;
  domains?: string[];
  earlyStage?: boolean;
  board?: boolean;
  mail?: boolean;
} = {}) {
  const domains = [...(context.domains ?? [])];
  const visible = text.replace(urlPattern, (url) => {
    try { domains.push(new URL(url).hostname); } catch { /* Ignore malformed URLs. */ }
    return " ";
  }).replace(/\s+/g, " ").trim();

  const format = oneWay.test(visible) ? "One-way recorded interview"
    : aiInterview.test(visible) ? "AI interview"
    : takeHome.test(visible) ? "Take-home assignment"
    : coding.test(visible) ? "Coding assessment"
    : quiz.test(visible) ? "Online quiz"
    : systemDesign.test(visible) ? "System-design conversation" : null;
  if (completed.test(visible)) return undefined;
  if (context.mail) {
    const vendor = domains.some(host => assessmentMailDomains.some(domain => host === domain || host.endsWith(`.${domain}`)));
    const invitation = /\b(?:assessment|quiz|test|challenge) (?:invite|invitation)\b/i.test(visible)
      || /\b(?:invite you to|invited to|invitation to) (?:[\w-]+ ){0,5}(?:assessment|quiz|test|challenge|take-home)\b/i.test(visible)
      || /\b(?:please|you must|we ask you to) (?:take|complete|start|submit|finish|record) (?:[\w-]+ ){0,5}(?:assessment|quiz|test|challenge|take-home|interview|exercise)\b/i.test(visible)
      || /\b(?:take|complete|start|submit) (?:your|the|this) (?:[\w-]+ ){0,3}(?:assessment|quiz|test|challenge|take-home)\b/i.test(visible);
    if (!invitation && !(vendor && (format || /\b(?:assessment|challenge|test|invitation|invite)\b/i.test(visible)))) return undefined;
  } else if (!format && !request.test(visible) && !(context.board && /^assessment\b/i.test(visible))
    && !/\b(?:invited to|please) (?:take|complete) (?:this |the |your |a )?test\b/i.test(visible)) {
    return undefined;
  }

  const named = assessmentProviders.filter(({ name, domain }) =>
    new RegExp(`\\b${name}\\b`, "i").test(visible) ||
    domains.some((host) => host === domain || host.endsWith(`.${domain}`)));
  const statedPlatform = /\b(?:platform|provider)\s*:\s*([\w.-]+(?: [\w.-]+){0,2})(?=[.;,]|$)/i.exec(visible)?.[1];
  const platform = named.length === 1 ? named[0]?.name ?? null : statedPlatform ?? null;
  const deadlineText = visible.replace(new RegExp(`(?:${oneWay.source}|${aiInterview.source}|${takeHome.source}|${coding.source}|${quiz.source})`, "gi"), "assessment")
    .replace(/\bassessment(?:\s+assessment)+\b/gi, "assessment");
  const labeledDeadline = deadlineText.replace(/(^|[.!?;]\s*)(?:deadline|due|expires)\s*:\s*/gi, "$1assessment deadline: ");
  const deadline = extractDeadlines(labeledDeadline, context.relativeTo).find(({ kind }) => kind === "assessment")?.dueAt ?? null;

  // Remove due windows before looking for a stated work duration.
  const durationText = visible.replace(/\b(?:by|due(?: in)?|within|expires? in|in)\s+\d+(?:\.\d+)?\s*(?:minutes?|mins?|hours?|hrs?|days?)\b/gi, "");
  const length = /\b(\d+(?:\.\d+)?)\s*[- ]?\s*(minutes?|mins?|hours?|hrs?)\b(?!\s+(?:ago|left|remaining|before|after))/i.exec(durationText);
  const minutes = length ? toMinutes(length[1], length[2]) : null;
  const cap = new RegExp(`(?:\\b(?:time limit|limit|cap(?:ped)?|maximum|max|up to|you (?:will )?have)\\b[^.;]{0,20}?${DURATION}|${DURATION}\\s*(?:time limit|limit|cap|maximum)\\b)`, "i").exec(durationText);
  const timeCapMinutes = cap ? toMinutes(cap[1] ?? cap[3], cap[2] ?? cap[4]) : null;
  const typical = new RegExp(`\\b(?:typically|usually|on average|most (?:candidates|people)[^.;]{0,30}?|(?:should|will|expected to) take(?: about| around| roughly)?|takes? (?:about|around|roughly|approximately)|about|approximately|roughly)\\s*(?:takes?\\s*|finish in\\s*|in\\s*)?${DURATION}`, "i").exec(durationText);
  const typicalMinutes = typical ? toMinutes(typical[1], typical[2]) : null;
  const limit = /\b(\d+|one|two|three)\s+(?:attempts?|tries)\b(?!\s+(?:remaining|left|used))|\b(single) attempt\b/i.exec(visible);
  const attempt = limit?.[1]?.toLowerCase() ?? "";
  const attemptLimit = limit ? (limit[2] ? 1 : countWords[attempt] ?? Number(attempt)) : null;

  const sentences = visible.split(/(?<=[.!?;])\s+/);
  const detail = (pattern: RegExp) => sentences.find((sentence) => pattern.test(sentence))?.slice(0, 400) ?? null;
  const tests = detail(/\b(?:algorithms?|data structures?|practical (?:work|exercise)|debugging|system design|tests? your|evaluates? your)\b/i);
  const languages = detail(/\b(?:languages? (?:allowed|required|supported)|(?:allowed|supported) languages?|(?:in|use|using) (?:Python|JavaScript|TypeScript|Java|C\+\+|C#|Ruby|Go|Rust|SQL)\b)/i);
  const proctoring = detail(/\b(?:proctor(?:ed|ing)?|webcam|screen sharing|screen recording|photo ID)\b/i);
  const sectionMatch = /\b(\d+|one|two|three|four|five|six)\s+(?:timed\s+)?(?:sections?|parts?|modules?)\b/i.exec(visible);
  const sectionWord = sectionMatch?.[1]?.toLowerCase() ?? "";
  const sections = sectionMatch ? countWords[sectionWord] ?? Number(sectionWord) : null;
  const oneSitting = /\b(?:(?:one|a single) (?:sitting|session|go)|cannot be paused|can(?:no|')t (?:be )?pause|no pauses?|without (?:a )?break(?:s)?|must be completed in one)\b/i.test(visible) ? true
    : /\b(?:can (?:be )?pause[d]?|save (?:your )?progress|(?:multiple|several) sessions|return to it later)\b/i.test(visible) ? false : null;
  const skipRules = detail(/\b(?:no going back|can(?:no|')t (?:go back|return|revisit)|cannot (?:go back|return|revisit)|unable to (?:go back|return|revisit)|(?:skip|skipped) (?:questions?|sections?)|locked once)\b/i);
  const antiCheat = /\b(?:anti[- ]?cheat(?:ing)?|proctor(?:ed|ing)?|webcam|tab[- ]switch(?:ing)?|screen recording|plagiarism (?:check|detection)|copy[- ]paste (?:is )?(?:disabled|blocked|detected))\b/i.test(visible) || null;
  const kind = assessmentKind(format, visible);
  const rules = detail(/\b(?:anti[- ]?cheat(?:ing)?|outside (?:help|resources)|AI (?:tools|assistance)|copy[- ]paste|cheating|open[- ]book)\b/i);

  const flags: string[] = [];
  if (minutes !== null && minutes >= (context.earlyStage ? 60 : 120)) {
    flags.push(context.earlyStage ? "At least one hour at an early application stage." : "At least two hours requested.");
  }
  if (format === "Take-home assignment" && /\b(?:unpaid|no (?:pay|compensation))\b/i.test(visible) &&
      ((minutes ?? 0) >= 120 || /\b(?:full(?:[- ]stack)? (?:app|application|project)|production[- ]ready|deploy|working prototype)\b/i.test(visible))) {
    flags.push("Unpaid take-home with substantial time or deliverables.");
  }
  if (format === "One-way recorded interview" &&
      (context.earlyStage || /\bbefore (?:any |a |your first )?(?:human contact|recruiter call|live interview)\b/i.test(visible))) {
    flags.push("One-way recording before any known human interview.");
  }

  if (oneSitting && skipRules && (timeCapMinutes ?? minutes ?? 0) >= 120) {
    flags.push("Long single sitting with no going back between sections.");
  }

  return {
    platform, deadline, attemptLimit, minutes, format, tests, languages, proctoring, rules, flags,
    kind, timeCapMinutes, typicalMinutes, sections, oneSitting, skipRules, antiCheat,
  };
}

const DURATION = String.raw`(\d+(?:\.\d+)?)\s*[- ]?\s*(minutes?|mins?|hours?|hrs?)\b`;

function toMinutes(amount: string | undefined, unit: string | undefined): number | null {
  const value = Number(amount);
  return Number.isFinite(value) ? value * (/^h/i.test(unit ?? "") ? 60 : 1) : null;
}

/** The policy kind an invite is, from its format and wording; null when it does not say. */
function assessmentKind(format: string | null, text: string): AssessmentKind | null {
  if (format === "One-way recorded interview" || format === "AI interview") return "recorded-interview";
  if (format === "Take-home assignment") return "take-home";
  if (format === "System-design conversation") return "system-design";
  if (/\bmultiple[- ]choice\b/i.test(text)) return "multiple-choice";
  if (format === "Coding assessment" || /\b(?:algorithm(?:s|ic)?|puzzles?|leetcode|data structures?|coding)\b/i.test(text)
    || /\b(?:HackerRank|CodeSignal|Coderbyte|Codility)\b/i.test(text)) return "algorithmic";
  return null;
}

type Extracted = NonNullable<ReturnType<typeof extractAssessment>>;
type Classification = "kind" | "timeCapMinutes" | "typicalMinutes" | "sections" | "oneSitting" | "skipRules" | "antiCheat";
/** Stored details; rows saved before PANT-1966 lack the classification fields. */
export type AssessmentDetails = Omit<Extracted, Classification> & Partial<Pick<Extracted, Classification>>;

export function assessmentBriefing(details: AssessmentDetails) {
  const provider = assessmentProviders.find(({ name }) => name === details.platform);
  const missing = [
    ["platform", details.platform], ["deadline with time zone", details.deadline], ["attempt limit", details.attemptLimit],
    ["stated length", details.minutes], ["invite format", details.format], ["assessment kind", details.kind ?? null], ["topics tested", details.tests],
    ["allowed languages", details.languages], ["invite proctoring", details.proctoring],
    ["invite anti-cheating rules", details.rules], ["public practice", provider?.practice],
  ] as const;
  return { ...details, provider: provider ?? null, unknown: missing.filter(([, value]) => value == null).map(([label]) => label) };
}
