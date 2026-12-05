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
  warnings: { question: string | null; sentence: string; reason: "unsourced" | "verbatim" | "edited" }[];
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
