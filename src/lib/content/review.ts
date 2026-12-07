import { z } from "zod";
import type { DraftContent } from "../types.js";
import { hasVerbatimReuse, splitSentences, type ContentPassage } from "./retrieval.js";

export const GroundingSchema = z.object({
  assessments: z.array(z.object({
    index: z.number().int(),
    status: z.enum(["no-claim", "supported", "unsupported"]),
    sources: z.array(z.object({
      id: z.string(),
      quote: z.string(),
    })),
  })),
});

export interface DraftGrounding {
  evidenceIds: string[];
  voiceIds: string[];
  citations: { question: string | null; sentence: string; ids: string[] }[];
  warnings: { question: string | null; sentence: string; reason: GroundingWarningReason }[];
}

/**
 * `unverified-negative` (PANT-2010): the sentence says the applicant lacks a
 * skill, tool, domain or kind of experience, and no owner-confirmed answer
 * states that in so many words. A missing fact is never evidence of absence.
 */
export type GroundingWarningReason = "unsourced" | "unverified-negative" | "verbatim" | "edited";

/** Warning reasons that mean a sentence's claim is not backed by evidence. */
export const UNVERIFIED_CLAIM_REASONS: ReadonlySet<GroundingWarningReason> = new Set(["unsourced", "unverified-negative"]);

// Eligibility and compliance statements are often negative and correct ("I do
// not require visa sponsorship", "no felony convictions"). They answer a
// question about the applicant's status, not their ability, so they are left
// to the ordinary grounding check.
const COMPLIANCE_TERMS = new RegExp(
  "\\b(visas?|sponsor(ed|ship)?|felon(y|ies)|convict(ed|ions?)|criminal|conflicts? of interest|non-?competes?|" +
    "authori[sz](ed|ation) to work|work authori[sz]ation|citizen(ship)?|security clearance|disabilit(y|ies)|veteran|" +
    "relocat(e|ion)|background check|drug (test|screen)|non-?disclosure|nda|lawsuit|litigation|debarred|sanction(s|ed)?)\\b",
  "i",
);
const FIRST_PERSON = /\b(i|i'm|i've|i'd|me|my|we|we've|our)\b/i;
const LEADING_NEGATION = /^\s*(no|not|without|lacking|little|limited|minimal)\b/i;
const EXPERIENCE = String.raw`(experience[ds]?|worked|work with|used|built|shipped|deployed|familiar|exposure|background|expertise|knowledge|hands-on|proficien(t|cy)|track record)`;
// The negation has to govern the experience term: at most four words between
// them ("no ChatGPT store app experience"), so "I led the migration with zero
// downtime" or "shipped without an outage" are not read as a lack of anything.
const NEGATED_EXPERIENCE = [
  new RegExp(String.raw`\b(no|not|never|without|lack(s|ing)?|little|limited|minimal|\w+n't|(do|does|did|have|has|had) not)\W+([\w'.+#/-]+\W+){0,4}?${EXPERIENCE}\b`, "i"),
  new RegExp(String.raw`\b(experience|background|expertise|knowledge|work)\W+(\w+\W+){0,2}?(does not|doesn't|did not|didn't|has not|hasn't)\W+(include|cover|extend|involve)`, "i"),
  /\bunfamiliar\b/i,
];

/**
 * True when `sentence` volunteers that the applicant lacks something (a
 * skill, tool, domain, kind of project or experience): "I have no LangGraph
 * experience", "I haven't used Spring Boot", "No direct banking background,
 * but ...". Eligibility and compliance negatives (visa, felony, conflicts of
 * interest, ...) are excluded. Such a sentence only passes grounding with an
 * exact quote from an owner-confirmed `answer:*` source.
 */
export function isSelfDisqualifyingNegativeClaim(sentence: string): boolean {
  const text = sentence.replace(/[\u2018\u2019]/g, "'");
  if (COMPLIANCE_TERMS.test(text) || !NEGATED_EXPERIENCE.some((pattern) => pattern.test(text))) return false;
  return FIRST_PERSON.test(text) || LEADING_NEGATION.test(text);
}

