// Answer resolution for the apply engine (PANT-1839): which form questions
// can be answered from what the applicant has already said, and with what
// exact value. Pure: no store, no network, no LLM.
//
// The rules are the lessons of a real night of 200+ applications:
// - an answer that is not in the profile, answer memory or the resume set is
//   NOT known. Nothing is guessed and nothing is composed.
// - recall is strict. A saved answer is used only when its own question IS
//   this question; one answer is never carried over to a neighbouring
//   question (work authorisation is not a citizenship answer).
// - choices are made by option TEXT, never by position.
// - a value that does not fit the field (not an option, over the length
//   limit, not numeric) leaves the field unanswered instead of bending the
//   fact.
// - consents are answered only from a saved answer to that exact text, and
//   legal commitments are never given automatically.
import type { ConsentRecord, FormQuestion, ResolvedAnswer } from "./types.js";

export interface RecalledAnswer {
  topic: string;
  question: string;
  answer: string;
}

export interface KnownFile {
  id: string;
  /** Opaque reference the actuator resolves (a local path for Playwright). */
  fileRef: string;
}

export interface ApplyKnowledge {
  /** Profile facts by key, e.g. firstName, lastName, fullName, email, phone, linkedin, website, location. */
  profile: Record<string, string>;
  /**
   * Answer-memory search: candidates for `question`, not a verdict.
   * resolveAnswers() decides whether a candidate really is the question.
   */
  recall(question: string): RecalledAnswer[];
  resumes?: { resume?: KnownFile; coverLetter?: KnownFile };
}

export interface AnswerResolution {
  resolved: ResolvedAnswer[];
  /** Every question left without an answer. Required ones block the run; optional ones are left empty. */
  unanswered: FormQuestion[];
  consents: ConsentRecord[];
}

/** Lowercase, punctuation and whitespace collapsed. "E-mail *" and "e mail" are the same text. */
export function normalizeText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Filler words only. Negations and qualifiers ("not", "other", "future") are
// deliberately absent: they change what a question asks.
const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "do", "does", "for", "have", "how", "i", "in", "is", "it", "my", "of",
  "on", "or", "our", "please", "that", "the", "this", "to", "us", "we", "what", "which", "will", "with", "you", "your",
]);

const QUALIFIER_TOKENS = new Set([
  "not", "no", "never", "none", "without", "except", "excluding", "other", "than", "non", "ever", "previously", "former",
  "formerly", "future", "currently", "current", "only", "unless",
]);

function tokens(s: string): Set<string> {
  return new Set(
    normalizeText(s)
      .split(" ")
      .filter((t) => t !== "" && !STOP_WORDS.has(t)),
  );
}

/** Label aliases for the standard identity questions, each with the profile keys that may hold the fact. */
const PROFILE_ALIASES: Array<{ keys: string[]; labels: string[] }> = [
  { keys: ["firstName"], labels: ["first name", "given name", "legal first name"] },
  { keys: ["lastName"], labels: ["last name", "surname", "family name", "legal last name"] },
  { keys: ["fullName", "name"], labels: ["name", "full name", "your name", "your full name", "legal name", "full legal name"] },
  { keys: ["email"], labels: ["email", "e mail", "email address", "e mail address", "your email", "your email address"] },
  {
    keys: ["phone"],
    labels: ["phone", "phone number", "mobile", "mobile number", "mobile phone", "mobile phone number", "telephone", "cell phone", "your phone number"],
  },
  {
    keys: ["linkedin", "linkedInUrl", "linkedinUrl"],
    labels: ["linkedin", "linkedin profile", "linkedin url", "linkedin profile url", "your linkedin profile"],
  },
  {
    keys: ["website", "portfolio"],
    labels: ["website", "personal website", "website url", "portfolio", "portfolio url", "website or portfolio", "portfolio or website"],
  },
  { keys: ["location", "city"], labels: ["location", "city", "location city", "current location", "your location"] },
];

