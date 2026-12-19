// The owner's assessment policy (PANT-1966): which tests are worth taking,
// decided from the invite's classification and the role, before anyone
// opens one. Every rule comes from `Config.assessmentPolicy`; this file holds
// none of the owner's criteria. A case the rules do not settle is "ask".
import type { AssessmentPolicy } from "../types.js";
import type { AssessmentDetails } from "./briefing.js";
import { ASSESSMENT_KIND_LABELS } from "./kinds.js";

export type AssessmentVerdictValue = "take" | "decline" | "ask";

/** The reply a declined invite gets: decline the test, ask for a weekday window, or withdraw. */
export type AssessmentReplyKind = "decline" | "weekday" | "withdraw";

export interface AssessmentVerdict {
  verdict: AssessmentVerdictValue;
  reasons: string[];
  /** Set on a decline: which reply is drafted. */
  reply?: AssessmentReplyKind;
}

/** What the verdict knows about the role the invite is for. */
export interface AssessmentRole {
  title?: string | null;
  company?: string | null;
  description?: string | null;
  rate?: { min?: number | null; max?: number | null; unit?: string | null } | null;
}

export interface VerdictContext {
  /** When the invite arrived (ISO). Starts the window the weekday rule checks. */
  observedAt: string;
  /** IANA zone the weekday rule reads days in (profile.timezone). Default UTC. */
  timezone?: string;
  /** Whether a human conversation had happened by the time of the invite; null when unknown. */
  humanContact?: boolean | null;
}

const HOUR = 3_600_000;
const SKILLS = [
  "Python", "JavaScript", "TypeScript", "Java", "C\\+\\+", "C#", "Ruby", "Rust", "Kotlin", "Swift", "Scala", "PHP",
  "SQL", "React", "algorithms?", "data structures?", "system design", "machine learning", "statistics",
];

function localDay(at: number, timezone: string): string {
  return new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: timezone }).format(at);
}

const isWeekend = (at: number, timezone: string) => /^(?:Sat|Sun)$/.test(localDay(at, timezone));

/** Why an invite's window falls over a weekend, or undefined when it does not (or has no deadline). */
export function weekendConflict(details: AssessmentDetails, observedAt: string, timezone = "UTC"): string | undefined {
  if (!details.deadline) return undefined;
  const due = Date.parse(details.deadline);
  const start = Date.parse(observedAt);
  if (!Number.isFinite(due)) return undefined;
  if (isWeekend(due, timezone)) return `The deadline falls on a ${localDay(due, timezone) === "Sat" ? "Saturday" : "Sunday"}.`;
  if (!Number.isFinite(start) || due <= start) return undefined;
  let weekdayHours = 0;
  let weekendHours = 0;
  for (let at = start; at < due && at - start < 21 * 24 * HOUR; at += HOUR) {
    if (isWeekend(at, timezone)) weekendHours += 1;
    else weekdayHours += 1;
  }
  return weekendHours > 0 && weekdayHours < 24
    ? `The window leaves only ${weekdayHours} weekday hours; the rest falls over a weekend.`
    : undefined;
}

function roleText(role: AssessmentRole): string {
  return `${role.title ?? ""} ${role.description ?? ""}`;
}

const hasWord = (text: string, word: string) =>
  new RegExp(`(?<![\\w+#])${word.replace(/[.*?^${}()|[\]\\]/g, "\\$&")}(?![\\w+#])`, "i").test(text);

function exceptionReasons(details: AssessmentDetails, policy: AssessmentPolicy, role: AssessmentRole): string[] {
  const rules = policy.exceptions;
  if (!rules) return [];
  const reasons: string[] = [];
  const text = roleText(role);
  if (rules.researchRoles && /\b(?:research(?:er)?|scientist)\b/i.test(role.title ?? "")) {
    reasons.push("Exception: the role is research.");
  }
  if (rules.usesTestedSkills) {
    const tested = [details.tests, details.languages, details.format].filter(Boolean).join(" ");
    const shared = SKILLS.filter((skill) => new RegExp(`(?<![\\w+#])${skill}(?![\\w+#])`, "i").test(tested)
      && new RegExp(`(?<![\\w+#])${skill}(?![\\w+#])`, "i").test(text));
    if (shared.length > 0) reasons.push(`Exception: the role uses the tested skills (${shared.map((s) => s.replace(/\\|\?|s\?$/g, "")).join(", ")}).`);
  }
  const pay = role.rate ? role.rate.max ?? role.rate.min ?? null : null;
  if (pay !== null && pay !== undefined) {
    if (role.rate?.unit === "hour" && rules.minHourlyRate !== undefined && pay >= rules.minHourlyRate) {
      reasons.push(`Exception: pay of ${pay}/hour meets the ${rules.minHourlyRate}/hour threshold.`);
    }
    const annual = role.rate?.unit === "year" ? pay : role.rate?.unit === "month" ? pay * 12 : null;
    if (annual !== null && rules.minAnnualPay !== undefined && annual >= rules.minAnnualPay) {
      reasons.push(`Exception: pay of ${annual}/year meets the ${rules.minAnnualPay}/year threshold.`);
    }
  }
  const tags = (rules.interestTags ?? []).filter((tag) => hasWord(text, tag));
  if (tags.length > 0) reasons.push(`Exception: the role matches interest tags (${tags.join(", ")}).`);
  const company = role.company?.trim().toLowerCase();
  if (company && rules.companies?.some((name) => name.trim().toLowerCase() === company)) {
    reasons.push(`Exception: ${role.company} is a named company.`);
  }
  return reasons;
}

