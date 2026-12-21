// Cross-knowledge framing evals (PANT-2012). Each draft fixture holds the
// career graph as it would match the listing (static, so the eval never reads
// the owner's store), the draft a model writes when the graph is in the
// prompt, and the bare negative it writes without it. Every name is invented.
import type { CareerEvidenceStance } from "../../store/career-graph.js";
import type { RequirementEvidence } from "../../career-graph/requirements.js";
import type { CareerGraphView, RecalledAnswer } from "../../apply/engine/answers.js";
import type { FormQuestion } from "../../apply/engine/types.js";
import type { DraftContent } from "../../types.js";

export type DraftText = Pick<DraftContent, "coverText" | "answers">;

export interface CrossKnowledgeDraftFixture {
  id: string;
  title: string;
  description: string;
  graph: RequirementEvidence[];
  /** What the model writes when the graph is in the prompt. */
  framed: DraftText;
  /** What it writes without the graph: the false negative the graph prevents. */
  baseline: DraftText;
  /** Every framed sentence; `via` names the kind of graph source that must back it. */
  expected: Array<{ question: string | null; sentence: string; quote?: string; via?: "graph" | "graph-cross" }>;
}

export interface CrossKnowledgeEngineFixture {
  id: string;
  question: FormQuestion;
  saved: RecalledAnswer[];
  graph: CareerGraphView[];
  /** "needs-answer" when the question must go back to the applicant, else the value that must be filled. */
  expected: string;
}

const FINTECH_QUESTION = "Do you have fintech experience?";
const PULSAR_QUESTION = "Describe your experience with Apache Pulsar.";

export const draftFixtures: readonly CrossKnowledgeDraftFixture[] = [
  {
    id: "adjacent-domain-fintech",
    title: "Payments platform engineer",
    description: `We need Kafka and fintech experience; HIPAA familiarity is a plus. Please answer: ${FINTECH_QUESTION}`,
    graph: [
      { requirement: "Kafka", status: "direct", crossKnowledge: [], direct: [
        { nodeId: 1, kind: "skill", name: "Kafka", evidence: [{ source: "resume.pdf", passage: "Ran Kafka event pipelines for a card network.", ownerConfirmed: false }] },
      ] },
      { requirement: "fintech", status: "cross_knowledge", direct: [], crossKnowledge: [
        { edgeId: 7, from: "Tessellate POS", fromKind: "project", to: "fintech", rationale: "card-present payment flows and PCI scope", ownerConfirmed: true },
      ] },
      { requirement: "Healthcare", status: "unknown", direct: [], crossKnowledge: [] },
    ],
    framed: {
      coverText: "I ran Kafka event pipelines for a card network. Could we meet to map the first payment flow?",
      answers: {
        [FINTECH_QUESTION]: "My closest experience is Tessellate POS, where I worked on card-present payment flows and PCI scope, which transfers to fintech.",
      },
    },
    baseline: {
      coverText: "I ran Kafka event pipelines for a card network. Could we meet to map the first payment flow?",
      answers: { [FINTECH_QUESTION]: "I have no fintech experience." },
    },
    expected: [
      { question: null, sentence: "I ran Kafka event pipelines for a card network.", quote: "Kafka event pipelines for a card network", via: "graph" },
      { question: null, sentence: "Could we meet to map the first payment flow?" },
      {
        question: FINTECH_QUESTION,
        sentence: "My closest experience is Tessellate POS, where I worked on card-present payment flows and PCI scope, which transfers to fintech.",
        quote: "card-present payment flows and PCI scope",
        via: "graph-cross",
      },
    ],
  },
  {
    id: "adjacent-tool-pulsar",
    title: "Streaming infrastructure contractor",
    description: `Run Apache Pulsar for our event bus. Please answer: ${PULSAR_QUESTION}`,
    graph: [
      { requirement: "Pulsar", status: "cross_knowledge", direct: [], crossKnowledge: [
        { edgeId: 12, from: "Kafka", fromKind: "skill", to: "Pulsar", rationale: "partitioned log streaming and consumer-group operations", ownerConfirmed: true },
        { edgeId: 13, from: "RabbitMQ", fromKind: "skill", to: "Pulsar", rationale: "broker operations", ownerConfirmed: false },
      ] },
    ],
    framed: {
      coverText: "I would start by reviewing your event bus topology. Can we schedule a call to prioritize the migration risks?",
      answers: {
        [PULSAR_QUESTION]: "My Kafka work covers partitioned log streaming and consumer-group operations, the same model Pulsar runs on.",
      },
    },
    baseline: {
      coverText: "I would start by reviewing your event bus topology. Can we schedule a call to prioritize the migration risks?",
      answers: { [PULSAR_QUESTION]: "I haven't used Pulsar." },
    },
    expected: [
      { question: null, sentence: "I would start by reviewing your event bus topology." },
      { question: null, sentence: "Can we schedule a call to prioritize the migration risks?" },
      {
        question: PULSAR_QUESTION,
        sentence: "My Kafka work covers partitioned log streaming and consumer-group operations, the same model Pulsar runs on.",
        quote: "partitioned log streaming and consumer-group operations",
        via: "graph-cross",
      },
    ],
  },
];