function profileLabel(label: string): string {
  return normalizeText(label.replace(/\(\s*optional\s*\)/gi, " "));
}

/** The profile fact for an identity question, matched on the whole label (never a substring). */
function profileFact(label: string, profile: Record<string, string>): { key: string; fact: string } | undefined {
  const wanted = profileLabel(label);
  if (wanted === "") return undefined;
  for (const alias of PROFILE_ALIASES) {
    if (!alias.labels.includes(wanted)) continue;
    for (const key of alias.keys) {
      const fact = profile[key];
      if (fact !== undefined && fact.trim() !== "") return { key, fact };
    }
    return undefined;
  }
  // A profile key that spells the label itself ("pronouns", "preferredName" -> "preferred name").
  for (const [key, fact] of Object.entries(profile)) {
    if (fact.trim() !== "" && normalizeText(key.replace(/([a-z0-9])([A-Z])/g, "$1 $2")) === wanted) return { key, fact };
  }
  return undefined;
}

const LEGAL_COMMITMENT =
  /\b(signature|e-?sign(ature)?|sign (here|below)|type your (full |legal |full legal )?name|typed name|non-?disclosure|nda|non-?compete|arbitration|legally binding)\b/i;

/** A typed-name signature, NDA, non-compete or arbitration agreement: a person gives these, never the engine. */
export function isLegalCommitment(label: string): boolean {
  return LEGAL_COMMITMENT.test(label);
}

function sameAnswer(candidates: RecalledAnswer[]): RecalledAnswer | undefined {
  const first = candidates[0];
  if (!first) return undefined;
  // Two saved answers that both claim this question but disagree: not known.
  return candidates.every((c) => c.answer.trim() === first.answer.trim()) ? first : undefined;
}

/**
 * The saved answer that IS this question, or undefined.
 * - exact: the saved question equals the label after normalisation;
 * - by topic (only when `allowTopic`): every meaningful word of the saved
 *   topic is in the label, and the label adds no meaningful word that is in
 *   neither the topic nor the saved question, and no negation/qualifier the
 *   saved question lacks. A near miss returns nothing.
 */
export function matchSavedAnswer(label: string, candidates: RecalledAnswer[], allowTopic: boolean): RecalledAnswer | undefined {
  const wanted = normalizeText(label);
  if (wanted === "") return undefined;
  const exact = candidates.filter((c) => normalizeText(c.question) === wanted);
  if (exact.length > 0) return sameAnswer(exact);
  if (!allowTopic) return undefined;

  const labelTokens = tokens(label);
  const byTopic = candidates.filter((c) => {
    const topicTokens = tokens(c.topic);
    if (topicTokens.size === 0) return false;
    for (const t of topicTokens) if (!labelTokens.has(t)) return false;
    const questionTokens = tokens(c.question);
    for (const t of labelTokens) {
      if (QUALIFIER_TOKENS.has(t) && !questionTokens.has(t)) return false;
      if (!topicTokens.has(t) && !questionTokens.has(t)) return false;
    }
    return true;
  });
  return sameAnswer(byTopic);
}

const YES = new Set(["yes", "y", "true", "checked", "agree", "i agree", "accept", "i accept", "given", "consent", "i consent"]);
const NO = new Set(["no", "n", "false", "unchecked", "decline", "declined", "i decline", "do not agree", "i do not agree", "i do not consent"]);

function yesNo(fact: string): "checked" | "unchecked" | undefined {
  const v = normalizeText(fact);
  if (YES.has(v)) return "checked";
  if (NO.has(v)) return "unchecked";
  return undefined;
}

function optionFor(options: string[], wanted: string): string | undefined {
  const w = wanted.trim().toLowerCase();
  return options.find((o) => o.trim().toLowerCase() === w);
}