/**
 * Take, decline or ask for one invite, with reasons tied to the policy and
 * the role. No policy => ask. The weekday rule declines whatever else holds;
 * an exception makes any other test worth taking; otherwise any broken rule
 * declines, and anything the invite does not say leaves the verdict at ask.
 */
export function assessmentVerdict(
  details: AssessmentDetails,
  policy: AssessmentPolicy | undefined,
  role: AssessmentRole,
  context: VerdictContext,
): AssessmentVerdict {
  if (!policy) return { verdict: "ask", reasons: ["No assessment policy is set."] };
  if (policy.weekdaysOnly) {
    const conflict = weekendConflict(details, context.observedAt, context.timezone);
    if (conflict) {
      return {
        verdict: "decline",
        reasons: [`The policy allows weekday windows only. ${conflict}`],
        reply: policy.weekendReply === "withdraw" ? "withdraw" : "weekday",
      };
    }
  }
  const exceptions = exceptionReasons(details, policy, role);
  if (exceptions.length > 0) return { verdict: "take", reasons: exceptions };

  const declines: string[] = [];
  const unknown: string[] = [];
  const kind = details.kind ?? null;
  if (policy.acceptedKinds) {
    if (!kind) unknown.push("The invite does not say what kind of test it is.");
    else if (!policy.acceptedKinds.includes(kind)) {
      declines.push(`${ASSESSMENT_KIND_LABELS[kind]} is not an accepted kind.`);
    }
  }
  if (policy.maxMinutes !== undefined) {
    const length = details.timeCapMinutes ?? details.minutes ?? details.typicalMinutes ?? null;
    if (length === null) unknown.push("The invite does not state a time cap or typical time.");
    else if (length > policy.maxMinutes) {
      declines.push(`${formatMinutes(length)} is over the ${formatMinutes(policy.maxMinutes)} maximum.`);
    }
  }
  if (policy.requireConversationFirst) {
    if (context.humanContact === false) declines.push("Sent before any conversation with a person.");
    else if (context.humanContact == null) unknown.push("Not known whether anyone has spoken with you yet.");
  }
  if (declines.length > 0) {
    const notes = [
      details.oneSitting ? "One sitting." : null,
      details.skipRules ? "No going back between sections." : null,
      details.antiCheat ? "Anti-cheat monitoring." : null,
    ].filter((note): note is string => note !== null);
    return { verdict: "decline", reasons: [...declines, ...notes], reply: "decline" };
  }
  if (unknown.length > 0) return { verdict: "ask", reasons: unknown };
  return { verdict: "take", reasons: ["Within the policy's kinds and length."] };
}

function formatMinutes(minutes: number): string {
  return minutes % 60 === 0 && minutes >= 60 ? `${minutes / 60} hour${minutes === 60 ? "" : "s"}` : `${minutes} minutes`;
}

const ALTERNATIVES = {
  "walkthrough": "a walkthrough of real work I have shipped, with the decisions and trade-offs behind it",
  "system-design": "a system-design conversation with someone on the team",
  "paid-trial": "a short paid trial on a real problem",
} as const;

/**
 * The short reply a declined invite gets. "decline" turns the test down and
 * offers job-relevant alternatives; "weekday" asks for a weekday window;
 * "withdraw" withdraws the application. Sent only under the reply approval
 * policy (see src/lib/assessments/replies.ts).
 */
export function assessmentReplyDraft(
  kind: AssessmentReplyKind,
  details: AssessmentDetails,
  role: AssessmentRole,
  policy: AssessmentPolicy | undefined,
): string {
  const test = details.kind ? ASSESSMENT_KIND_LABELS[details.kind].toLowerCase() : (details.format ?? "assessment").toLowerCase();
  const forRole = role.title ? ` for the ${role.title} role` : "";
  const opening = `Hello,\n\nThank you for the invitation to the ${test}${forRole}.`;
  if (kind === "weekday") {
    return `${opening} Its window falls over a weekend, which I keep free. Could you move the deadline to a weekday, or offer a window that runs Monday to Friday? I would be glad to complete it then.\n\nBest regards`;
  }
  if (kind === "withdraw") {
    return `${opening} Its window falls over a weekend, which I keep free, so I am withdrawing my application. Thank you for your time and consideration.\n\nBest regards`;
  }
  const offered = (policy?.alternatives?.length ? policy.alternatives : ["walkthrough", "system-design"] as const)
    .map((key) => ALTERNATIVES[key]);
  const list = offered.length > 1 ? `${offered.slice(0, -1).join(", ")} or ${offered.at(-1)}` : offered[0];
  return `${opening} I am going to pass on this test, but I would like to keep talking about the role. I can show the same skills in a way closer to the work: ${list}. Would one of these work for you?\n\nBest regards`;
}