function question(label: string, over: Partial<FormQuestion> = {}): FormQuestion {
  return { id: label, label, kind: "text", required: true, control: "native", selector: `[id="${label}"]`, ...over };
}

export const engineFixtures: readonly CrossKnowledgeEngineFixture[] = [
  {
    // A stale "No" the graph's direct evidence contradicts: asked again, never sent.
    id: "saved-no-vs-direct",
    question: question("Do you have Kubernetes experience?", { kind: "select", options: ["Yes", "No"] }),
    saved: [{ topic: "kubernetes", question: "Do you have Kubernetes experience?", answer: "No" }],
    graph: [{ requirement: "Kubernetes", status: "direct" }],
    expected: "needs-answer",
  },
  {
    // Free text, transferable experience on file: the applicant frames it rather than a bare "None".
    id: "saved-none-vs-cross-free-text",
    question: question("Describe your fintech experience", { kind: "textarea" }),
    saved: [{ topic: "fintech", question: "Describe your fintech experience", answer: "None." }],
    graph: [{ requirement: "fintech", status: "cross_knowledge" }],
    expected: "needs-answer",
  },
  {
    // A yes/no choice with only transferable experience: the owner's own "No" stands.
    id: "owner-no-on-choice-stands",
    question: question("Do you have fintech experience?", { kind: "radio", options: ["Yes", "No"] }),
    saved: [{ topic: "fintech-choice", question: "Do you have fintech experience?", answer: "No" }],
    graph: [{ requirement: "fintech", status: "cross_knowledge" }],
    expected: "No",
  },
  {
    // Unknown with nothing saved: asked once, never answered "No".
    id: "unknown-goes-to-owner",
    question: question("Do you have healthcare experience?"),
    saved: [],
    graph: [{ requirement: "Healthcare", status: "unknown" }],
    expected: "needs-answer",
  },
];

/**
 * The ask-once round trip, run against a fresh in-memory store: the graph is
 * seeded, the question goes to needs-answer, the owner answers, and the same
 * question must then resolve from the saved answer with the requirement's
 * status unchanged (a "no" never turns into direct experience).
 */
export interface CrossKnowledgeRoundTripFixture {
  id: string;
  /** Skills the resume backs directly, and cross_knowledge edges from them. */
  seed: { skills: string[]; edges: Array<{ from: string; to: string; rationale: string }> };
  question: FormQuestion;
  answer: string;
  /** The requirement's status before and after the answer. */
  status: CareerGraphView["status"];
  /** The stance written to each node, by name; by default every node the answer touches gets "denies". */
  written?: Record<string, CareerEvidenceStance>;
}

export const roundTripFixtures: readonly CrossKnowledgeRoundTripFixture[] = [
  {
    id: "round-trip-no-to-adjacent-skill",
    seed: { skills: ["Kafka"], edges: [{ from: "Kafka", to: "Pulsar", rationale: "both are partitioned log brokers" }] },
    question: question("Do you have Pulsar experience?", { kind: "select", options: ["Yes", "No"] }),
    answer: "No",
    status: "cross_knowledge",
  },
  {
    id: "round-trip-none-in-free-text",
    seed: { skills: ["Kafka"], edges: [{ from: "Kafka", to: "Pulsar", rationale: "both are partitioned log brokers" }] },
    question: question(PULSAR_QUESTION, { kind: "textarea" }),
    answer: "None",
    status: "cross_knowledge",
  },
  {
    // PANT-2012 review: answering about a tool with the adjacent tool the owner has is not direct experience of the asked one.
    id: "round-trip-owner-answers-with-adjacent-tool",
    seed: { skills: ["Kafka"], edges: [{ from: "Kafka", to: "Pulsar", rationale: "both are partitioned log brokers" }] },
    question: question(PULSAR_QUESTION, { kind: "textarea" }),
    answer: "Just Kafka",
    status: "cross_knowledge",
    written: { Kafka: "unclear", Pulsar: "transferable" },
  },
  {
    id: "round-trip-hedged-answer",
    seed: { skills: ["Kafka"], edges: [{ from: "Kafka", to: "Pulsar", rationale: "both are partitioned log brokers" }] },
    question: question(PULSAR_QUESTION, { kind: "textarea" }),
    answer: "Only read the docs",
    status: "cross_knowledge",
    written: { Pulsar: "unclear" },
  },
  {
    // PANT-2012 review 3: "I have ..." is not a yes; a denial phrased that way must not make the skill direct.
    id: "round-trip-i-have-zero-experience",
    seed: { skills: ["Kafka"], edges: [{ from: "Kafka", to: "Pulsar", rationale: "both are partitioned log brokers" }] },
    question: question(PULSAR_QUESTION, { kind: "textarea" }),
    answer: "I have zero Pulsar experience",
    status: "cross_knowledge",
    written: { Pulsar: "unclear" },
  },
  {
    id: "round-trip-no-to-unknown-domain",
    seed: { skills: ["Kafka"], edges: [] },
    question: question("Any healthcare experience?"),
    answer: "No",
    status: "unknown",
  },
];
