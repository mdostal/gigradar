import type { ContentConfig, ContentItem } from "./schema.js";

const stopWords = new Set("the a an and or of to in is for on with from that this it be as are by at my i".split(" "));
export const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const terms = (text: string) => new Set(words(text).filter((word) => !stopWords.has(word)));

export function splitSentences(text: string): string[] {
  return Array.from(new Intl.Segmenter("en", { granularity: "sentence" }).segment(text), ({ segment }) => segment.trim())
    .filter(Boolean);
}

export function styleProfile(items: Pick<ContentItem, "text">[], vocabularyExemplars: Pick<ContentItem, "text">[] = items) {
  const sentences = items.flatMap(({ text }) => splitSentences(text));
  const vocabulary = sentences.flatMap(words);
  if (!vocabulary.length) return undefined;
  const counts = new Map<string, number>();
  for (const word of vocabularyExemplars.flatMap(({ text }) => words(text))) {
    if (!stopWords.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return {
    wordsPerSentence: Math.round(vocabulary.length / sentences.length),
    charactersPerWord: Math.round(10 * vocabulary.reduce((n, word) => n + word.length, 0) / vocabulary.length) / 10,
    questionsPerHundredSentences: Math.round(100 * sentences.filter((sentence) => sentence.endsWith("?")).length / sentences.length),
    recurringVocabulary: [...counts].filter(([, count]) => count > 1)
      .sort((a, b) => b[1] - a[1]).slice(0, 12).map(([word]) => word),
  };
}

export type ContentPassage = Pick<ContentItem, "id" | "neverQuote"> & { text: string; purpose: "voice" | "evidence" };

function search(items: ContentItem[], query: string, purpose: ContentPassage["purpose"], limit: number) {
  const queryTerms = terms(query);
  return items.filter((item) => item.enabled && (item.useFor === purpose || item.useFor === "both"))
    .flatMap(({ id, neverQuote, text }) => text.split(/\n\s*\n/).flatMap((paragraph) => {
      const chunks = paragraph.match(/[^]{1,650}/g) ?? [];
      return chunks.map((chunk) => {
        const score = [...terms(chunk)].filter((word) => queryTerms.has(word)).length;
        return { id, neverQuote, purpose, text: chunk.trim(), score };
      }).filter((passage) => passage.text && (purpose === "voice" || passage.score > 0));
    })).sort((a, b) => b.score - a.score).slice(0, limit)
    .map(({ score: _score, ...passage }) => passage);
}

export function searchContent(items: ContentItem[], query: string, purpose: ContentPassage["purpose"], limit = 6) {
  return search(items, query, purpose, limit);
}

export function draftContentContext(
  items: ContentItem[],
  query: string,
  roleContext: string,
  retrieval?: ContentConfig["retrieval"],
) {
  const role = ` ${words(roleContext).join(" ")} `;
  const eligible = items.filter((item) => item.enabled && (
    item.tags.length === 0 || item.tags.some((tag) => {
      const scope = words(tag).join(" ");
      return scope && role.includes(` ${scope} `);
    })
  ));
  const voice = eligible.filter(({ useFor }) => useFor !== "evidence");
  const topK = retrieval?.topK ?? 6;
  const exemplars = search(voice, query, "voice", Math.max(1, Math.floor(topK / 2)));
  const evidence = search(eligible, query, "evidence", topK);
  // Interleave the two purposes so voice does not exhaust the evidence budget.
  const ranked = evidence.flatMap((passage, index) => [passage, ...exemplars.slice(index, index + 1)]);
  ranked.push(...exemplars.slice(evidence.length));
  let remaining = retrieval?.maxChars ?? 6000;
  const passages = ranked.slice(0, topK).flatMap((passage) => {
    if (remaining <= 0) return [];
    const text = passage.text.slice(0, remaining);
    remaining -= text.length;
    return [{ ...passage, text }];
  });
  return { passages, style: styleProfile(voice, passages.filter(({ purpose }) => purpose === "voice")) };
}

export function hasVerbatimReuse(text: string, passage: string, threshold: number): boolean {
  const outputWords = words(text);
  const inputWords = words(passage);
  const phrases = new Set(inputWords.slice(threshold - 1).map((_, index) =>
    inputWords.slice(index, index + threshold).join(" "),
  ));
  return outputWords.slice(threshold - 1).some((_, index) =>
    phrases.has(outputWords.slice(index, index + threshold).join(" ")),
  );
}
