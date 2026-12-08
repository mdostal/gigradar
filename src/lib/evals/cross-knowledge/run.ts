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
import { answerNeeded, applyKnowledgeFromConfig } from "../../apply/apply-loop.js";
import { openIsolatedDb } from "../../store/db.js";
import { addCareerEvidence, linkCareerNodes, upsertCareerNode } from "../../store/career-graph.js";
import { listNeedsAnswer, raiseNeedsAnswer } from "../../store/index.js";
import type { Config } from "../../types.js";
import {
  draftFixtures, engineFixtures, roundTripFixtures,
  type CrossKnowledgeDraftFixture, type CrossKnowledgeEngineFixture, type CrossKnowledgeRoundTripFixture,
} from "./fixtures.js";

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

/**
 * needs-answer -> the owner answers -> the same question resolves from the
 * saved answer, and the requirement keeps its status. Runs the real store,
 * graph write-back and engine on an in-memory database of its own.
 */
function runRoundTripFixture(fixture: CrossKnowledgeRoundTripFixture) {
  const db = openIsolatedDb();
  try {
    const node = (name: string) => upsertCareerNode({ kind: "skill", name }, { db });
    for (const skill of fixture.seed.skills) {
      addCareerEvidence({ nodeId: node(skill).id }, { sourceKind: "document", source: "resume.pdf", passage: `Built production systems with ${skill}.` }, { db });
    }
    for (const edge of fixture.seed.edges) {
      linkCareerNodes({ fromId: node(edge.from).id, toId: node(edge.to).id, relation: "cross_knowledge", rationale: edge.rationale }, { db });
    }
    const knowledge = () => applyKnowledgeFromConfig({} as Config, { db });
    const status = () => knowledge().careerGraph?.(fixture.question.label).map((view) => view.status) ?? [];
    const before = status();
    const first = resolveAnswers([fixture.question], knowledge());
    const asked = first.unanswered.length === 1;
    const item = raiseNeedsAnswer(
      { question: fixture.question.label, kind: fixture.question.kind, options: fixture.question.options ?? null, gigKey: "synthetic:round-trip", platform: "greenhouse" },
      { db },
    ).item;
    const done = answerNeeded(item.id, { answer: fixture.answer }, { db });
    const second = resolveAnswers([fixture.question], knowledge());
    const checks = {
      askedFirst: asked,
      writtenBack: (done.careerGraph.written?.length ?? 0) > 0
        && (fixture.written
          ? sameSet(done.careerGraph.written!.map(({ name, stance }) => `${name}:${stance}`), Object.entries(fixture.written).map(([name, stance]) => `${name}:${stance}`))
          : done.careerGraph.written!.every(({ stance }) => stance === "denies")),
      resolvedFromSaved: second.unanswered.length === 0
        && second.resolved[0]?.value === done.saved.answer && second.resolved[0]?.source === `answer:${done.saved.topic}`,
      statusUnchanged: before.length > 0 && before.every((s) => s === fixture.status) && sameSet(status(), before),
      askedOnce: listNeedsAnswer({ status: "open" }, { db }).length === 0,
    };
    return { id: fixture.id, kind: "round-trip" as const, checks, pass: Object.values(checks).every(Boolean) };
  } finally {
    db.close();
  }
}

export async function runCrossKnowledgeEvals() {
  const results = [
    ...await Promise.all(draftFixtures.map(runDraftFixture)),
    ...engineFixtures.map(runEngineFixture),
    ...roundTripFixtures.map(runRoundTripFixture),
  ];
  return { results, passed: results.filter(({ pass }) => pass).length };
}

export type CrossKnowledgeEvalReport = Awaited<ReturnType<typeof runCrossKnowledgeEvals>>;
