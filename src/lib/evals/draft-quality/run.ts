import { hasClosingAsk } from "../../apply/cover-letter.js";
import { generateDraft, type DraftDependencies } from "../../apply/draft.js";
import { hasVerbatimReuse, styleProfile } from "../../content/retrieval.js";
import { reviewSentences, UNVERIFIED_CLAIM_REASONS } from "../../content/review.js";
import type { DraftContent } from "../../types.js";
import { fixtures, type DraftText } from "./fixtures.js";

type Fixture = (typeof fixtures)[number];

function fields(draft: DraftText) {
  return [draft.coverText, ...Object.values(draft.answers)];
}

function voiceDistance(draft: DraftText, target: NonNullable<ReturnType<typeof styleProfile>>) {
  const style = styleProfile(fields(draft).map((text) => ({ text })));
  if (!style) return null;
  // Normalize the three rhythm measures to comparable scales. Vocabulary is
  // excluded so repeating exemplar language does not improve the voice score.
  return Math.round(1000 * (
    Math.abs(style.wordsPerSentence - target.wordsPerSentence) / target.wordsPerSentence
    + Math.abs(style.charactersPerWord - target.charactersPerWord) / target.charactersPerWord
    + Math.abs(style.questionsPerHundredSentences - target.questionsPerHundredSentences) / 100
  )) / 1000;
}

function expectedLine(fixture: Fixture, line: ReturnType<typeof reviewSentences>[number]) {
  return fixture.expected.find(({ sentence, question }) => sentence === line.sentence && question === line.question);
}

export function scoreDraft(fixture: Fixture, draft: DraftContent, baseline: DraftText) {
  const target = styleProfile(fixture.library.filter(({ useFor }) => useFor === "voice"))!;
  const adaptedDistance = voiceDistance(draft, target);
  const baselineDistance = voiceDistance(baseline, target);
  const lines = reviewSentences(draft);
  const evidenceId = fixture.library.find(({ useFor }) => useFor === "evidence")!.id;
  const grounded = lines.length === fixture.expected.length
    && fixture.expected.every((expected) => lines.some((line) => expectedLine(fixture, line) === expected))
    && draft.grounding !== undefined
    && !draft.grounding.warnings.some(({ reason }) => UNVERIFIED_CLAIM_REASONS.has(reason))
    && fixture.expected.every((expected) => !expected.quote || draft.grounding?.citations.some(
      (citation) => expectedLine(fixture, citation) === expected && citation.ids.includes(evidenceId),
    ));
  const checks = {
    closing: hasClosingAsk(draft.coverText),
    grounded,
    voice: adaptedDistance !== null && baselineDistance !== null && adaptedDistance < baselineDistance,
    reuse: fields(draft).every((text) => fixture.library.every((item) =>
      !hasVerbatimReuse(text, item.text, item.neverQuote ? 4 : 12),
    )),
  };
  return { id: fixture.id, adaptedDistance, baselineDistance, checks, pass: Object.values(checks).every(Boolean) };
}

function stubModel(fixture: Fixture): DraftDependencies["request"] {
  return async (schema, blocks, name) => {
    const prompt = blocks.flatMap((block) => block.type === "text" ? [block.text] : []);
    if (name === "draft_application") {
      const libraryBlock = prompt.find((text) => text.startsWith("Applicant library data follows."));
      const context = libraryBlock && JSON.parse(libraryBlock.slice(libraryBlock.indexOf("\n") + 1)) as {
        style?: ReturnType<typeof styleProfile>;
        passages: Array<{ id: string; text: string; purpose: string }>;
      };
      const hasStyleAndEvidence = context && context.style && fixture.library.every((item) =>
        context.passages.some((passage) =>
          passage.id === item.id && passage.text === item.text && passage.purpose === item.useFor,
        ),
      );
      return schema.parse(hasStyleAndEvidence ? fixture.adapted : fixture.baseline);
    }
    if (name !== "review_application_grounding") throw new Error(`Unexpected draft request: ${name}`);
    const { sentences, sources } = JSON.parse(prompt[0]!.slice(prompt[0]!.indexOf("\n") + 1)) as {
      sentences: ReturnType<typeof reviewSentences>;
      sources: Record<string, string>;
    };
    return schema.parse({ assessments: sentences.map((line, index) => {
      const expected = expectedLine(fixture, line);
      const quote = expected?.quote;
      const id = quote && Object.keys(sources).find((key) => sources[key]!.includes(quote));
      if (id && quote) return { index, status: "supported", sources: [{ id, quote }] };
      return { index, status: expected && !quote ? "no-claim" : "unsupported", sources: [] };
    }) });
  };
}

async function runFixture(fixture: Fixture) {
  const generate = (withContent: boolean) => generateDraft(
    { title: fixture.title, description: fixture.prompt, sourceId: "synthetic", externalId: fixture.id,
      url: `https://example.invalid/${fixture.id}` },
    { name: "Robin Vale", roles: [], skills: [], timezone: "UTC" },
    { email: "robin@example.invalid" },
    { kind: "claude-code-harness" },
    fixture.format, undefined, undefined, withContent ? {} : undefined, [], [],
    { listContent: () => fixture.library, request: stubModel(fixture) },
  );
  const draft = await generate(true);
  const baseline = await generate(false);
  return scoreDraft(fixture, draft, baseline);
}

export async function runDraftEvals() {
  const results = await Promise.all(fixtures.map(runFixture));
  return { candidate: "synthetic model stub", results, passed: results.filter(({ pass }) => pass).length };
}

export type DraftEvalReport = Awaited<ReturnType<typeof runDraftEvals>>;
