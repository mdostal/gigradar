import type { ContentConfig, ContentItem } from "./schema.js";

const genericApplicationPhrases = ["results-driven", "proven track record", "uniquely positioned", "hit the ground running"];
const stopWords = new Set("the a an and or of to in is for on with from that this it be as are by at my i".split(" "));
export const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const terms = (text: string) => new Set(words(text).filter((word) => !stopWords.has(word)));

// A period after one of these does not end a sentence: "Sr. Architect", "Acme Inc. in 2020", "Asst. Professor".
const ABBREVIATION = /(?:^|[\s(.])(?:sr|jr|dr|mr|mrs|ms|prof|assoc|asst|adj|dept|mgr|st|inc|ltd|llc|co|corp|vs|e\.g|i\.e|[A-Z])\.$/i;
// A period standing alone, or after a slash, before a name that starts with one: "and .NET", "C#/.NET".
const LEADING_DOT = /(?:^|[\s/])\.$/;

/**
 * `text` split into sentences, each one a verbatim (trimmed) piece of it.
 * Intl.Segmenter's breaks are rejoined where they cut a title or company
 * abbreviation ("Sr. Architect", "Acme Inc."), a dotted name (".NET",
 * "C#/.NET"), a break with no space after the period ("ASP.NET") or a
 * sentence that carries on in lower case. Dotted names inside a word
 * (Node.js, Next.js) and version numbers (3.11, v2.0) never break.
 */
export function splitSentences(text: string): string[] {
  const sentences: string[] = [];
  for (const { segment } of new Intl.Segmenter("en", { granularity: "sentence" }).segment(text)) {
    const last = sentences.at(-1);
    const previous = last?.trimEnd();
    // Carrying on in lower case only joins across a period on the same line, never after "?" or "!".
    const continues = !!previous && previous.endsWith(".") && !/\n/.test(last!.slice(previous.length)) && /^[ \t]*[\p{Ll}\p{N}]/u.test(segment);
    // A sentence ends before a space: a break straight after the period is inside a word ("ASP.NET").
    const glued = !!previous && previous === last && previous.endsWith(".") && /^\S/.test(segment);
    if (previous && (ABBREVIATION.test(previous) || LEADING_DOT.test(previous) || continues || glued)) {
      sentences[sentences.length - 1] += segment;
    } else {
      sentences.push(segment);
    }
  }
  return sentences.map((sentence) => sentence.trim()).filter(Boolean);
}

export function styleProfile(items: Pick<ContentItem, "text">[], vocabularyExemplars: Pick<ContentItem, "text">[] = items) {
  const sentences = items.flatMap(({ text }) => splitSentences(text));
  const vocabulary = sentences.flatMap(words);
  if (!vocabulary.length) return undefined;
  const exemplarSentences = vocabularyExemplars.flatMap(({ text }) => splitSentences(text)).map(words);
  const counts = new Map<string, number>();
  const phraseCounts = new Map<string, number>();
  for (const sentence of exemplarSentences) {
    for (const [index, word] of sentence.entries()) {
      if (!stopWords.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
      const next = sentence[index + 1];
      if (!next || (stopWords.has(word) && stopWords.has(next))) continue;
      const phrase = `${word} ${next}`;
      phraseCounts.set(phrase, (phraseCounts.get(phrase) ?? 0) + 1);
    }
  }
  const recurring = (entries: Map<string, number>, limit: number) =>
    [...entries].filter(([, count]) => count > 1)
      .sort((a, b) => b[1] - a[1]).slice(0, limit).map(([value]) => value);
  const normalized = exemplarSentences.map((sentence) => ` ${sentence.join(" ")} `);
  return {
    wordsPerSentence: Math.round(vocabulary.length / sentences.length),
    charactersPerWord: Math.round(10 * vocabulary.reduce((n, word) => n + word.length, 0) / vocabulary.length) / 10,
    questionsPerHundredSentences: Math.round(100 * sentences.filter((sentence) => sentence.endsWith("?")).length / sentences.length),
    recurringVocabulary: recurring(counts, 12),
    preferredPhrases: recurring(phraseCounts, 6),
    avoidPhrases: genericApplicationPhrases.filter((phrase) => !normalized.some((sentence) =>
      sentence.includes(` ${words(phrase).join(" ")} `),
    )),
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
  const applicationVoice = voice.filter(({ kind }) => kind === "application");
  const styleItems = applicationVoice.length ? applicationVoice : voice;
  const topK = retrieval?.topK ?? 6;
  const exemplars = search(styleItems, query, "voice", Math.max(1, Math.floor(topK / 2)));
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
  return { passages, style: styleProfile(styleItems, passages.filter(({ purpose }) => purpose === "voice")) };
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
