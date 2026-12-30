import type { Evaluation, Improvement } from "../store/interview-evaluations.js";
import { ROUND_TYPES } from "../store/round-types.js";

// Never try to enumerate secrets. Only emit public concepts and bounded
// fragments of the owner's scored answer. All other prose stays local.
const vocabulary = [
  "Caching", "Cache invalidation", "LRU", "FIFO", "SQL", "Database indexing",
  "Indexes", "Transactions", "Normalization", "Sharding", "Replication", "CAP theorem",
  "Eventual consistency", "Consistency", "Distributed systems", "System design",
  "Concurrency", "Deadlocks", "Race conditions", "Idempotency", "Rate limiting",
  "Load balancing", "Networking", "HTTP", "REST", "GraphQL", "API design",
  "Authentication", "Authorization", "OAuth", "Encryption", "Security",
  "Data structures", "Algorithms", "Time complexity", "Space complexity",
  "Binary search", "Sorting", "Hash tables", "Graphs", "Recursion", "Big O",
  "JavaScript", "TypeScript", "Python", "Java", "Kotlin", "Rust", "React hooks",
  "Docker", "Kubernetes", "CI/CD", "Testing", "Observability", "Microservices",
  "Machine learning", "Deep learning", "Neural networks", "Transformers",
  "Attention", "Vector search", "Embeddings", "RAG", "Retrieval augmented generation",
  "Fine tuning", "Prompt engineering", "LLM evaluation", "AI agents", "Tool calling",
];
const excerpts = ["I don't know", "I'm not sure", "I think", "least recently used",
  "first in first out", "I forgot", "I can't remember", ...vocabulary];

function ownerExcerpt(text: string) {
  for (const phrase of excerpts) {
    const index = text.toLowerCase().indexOf(phrase.toLowerCase());
    if (index < 0 || /[\p{L}\p{N}@._-]/u.test(text[index - 1] ?? "") ||
        /[\p{L}\p{N}@_-]/u.test(text[index + phrase.length] ?? "")) continue;
    const passage = text.slice(index, index + phrase.length);
    if (passage.toLowerCase() === phrase.toLowerCase() && /^[a-zA-Z '/]+$/.test(passage)) return passage;
  }
}

// queuedAt is stamped when the owner offloads, so the preview shown before that omits it.
export function learningPreview(item: Improvement, turn: Evaluation["turns"][number], queuedAt?: string) {
  const topic = vocabulary.find(word => word.toLowerCase() === item.conceptTopic.trim().toLowerCase());
  const subject = topic ?? (item.category === "jargon_gap" ? "Technical terminology" :
    item.category === "depth" ? "Technical depth" : "Technical accuracy");
  const ref = "interview-gap-" + item.id;
  const passage = ownerExcerpt(turn.quote.text);
  const common = { subject, observedAt: item.observedAt, sensitivity: "third_party_stripped" as const };
  const rubric = { accuracy: turn.accuracy, delivery: turn.delivery, framing: turn.framing,
    depth: turn.depth, terminology: turn.terminology };
  const score = item.category === "jargon_gap" ? rubric.terminology :
    item.category === "depth" ? rubric.depth : rubric.accuracy;
  return [
    { ...common, kind: "gap", sourceRef: ref, evidence: [{ ref, ...(passage ? { passage } : {}) }],
      detail: { severity: item.severity, category: item.category,
        roundType: ROUND_TYPES.find(type => type === item.roundType) ?? "other",
        ...(/^\d{4}-\d{2}-\d{2}$/.test(item.interviewedAt ?? "") ? { interviewedAt: item.interviewedAt } : {}),
        ...(queuedAt ? { queuedAt } : {}) } },
    { ...common, kind: "external_result", sourceRef: ref + "-result", evidence: [{ ref }],
      detail: { score, outOf: 10, rubric } },
    ...(!topic || item.interviews < 2 ? [] : [
      { ...common, kind: "demand_signal", sourceRef: ref + "-demand", evidence: [{ ref }],
        detail: { interviews: item.interviews } },
    ]),
  ];
}