const PLACEHOLDERS = [
  // [Company Name], [Add a verified detail.] -- not a markdown link, not a numeric citation like [1]
  /\[(?!\d+\])[^\]\n]{1,80}\](?!\()/,
  /\{\{[^}\n]*\}\}/,
  /<\s*(insert|your|add|company|name|recipient|role|position|placeholder)\b[^>\n]*>/i,
  /\b(TBD|TODO|FIXME|XX+)\b/,
  /\blorem ipsum\b/i,
];

/** True when `text` still holds a fill-in placeholder ("[Company Name]", "{{name}}", "TBD", ...). */
export function hasUnresolvedPlaceholder(text: string): boolean {
  return PLACEHOLDERS.some((pattern) => pattern.test(text));
}

export function reviewSentences(draft: Pick<DraftContent, "coverText" | "answers">) {
  return [
    ...splitSentences(draft.coverText).map((sentence) => ({ question: null, sentence })),
    ...Object.entries(draft.answers).flatMap(([question, text]) =>
      splitSentences(text).map((sentence) => ({ question, sentence })),
    ),
  ];
}

export function reviewGrounding(
  draft: Pick<DraftContent, "coverText" | "answers">,
  passages: ContentPassage[],
  sources: Map<string, string>,
  assessment: z.infer<typeof GroundingSchema>,
): DraftGrounding {
  const review: DraftGrounding = {
    evidenceIds: [],
    voiceIds: [...new Set(passages.filter(({ purpose }) => purpose === "voice").map(({ id }) => id))],
    citations: [],
    warnings: [],
  };
  const verbatimIds = new Set<string>();
  reviewSentences(draft).forEach((line, index) => {
    const matches = assessment.assessments.filter((entry) => entry.index === index);
    const verdict = matches.length === 1 ? matches[0] : undefined;
    const ids = verdict?.sources.map(({ id, quote }) => {
      const text = sources.get(id);
      return quote.trim() && text?.includes(quote.trim()) ? id : undefined;
    }) ?? [];
    const negative = isSelfDisqualifyingNegativeClaim(line.sentence);
    const supported = verdict?.status === "supported" && ids.length > 0 && ids.every((id) => id !== undefined);
    if (negative && !(supported && ids.some((id) => id?.startsWith("answer:")))) {
      // A self-disqualifying negative needs the owner's own confirmed words,
      // whatever the audit said, and "no-claim" never excuses one.
      review.warnings.push({ ...line, reason: "unverified-negative" });
    } else if (supported) {
      review.citations.push({ ...line, ids: [...new Set(ids as string[])] });
    } else if (verdict?.status !== "no-claim" || ids.length > 0) {
      review.warnings.push({ ...line, reason: "unsourced" });
    }
  });
  for (const text of [draft.coverText, ...Object.values(draft.answers)]) {
    for (const passage of passages) {
      const threshold = passage.neverQuote ? 4 : 12;
      if (!hasVerbatimReuse(text, passage.text, threshold)) continue;
      if (passage.neverQuote) throw new Error("Draft repeated protected writing. Regenerate the draft.");
      verbatimIds.add(passage.id);
    }
  }
  const contentIds = new Set(passages.filter(({ purpose }) => purpose === "evidence").map(({ id }) => id));
  review.evidenceIds = [...new Set(review.citations.flatMap(({ ids }) => ids).filter((id) => contentIds.has(id)))];
  if (verbatimIds.size) review.warnings.push({ question: null, sentence: [...verbatimIds].join(", "), reason: "verbatim" });
  return review;
}

export function editedGrounding(): DraftGrounding {
  return { evidenceIds: [], voiceIds: [], citations: [], warnings: [{ question: null, sentence: "", reason: "edited" }] };
}

export function applicationWording(draft: Pick<DraftContent, "coverText" | "answers">): string {
  return [draft.coverText, ...Object.values(draft.answers)].map((text) => text.trim()).filter(Boolean).join("\n\n");
}

export function editedApplicationWording(draft: DraftContent): string | undefined {
  if (!draft.originalWording) return undefined;
  const text = applicationWording(draft);
  return text && text !== applicationWording(draft.originalWording) ? text : undefined;
}
