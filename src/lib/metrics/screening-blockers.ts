import { needsAnswerKey } from "../store/needs-answer.js";
import type { StoredNeedsAnswer } from "../store/types.js";

const GAP_HINTS: [RegExp, string][] = [
  [/\b(?:licen[cs]e\w*|certif\w*|credential\w*|accredit\w*)\b/i,
    "Check which credential the employer accepts and whether earning or documenting it would qualify you."],
  [/\b(?:years?|experience|proficien\w*)\b/i,
    "Check whether your profile documents the experience asked for and how much you can substantiate."],
  [/\b(?:authori[sz]\w*|sponsor\w*|visa)\b/i,
    "Confirm work authorization and sponsorship requirements for these roles."],
  [/\b(?:locat\w*|resid\w*|relocat\w*|commut\w*|onsite|on[- ]site|hybrid|live|based)\b/i,
    "Check whether your location, commute or relocation plans meet the posting requirements."],
];

export function recurringScreeningBlockers(questions: readonly StoredNeedsAnswer[]) {
  const grouped = new Map<string, { question: string; gigKeys: Set<string> }>();
  for (const { question, scope, gigs } of questions) {
    if (scope === "posting") continue;
    // Report recurrence of a prompt across postings, even when their answer
    // options differ. Leave answer memory intact.
    const key = needsAnswerKey(question);
    if (!key) continue;
    const group = grouped.get(key) ?? { question, gigKeys: new Set<string>() };
    for (const { gigKey } of gigs) group.gigKeys.add(gigKey);
    grouped.set(key, group);
  }
  return [...grouped.entries()]
    .filter(([, group]) => group.gigKeys.size > 1)
    .sort(([aKey, a], [bKey, b]) => b.gigKeys.size - a.gigKeys.size || aKey.localeCompare(bKey))
    .slice(0, 5)
    .map(([key, { question, gigKeys }]) => ({
      key,
      question,
      gigKeys: [...gigKeys],
      gap: GAP_HINTS.find(([pattern]) => pattern.test(question))?.[1]
        ?? "Review the requirement and record a confirmed answer if you have one.",
    }));
}