/** Shapes `fact` to what `question` accepts, or undefined when it cannot without changing the fact. */
function fitToQuestion(question: FormQuestion, fact: string): { value: string; values?: string[] } | undefined {
  let v = fact.trim();
  if (v === "") return undefined;

  if (question.kind === "checkbox") {
    const state = yesNo(v);
    return state ? { value: state } : undefined;
  }

  if (question.kind === "multiselect") {
    const whole = question.options ? optionFor(question.options, v) : undefined;
    const parts = whole ? [whole] : v.split(/\s*[;\n|]\s*/).filter((p) => p !== "");
    const values: string[] = [];
    for (const part of parts) {
      const option = question.options ? optionFor(question.options, part) : part;
      if (option === undefined) return undefined;
      if (!values.includes(option)) values.push(option);
    }
    return values.length > 0 ? { value: values.join("; "), values } : undefined;
  }

  if (question.format?.digitsOnly || question.kind === "number") {
    // "$185,000" -> "185000"; "$250/hr" -> "250". Two separate numbers ("150-200") is not one answer.
    const groups = v.match(/\d[\d,]*(\.\d+)?/g) ?? [];
    if (groups.length !== 1 || groups[0] === undefined) return undefined;
    v = groups[0].replace(/,/g, "");
    if (question.format?.digitsOnly && !/^\d+$/.test(v)) return undefined;
  }

  if ((question.kind === "select" || question.kind === "radio") && question.options) {
    const option = optionFor(question.options, v);
    if (option === undefined) return undefined;
    v = option;
  }

  if (question.format?.maxLength !== undefined && v.length > question.format.maxLength) return undefined;
  return { value: v };
}

function fileFor(question: FormQuestion, knowledge: ApplyKnowledge): { file: KnownFile; source: string } | undefined {
  const label = normalizeText(question.label);
  if (/\bcover letter\b/.test(label)) {
    const file = knowledge.resumes?.coverLetter;
    return file ? { file, source: `cover-letter:${file.id}` } : undefined;
  }
  if (/\b(resume|cv|curriculum vitae)\b/.test(label)) {
    const file = knowledge.resumes?.resume;
    return file ? { file, source: `resume:${file.id}` } : undefined;
  }
  return undefined;
}

export function resolveAnswers(questions: FormQuestion[], knowledge: ApplyKnowledge): AnswerResolution {
  const resolved: ResolvedAnswer[] = [];
  const unanswered: FormQuestion[] = [];
  const consents: ConsentRecord[] = [];

  for (const question of questions) {
    if (isLegalCommitment(question.label)) {
      unanswered.push(question);
      continue;
    }

    if (question.kind === "file") {
      const hit = fileFor(question, knowledge);
      if (hit) resolved.push({ question, value: hit.file.fileRef, source: hit.source });
      else unanswered.push(question);
      continue;
    }

    if (question.kind === "consent") {
      const saved = matchSavedAnswer(question.label, knowledge.recall(question.label), false);
      const state = saved ? yesNo(saved.answer) : undefined;
      if (!saved || !state) {
        unanswered.push(question);
        continue;
      }
      const source = `answer:${saved.topic}`;
      resolved.push({ question, value: state, source });
      consents.push({ questionId: question.id, text: question.label, decision: state === "checked" ? "given" : "declined", source });
      continue;
    }

    let fact: string | undefined;
    let source: string | undefined;
    const profileHit = question.kind === "textarea" ? undefined : profileFact(question.label, knowledge.profile);
    if (profileHit) {
      fact = profileHit.fact;
      source = `profile:${profileHit.key}`;
    } else {
      // Long free text is answered only from an exact saved answer, never from a topic.
      const saved = matchSavedAnswer(question.label, knowledge.recall(question.label), question.kind !== "textarea");
      if (saved) {
        fact = saved.answer;
        source = `answer:${saved.topic}`;
      }
    }

    const fitted = fact !== undefined ? fitToQuestion(question, fact) : undefined;
    if (fitted && source) resolved.push({ question, ...fitted, source });
    else unanswered.push(question);
  }

  return { resolved, unanswered, consents };
}
