// PANT-3920 (#722): steps a posting asks for besides the form ("run this
// command before applying", "put the word X in your cover letter"). They are
// found when the posting is read and must be marked done by the owner before
// the step that submits.
//
// The posting is third-party text. A step found here is SHOWN, quoted, to the
// owner; nothing in it is executed or followed by the agent.

export type ExtraStepKind = "command" | "keyword" | "email" | "task" | "link";

export interface ExtraStep {
  /** Stable within one posting: `extra-<n>`. */
  id: string;
  kind: ExtraStepKind;
  /** The posting's own sentence, whitespace collapsed, at most 300 characters. Untrusted text. */
  quote: string;
}

const MAX_QUOTE = 300;

// Each rule needs a directive word, so a sentence that only mentions a
// command ("our team writes command-line tools") is not a step.
const RULES: { kind: ExtraStepKind; test: RegExp }[] = [
  { kind: "command", test: /\b(run|execute|paste)\b[^.]{0,60}\b(command|script|snippet|curl|in (your|a|the) terminal)\b/i },
  { kind: "command", test: /\b(run|execute)\b\s+`[^`]+`/i },
  {
    kind: "keyword",
    test: /\b(include|mention|use|put|add|start|begin|write)\b[^.]{0,80}\b(word|phrase|keyword|code word|emoji|subject line)\b/i,
  },
  { kind: "email", test: /\b(send|email|e-mail)\b[^.]{0,60}\b(to|at)\b[^.]{0,40}@/i },
  {
    kind: "task",
    test: /\b(complete|finish|take|answer|solve|record|fill out)\b[^.]{0,60}\b(quiz|survey|exercise|challenge|questionnaire|assessment|video|loom|puzzle|form below)\b[^.]{0,80}\b(before|prior to|in order to|to be considered|first)\b/i,
  },
  {
    kind: "task",
    test: /\b(before|prior to)\b\s+(applying|you apply|submitting|you submit)\b/i,
  },
  { kind: "link", test: /\b(visit|go to|open|sign up at|register at)\b[^.]{0,40}https?:\/\/\S+[^.]{0,60}\b(before|first|to apply|to be considered)\b/i },
];

function sentences(text: string): string[] {
  const flat = text.replace(/\r/g, "").replace(/[ \t]+/g, " ");
  const parts: string[] = [];
  for (const line of flat.split(/\n+/)) {
    // Split on sentence ends, but keep a backtick command intact.
    const pieces = line.split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/);
    for (const piece of pieces) {
      const trimmed = piece.trim().replace(/^[-*•\d.)\s]+/, "").trim();
      if (trimmed) parts.push(trimmed);
    }
  }
  return parts;
}

/**
 * The extra steps a posting asks for, in the posting's order. A sentence
 * matches at most once; the first rule that matches decides its kind.
 */
export function findExtraSteps(postingText: string | undefined | null): ExtraStep[] {
  if (!postingText?.trim()) return [];
  const steps: ExtraStep[] = [];
  const seen = new Set<string>();
  for (const sentence of sentences(postingText)) {
    const rule = RULES.find(r => r.test.test(sentence));
    if (!rule) continue;
    const quote = sentence.length > MAX_QUOTE ? `${sentence.slice(0, MAX_QUOTE - 1)}…` : sentence;
    const key = quote.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    steps.push({ id: `extra-${steps.length + 1}`, kind: rule.kind, quote });
  }
  return steps;
}
