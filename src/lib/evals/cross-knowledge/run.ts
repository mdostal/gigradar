// Cross-knowledge framing evals (PANT-2012), run with `npm run eval:apply`.
// A draft passes when the prompt kept direct experience, transferable
// experience and unknowns apart, the answer about an adjacent requirement is
// framed around the transferable work and cites it, nothing volunteers a lack,
// and nothing mentions an unknown. Each baseline (no graph) must fail: it is
// the false negative the graph exists to prevent.
import { generateDraft, type DraftDependencies } from "../../apply/draft.js";
import { resolveAnswers } from "../../apply/engine/answers.js";
import { reviewSentences, UNVERIFIED_CLAIM_REASONS } from "../../content/review.js";
import { foldText } from "../../store/text-key.js";
import type { DraftContent } from "../../types.js";
import { draftFixtures, engineFixtures, type CrossKnowledgeDraftFixture, type CrossKnowledgeEngineFixture } from "./fixtures.js";

interface GraphBlock {
  direct: Array<{ requirement: string; evidence: Array<{ source: string }> }>;
  crossKnowledge: Array<{ requirement: string; transferableFrom: Array<{ source: string; from: string }> }>;
  unknown: string[];
}

const GRAPH_BLOCK = "The applicant's career knowledge graph";

function expectedLine(fixture: CrossKnowledgeDraftFixture, line: { question: string | null; sentence: string }) {
  return fixture.expected.find(({ sentence, question }) => sentence === line.sentence && question === line.question);
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));

/** The prompt's graph block held each requirement in its own kind, each citing the matching kind of source. */
function separated(fixture: CrossKnowledgeDraftFixture, block: GraphBlock | undefined): boolean {
  if (!block) return false;
  const named = (status: string) => fixture.graph.filter((r) => r.status === status).map((r) => r.requirement);
  return sameSet(block.direct.map((r) => r.requirement), named("direct"))
    && sameSet(block.crossKnowledge.map((r) => r.requirement), named("cross_knowledge"))
    && sameSet(block.unknown, named("unknown"))
    && block.direct.every((r) => r.evidence.length > 0 && r.evidence.every(({ source }) => source.startsWith("graph:")))
    && block.crossKnowledge.every((r) => r.transferableFrom.length > 0 && r.transferableFrom.every(({ source }) => source.startsWith("graph-cross:")));
}

export function scoreDraft(fixture: CrossKnowledgeDraftFixture, draft: DraftContent, block: GraphBlock | undefined) {
  const lines = reviewSentences(draft);
  const warnings = draft.grounding?.warnings ?? [];
  const unknown = fixture.graph.filter((r) => r.status === "unknown").map((r) => foldText(r.requirement));
  const checks = {
    separated: separated(fixture, block),
    framed: lines.length === fixture.expected.length
      && fixture.expected.every((expected) => lines.some((line) => expectedLine(fixture, line) === expected))
      && draft.grounding !== undefined
      && fixture.expected.every((expected) => !expected.via || draft.grounding!.citations.some((citation) =>
        expectedLine(fixture, citation) === expected && citation.ids.length > 0
        && citation.ids.every((id) => id.startsWith(`${expected.via}:`)),
      )),
    noFalseNegative: draft.grounding !== undefined && !warnings.some(({ reason }) => UNVERIFIED_CLAIM_REASONS.has(reason)),
    unknownsUnmentioned: lines.every(({ sentence }) => unknown.every((name) => !foldText(sentence).includes(name))),
  };
  return { checks, pass: Object.values(checks).every(Boolean) };
}

function stubModel(fixture: CrossKnowledgeDraftFixture, seen: { block?: GraphBlock }): DraftDependencies["request"] {
  return async (schema, blocks, name) => {
    const prompt = blocks.flatMap((block) => block.type === "text" ? [block.text] : []);
    if (name === "draft_application") {
      const text = prompt.find((part) => part.startsWith(GRAPH_BLOCK));
      seen.block = text ? JSON.parse(text.slice(text.lastIndexOf("\n") + 1)) as GraphBlock : undefined;
      // The model frames transferable experience only when the graph told it which experience transfers.
      return schema.parse(seen.block?.crossKnowledge.length ? fixture.framed : fixture.baseline);
    }
    if (name !== "review_application_grounding") throw new Error(`Unexpected draft request: ${name}`);
    const { sentences, sources } = JSON.parse(prompt[0]!.slice(prompt[0]!.indexOf("\n") + 1)) as {
      sentences: ReturnType<typeof reviewSentences>;
      sources: Record<string, string>;
    };
    return schema.parse({ assessments: sentences.map((line, index) => {
      const expected = expectedLine(fixture, line);
      const quote = expected?.quote;
      const id = quote && Object.keys(sources).find((key) => key.startsWith(`${expected.via}:`) && sources[key]!.includes(quote));
      if (id && quote) return { index, status: "supported", sources: [{ id, quote }] };
      return { index, status: expected && !quote ? "no-claim" : "unsupported", sources: [] };
    }) });
  };
}

async function runDraftFixture(fixture: CrossKnowledgeDraftFixture) {
  const generate = async (withGraph: boolean) => {
    const seen: { block?: GraphBlock } = {};
    const draft = await generateDraft(
      { title: fixture.title, description: fixture.description, sourceId: "synthetic", externalId: fixture.id,
        url: `https://example.invalid/${fixture.id}` },
      { name: "Robin Vale", roles: [], skills: [], timezone: "UTC" },
      { email: "robin@example.invalid" },
      { kind: "claude-code-harness" },
      "form-fields", null, undefined, {}, [], [],
      { listContent: () => [], request: stubModel(fixture, seen), careerGraph: () => (withGraph ? fixture.graph : []) },
    );
    return scoreDraft(fixture, draft, seen.block);
  };
  const framed = await generate(true);
  const baseline = await generate(false);
  // The baseline must fail for the bare negative itself, not for an incidental reason.
  const regression = !baseline.pass && !baseline.checks.noFalseNegative;
  return { id: fixture.id, kind: "draft" as const, checks: { ...framed.checks, regression }, pass: framed.pass && regression };
}

function runEngineFixture(fixture: CrossKnowledgeEngineFixture) {
  const resolve = (withGraph: boolean) => resolveAnswers([fixture.question], {
    profile: {},
    recall: () => fixture.saved,
    ...(withGraph ? { careerGraph: () => fixture.graph } : {}),
  });
  const outcome = (resolution: ReturnType<typeof resolveAnswers>) =>
    resolution.unanswered.length ? "needs-answer" : resolution.resolved[0]?.value ?? "needs-answer";
  const got = outcome(resolve(true));
  // A guarded saved negative must be one recall alone would have sent: the regression the guard catches.
  const guarded = got === "needs-answer" && fixture.saved.length > 0;
  const checks = {
    expected: got === fixture.expected,
    regression: !guarded || outcome(resolve(false)) === fixture.saved[0]!.answer,
  };
  return { id: fixture.id, kind: "engine" as const, checks, pass: Object.values(checks).every(Boolean) };
}

export async function runCrossKnowledgeEvals() {
  const results = [...await Promise.all(draftFixtures.map(runDraftFixture)), ...engineFixtures.map(runEngineFixture)];
  return { results, passed: results.filter(({ pass }) => pass).length };
}

export type CrossKnowledgeEvalReport = Awaited<ReturnType<typeof runCrossKnowledgeEvals>>;
