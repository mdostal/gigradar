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
  warnings: { question: string | null; sentence: string; reason: "unsourced" | "verbatim" | "edited" | "unverified-negative" }[];
}

// Self-disqualifying negative disclaimers about the applicant's own skills,
// shipping history, or background. Compliance/eligibility negatives (visa
// sponsorship, felony history, conflicts of interest, prior employment at the
// hiring company, accommodations) are explicitly excluded so normal form
// answers never false-positive.
const SELF_DISQUALIFYING_NEGATIVE =
  /\b(?:i\s+(?:have\s+not|haven['’]t|do\s+not\s+have|don['’]t\s+have|have\s+no|have\s+(?:only\s+)?limited|lack|am\s+(?:not\s+familiar|unfamiliar)\s+with|cannot\s+speak\s+to|never\s+(?:used|built|shipped|published|worked\s+(?:with|in|on)))|my\s+(?:resume|background|profile)\s+(?:has\s+no|does\s+not\s+(?:have|include))|no\s+(?:direct|documented|hands-on|prior|production)\s+(?:experience|background)\b|(?:outside|beyond)\s+my\s+direct\s+(?:experience|background)\b|is\s+a\s+new\s+(?:domain|area|space)\s+for\s+me\b)\b/i;

const ELIGIBILITY_OR_COMPLIANCE_NEGATIVE =
  /\b(?:visa|sponsor(?:ship)?|relocat(?:e|ing|ion)|felon(?:y|ies)?|convict(?:ed|ion)|criminal|conflict(?:s)?\s+of\s+interest|non-?compete|restrictive\s+covenant|accommodation|previously\s+(?:been\s+)?employed|former\s+employee|fired|terminated|asked\s+to\s+resign|relative|board\s+member)\b/i;

const UNRESOLVED_PLACEHOLDER =
  /\[\s*(?:needs\s+owner\s+confirmation|leave\s+blank|add\s+a\s+verified\s+detail|todo|tbd|insert\s+[^\]]+)\b[^\]]*\]/i;

/**
 * True when a sentence volunteers a self-disqualifying negative claim about
 * the applicant's experience, tools, or background (e.g. "I have not used X
 * in production", "I do not have Y background") rather than a compliance or
 * eligibility answer.
 */
export function isSelfDisqualifyingNegativeClaim(sentence: string): boolean {
  return SELF_DISQUALIFYING_NEGATIVE.test(sentence) && !ELIGIBILITY_OR_COMPLIANCE_NEGATIVE.test(sentence);
}

/** True when draft text still contains an unresolved placeholder marker. */
export function hasUnresolvedPlaceholder(text: string): boolean {
  return UNRESOLVED_PLACEHOLDER.test(text);
}

/** Returns every sentence containing an unverified self-disqualifying negative claim. */
export function findUnverifiedNegativeClaims(draft: Pick<DraftContent, "coverText" | "answers">) {
  return reviewSentences(draft).filter(({ sentence }) => isSelfDisqualifyingNegativeClaim(sentence));
}

/** Returns every sentence containing an unresolved placeholder marker. */
export function findUnresolvedPlaceholders(draft: Pick<DraftContent, "coverText" | "answers">) {
  return reviewSentences(draft).filter(({ sentence }) => hasUnresolvedPlaceholder(sentence));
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
    if (hasUnresolvedPlaceholder(line.sentence)) {
      review.warnings.push({ ...line, reason: "unsourced" });
      return;
    }
    const matches = assessment.assessments.filter((entry) => entry.index === index);
    const verdict = matches.length === 1 ? matches[0] : undefined;
    const ids = verdict?.sources.map(({ id, quote }) => {
      const text = sources.get(id);
      return quote.trim() && text?.includes(quote.trim()) ? id : undefined;
    }) ?? [];
    if (isSelfDisqualifyingNegativeClaim(line.sentence)) {
      const confirmedByOwnerAnswer =
        verdict?.status === "supported" &&
        ids.length > 0 &&
        ids.every((id) => id !== undefined) &&
        ids.some((id) => id.startsWith("answer:"));
      if (confirmedByOwnerAnswer) {
        review.citations.push({ ...line, ids: [...new Set(ids as string[])] });
      } else {
        review.warnings.push({ ...line, reason: "unverified-negative" });
      }
      return;
    }
    if (verdict?.status === "supported" && ids.length && ids.every((id) => id !== undefined)) {
      review.citations.push({ ...line, ids: [...new Set(ids)] });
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
