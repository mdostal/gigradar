import { extractDeadlines } from "../inbox/deadlines.js";
import { assessmentProviders } from "./providers.js";

const oneWay = /\b(?:one[- ]way|pre[- ]recorded|recorded|asynchronous|on[- ]demand) (?:video )?interview\b|\brecord (?:your )?(?:video )?(?:answers|responses)\b/i;
const aiInterview = /\bAI[- ](?:powered |conducted |led |video )?interview\b/i;
const takeHome = /\btake[- ]home(?: (?:assignment|exercise|project|test))?\b/i;
const coding = /\b(?:coding|technical|programming) (?:test|exercise|challenge|assessment)\b/i;
const request = /\b(?:assessment (?:invitation|requested|required|pending|deadline|due|expires|is due)|(?:complete|take|start|submit|invited to) (?:[\w-]+ ){0,4}assessment|assessment(?=:)|test (?:deadline|is due))\b/i;
const completed = /\b(?:assessment|interview|test|assignment) (?:was |has been )?(?:complete[d]?|passed|failed|submitted|cancelled|canceled)\b|\bthank you for (?:completing|submitting|taking)\b/i;
const urlPattern = /https?:\/\/[^\s<>"']+/gi;
const countWords: Record<string, number> = { one: 1, two: 2, three: 3 };

export function extractAssessment(text: string, context: {
  relativeTo?: number;
  domains?: string[];
  earlyStage?: boolean;
  board?: boolean;
} = {}) {
  const domains = [...(context.domains ?? [])];
  const visible = text.replace(urlPattern, (url) => {
    try { domains.push(new URL(url).hostname); } catch { /* Ignore malformed URLs. */ }
    return " ";
  }).replace(/\s+/g, " ").trim();

  const format = oneWay.test(visible) ? "One-way recorded interview"
    : aiInterview.test(visible) ? "AI interview"
    : takeHome.test(visible) ? "Take-home assignment"
    : coding.test(visible) ? "Coding assessment" : null;
  if ((!format && !request.test(visible) && !(context.board && /^assessment\b/i.test(visible)))
    && !/\b(?:invited to|please) (?:take|complete) (?:this |the |your |a )?test\b/i.test(visible)
    || completed.test(visible)) return undefined;

  const named = assessmentProviders.filter(({ name, domain }) =>
    new RegExp(`\\b${name}\\b`, "i").test(visible) ||
    domains.some((host) => host === domain || host.endsWith(`.${domain}`)));
  const statedPlatform = /\b(?:platform|provider)\s*:\s*([\w.-]+(?: [\w.-]+){0,2})(?=[.;,]|$)/i.exec(visible)?.[1];
  const platform = named.length === 1 ? named[0]?.name ?? null : statedPlatform ?? null;
  const deadlineText = visible.replace(new RegExp(`(?:${oneWay.source}|${aiInterview.source}|${takeHome.source}|${coding.source})`, "gi"), "assessment");
  const labeledDeadline = deadlineText.replace(/(^|[.!?;]\s*)(?:deadline|due|expires)\s*:\s*/gi, "$1assessment deadline: ");
  const deadline = extractDeadlines(labeledDeadline, context.relativeTo).find(({ kind }) => kind === "assessment")?.dueAt ?? null;

  // Remove due windows before looking for a stated work duration.
  const durationText = visible.replace(/\b(?:by|due(?: in)?|within|expires? in|in)\s+\d+(?:\.\d+)?\s*(?:minutes?|mins?|hours?|hrs?|days?)\b/gi, "");
  const length = /\b(\d+(?:\.\d+)?)\s*[- ]?\s*(minutes?|mins?|hours?|hrs?)\b(?!\s+(?:ago|left|remaining|before|after))/i.exec(durationText);
  const minutes = length ? Number(length[1]) * (/^h/i.test(length[2] ?? "") ? 60 : 1) : null;
  const limit = /\b(\d+|one|two|three)\s+(?:attempts?|tries)\b(?!\s+(?:remaining|left|used))|\b(single) attempt\b/i.exec(visible);
  const attempt = limit?.[1]?.toLowerCase() ?? "";
  const attemptLimit = limit ? (limit[2] ? 1 : countWords[attempt] ?? Number(attempt)) : null;

  const sentences = visible.split(/(?<=[.!?;])\s+/);
  const detail = (pattern: RegExp) => sentences.find((sentence) => pattern.test(sentence))?.slice(0, 400) ?? null;
  const tests = detail(/\b(?:algorithms?|data structures?|practical (?:work|exercise)|debugging|system design|tests? your|evaluates? your)\b/i);
  const languages = detail(/\b(?:languages? (?:allowed|required|supported)|(?:allowed|supported) languages?|(?:in|use|using) (?:Python|JavaScript|TypeScript|Java|C\+\+|C#|Ruby|Go|Rust|SQL)\b)/i);
  const proctoring = detail(/\b(?:proctor(?:ed|ing)?|webcam|screen sharing|screen recording|photo ID)\b/i);
  const rules = detail(/\b(?:anti[- ]cheating|outside (?:help|resources)|AI (?:tools|assistance)|copy[- ]paste|cheating|open[- ]book)\b/i);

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

  return { platform, deadline, attemptLimit, minutes, format, tests, languages, proctoring, rules, flags };
}

export type AssessmentDetails = NonNullable<ReturnType<typeof extractAssessment>>;

export function assessmentBriefing(details: AssessmentDetails) {
  const provider = assessmentProviders.find(({ name }) => name === details.platform);
  const missing = [
    ["platform", details.platform], ["deadline with time zone", details.deadline], ["attempt limit", details.attemptLimit],
    ["stated length", details.minutes], ["invite format", details.format], ["topics tested", details.tests],
    ["allowed languages", details.languages], ["invite proctoring", details.proctoring],
    ["invite anti-cheating rules", details.rules], ["public practice", provider?.practice],
  ] as const;
  return { ...details, provider: provider ?? null, unknown: missing.filter(([, value]) => value == null).map(([label]) => label) };
}
