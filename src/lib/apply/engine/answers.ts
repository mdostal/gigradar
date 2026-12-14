// Answer resolution for the apply engine (PANT-1839): which form questions
// can be answered from what the applicant has already said, and with what
// exact value. Pure: no store, no network, no LLM.
//
// The rules are the lessons of a real night of 200+ applications:
// - an answer that is not in the profile, answer memory or the resume set is
//   NOT known. Nothing is guessed and nothing is composed.
// - recall is strict. A saved answer is used only when its own question IS
//   this question; one answer is never carried over to a neighbouring
//   question (work authorisation is not a citizenship answer, and an answer
//   about C++ is not an answer about C#).
// - choices are made by option TEXT, never by position.
// - a value that does not fit the field (not an option, over the length
//   limit, not numeric) leaves the field unanswered instead of bending the
//   fact.
// - consents are answered only from a saved answer to that exact text, and
//   legal commitments are never given automatically.
// - a saved bare "no" to an experience question is not used when the career
//   knowledge graph says otherwise (PANT-2012): against direct experience it
//   is a contradiction, and in free text against transferable experience it
//   is a disqualifying negative the applicant can frame better. Either way
//   the question goes back to the applicant.
import { isSelfDisqualifyingNegativeClaim } from "../../content/review.js";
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
  rateAsks?: { hourly?: number; annual?: number };
  resumes?: { resume?: KnownFile; coverLetter?: KnownFile };
  /**
   * The career knowledge graph's view of the requirements a question names
   * (PANT-2012). Never an answer: it only stops a saved negative the graph
   * contradicts.
   */
  careerGraph?(question: string): CareerGraphView[];
}

export interface CareerGraphView {
  requirement: string;
  status: "direct" | "cross_knowledge" | "unknown";
  /** Topics of the owner's own answers already written back to this requirement (asked once: they settle it). */
  ownerAnswers?: string[];
}

export interface AnswerResolution {
  resolved: ResolvedAnswer[];
  /** Every question left without an answer. Required ones block the run; optional ones are left empty. */
  unanswered: FormQuestion[];
  consents: ConsentRecord[];
}

// A word, keeping the symbols that change what it names: "c++", "c#", "5+",
// ".net", and the comparison signs. Other punctuation separates words.
// Letters, marks and digits of every script count: two labels that differ
// only in non-Latin text are different questions.
const TOKEN = /(?<![\p{L}\p{N}])\.[a-z][a-z0-9]*|[\p{L}\p{M}\p{N}]+[+#]+|[\p{L}\p{M}\p{N}]+|[<>]=?|\+/gu;

function allTokens(s: string): string[] {
  return s.toLowerCase().match(TOKEN) ?? [];
}

/**
 * Lowercase, with punctuation and whitespace collapsed, but meaning-bearing
 * symbols kept: "E-mail *" and "e mail" are the same text; "C++", "C#" and
 * "C" are three different ones.
 */
export function normalizeText(s: string): string {
  return allTokens(s).join(" ");
}

// Filler words only. Anything that can change what a question asks stays a
// meaningful word: negations and qualifiers ("not", "other", "future"),
// tense ("will", "have", "did"), and "and"/"or".
const STOP_WORDS = new Set([
  "a", "an", "are", "at", "be", "do", "does", "for", "i", "in", "is", "it", "my", "of", "on", "our", "please", "that", "the",
  "this", "to", "us", "we", "you", "your",
]);

function tokens(s: string): Set<string> {
  return new Set(allTokens(s).filter((t) => !STOP_WORDS.has(t)));
}

/**
 * Label aliases for the standard identity questions, each with the profile
 * keys that may hold the fact, most specific first. A key that spells the
 * label itself always wins over an alias (see profileFact()).
 */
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
  { keys: ["portfolio", "website"], labels: ["portfolio", "portfolio url", "portfolio link", "portfolio or website"] },
  { keys: ["website", "portfolio"], labels: ["website", "personal website", "website url", "website or portfolio"] },
  // A city question is answered only by a city: a location may hold a region or country too.
  { keys: ["city"], labels: ["city", "current city"] },
  { keys: ["location", "city"], labels: ["location", "location city", "current location", "your location"] },
];

function profileLabel(label: string): string {
  return normalizeText(label.replace(/\(\s*optional\s*\)/gi, " "));
}

/** The profile fact for an identity question, matched on the whole label (never a substring). */
function profileFact(label: string, profile: Record<string, string>): { key: string; fact: string } | undefined {
  const wanted = profileLabel(label);
  if (wanted === "") return undefined;
  // A profile key that spells the label itself ("city", "pronouns", "preferredName" -> "preferred name") comes first.
  for (const [key, fact] of Object.entries(profile)) {
    if (fact.trim() !== "" && normalizeText(key.replace(/([a-z0-9])([A-Z])/g, "$1 $2")) === wanted) return { key, fact };
  }
  for (const alias of PROFILE_ALIASES) {
    if (!alias.labels.includes(wanted)) continue;
    for (const key of alias.keys) {
      const fact = profile[key];
      if (fact !== undefined && fact.trim() !== "") return { key, fact };
    }
    return undefined;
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

const DIRECTIONAL_TOKENS = new Set([
  "from",
  "into",
  "onto",
  "over",
  "under",
  "above",
  "below",
  "before",
  "after",
  "until",
  "since",
  "than",
  "instead",
  "rather",
  "except",
  "excluding",
  "without",
  "versus",
  "vs",
  "between",
]);

function directionalSequence(s: string): string[] {
  return allTokens(s).filter((t) => t === "to" || !STOP_WORDS.has(t));
}

function preservesDirectionalOrder(label: string, savedQuestion: string): boolean {
  const a = directionalSequence(label);
  const b = directionalSequence(savedQuestion);
  const hasDirectional =
    a.some((t) => DIRECTIONAL_TOKENS.has(t)) ||
    b.some((t) => DIRECTIONAL_TOKENS.has(t)) ||
    (a.includes("to") && b.includes("to") && (a.includes("from") || b.includes("from")));
  if (!hasDirectional) return true;
  const inA = new Set(a);
  const inB = new Set(b);
  const sharedA = a.filter((t) => inB.has(t));
  const sharedB = b.filter((t) => inA.has(t));
  if (sharedA.length !== sharedB.length) return false;
  return sharedA.every((t, i) => t === sharedB[i]);
}

/**
 * The saved answer that IS this question, or undefined.
 * - exact: the saved question equals the label after normalisation;
 * - reworded (only when `allowReworded`): every meaningful word of the saved
 *   topic is in the label, and the label and the saved question have the
 *   same meaningful words. The check runs both ways: a word the label adds,
 *   or a word of the saved question the label drops ("without sponsorship",
 *   "other than a traffic violation", "in the future"), means it is a
 *   different question. Directional/order-sensitive phrases ("from X to Y"
 *   vs "from Y to X", "X over Y" vs "Y over X") must also preserve order.
 *   A near miss returns nothing.
 */
export function matchSavedAnswer(label: string, candidates: RecalledAnswer[], allowReworded: boolean): RecalledAnswer | undefined {
  const wanted = normalizeText(label);
  if (wanted === "") return undefined;
  const exact = candidates.filter((c) => normalizeText(c.question) === wanted);
  if (exact.length > 0) return sameAnswer(exact);
  if (!allowReworded) return undefined;

  const labelTokens = tokens(label);
  const reworded = candidates.filter((c) => {
    const topicTokens = tokens(c.topic);
    if (topicTokens.size === 0) return false;
    for (const t of topicTokens) if (!labelTokens.has(t)) return false;
    const questionTokens = tokens(c.question);
    for (const t of labelTokens) if (!topicTokens.has(t) && !questionTokens.has(t)) return false;
    for (const t of questionTokens) if (!labelTokens.has(t)) return false;
    if (!preservesDirectionalOrder(label, c.question)) return false;
    return true;
  });
  return sameAnswer(reworded);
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

const CURRENCY = "(?:[$\u20ac\u00a3\u00a5]|usd|eur|gbp|cad|aud)";
const PLAIN_NUMBER = new RegExp(`^${CURRENCY}?\\s*(\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.(\\d+))?\\s*(k)?\\s*${CURRENCY}?$`, "i");

/**
 * The digits of an answer that is plainly ONE number: an optional currency
 * symbol or code, thousands separators, and a `k` suffix that is expanded
 * exactly ("$185k" -> "185000"). Anything else is not reformatted, because
 * dropping a unit or half a range changes the fact: "2 weeks", "$250/hr"
 * and "150-200" all return undefined.
 */
function plainNumber(fact: string, digitsOnly: boolean): string | undefined {
  const m = PLAIN_NUMBER.exec(fact.trim());
  if (!m || m[1] === undefined) return undefined;
  let whole = m[1].replace(/,/g, "");
  let fraction = m[2] ?? "";
  if (m[3]) {
    if (fraction.length > 3) return undefined;
    whole += fraction.padEnd(3, "0");
    fraction = "";
  }
  whole = whole.replace(/^0+(?=\d)/, "");
  if (!digitsOnly) return fraction === "" ? whole : `${whole}.${fraction}`;
  return /^0*$/.test(fraction) ? whole : undefined;
}

/** Shapes `fact` to what `question` accepts, or undefined when it cannot without changing the fact. */
function fitToQuestion(question: FormQuestion, fact: string): { value: string; values?: string[] } | undefined {
  let v = fact.trim();
  if (v === "") return undefined;

  if (question.kind === "date" || question.kind === "month") {
    const pattern = question.kind === "date" ? /^\d{4}-\d{2}-\d{2}$/ : /^\d{4}-\d{2}$/;
    if (!pattern.test(v)) return undefined;
    const isoDay = question.kind === "month" ? `${v}-01` : v;
    const date = new Date(`${isoDay}T00:00:00Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== isoDay || isoDay.startsWith("0000")) return undefined;
  }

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
    const unit = question.format?.numericUnit;
    if (unit) {
      // The driver identifies the unit explicitly requested by the question.
      v = v.replace(new RegExp(`\\s+${unit}s?$`, "i"), "");
    }
    const number = plainNumber(v, question.format?.digitsOnly === true);
    if (number === undefined) return undefined;
    v = number;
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

const COMPOUND_RATE_OTHER_TOPICS =
  /\b(?:notice period|start date|availability|available to start|when can you start|earliest start|location|relocat\w*|work authorization|authorized to work|visa|sponsorship|time ?zone|why (?:are you|do you|this role|us|join)|interest(?:ed|s)? (?:you|in)|background|relevant experience|years of experience|portfolio|linkedin|github|referral|cover letter|additional information|anything else|tell us about|briefly describe|walk us through|what excites you|what motivates you)\b/;

function isCompoundRatePrompt(question: FormQuestion, normalizedLabel: string): boolean {
  if (question.kind === "number") return false;
  const raw = question.label;
  if ((raw.match(/\?/g)?.length ?? 0) >= 2) return true;
  if (/[\r\n]/.test(raw) || /(?:^|\s)[1-9][.)]\s/.test(raw)) return true;
  if (COMPOUND_RATE_OTHER_TOPICS.test(normalizedLabel)) return true;
  if (question.kind === "textarea") {
    if (normalizedLabel.length > 120) return true;
    if (/\b(?:explain|describe|elaborate|outline)\b/.test(normalizedLabel)) return true;
    const clauses = raw.split(/[;,]|\band\b/i).map((c) => c.trim()).filter(Boolean);
    if (clauses.length >= 3) return true;
  }
  return false;
}

/** Recognize explicit outbound pay requests on drivers with generic field readers. */
function requestedRateUnit(question: FormQuestion): FormQuestion["rateUnit"] {
  if (question.rateUnit) return question.rateUnit;
  if (!["text", "number", "textarea"].includes(question.kind)) return undefined;
  const label = normalizeText(question.label);
  if (/\b(?:current|previous|past|last|history|earned)\b/.test(label)) return undefined;
  if (isCompoundRatePrompt(question, label)) return undefined;
  if (/\b(?:hourly (?:pay|rate|compensation)|(?:rate|pay) per hour)\b/.test(label)) return "hourly";
  if (/\bsalary\b/.test(label) && /\b(?:desired|expected|expectations?|target|preferred|annual|minimum|lowest)\b/.test(label)) return "annual";
  return undefined;
}

const EXPERIENCE_QUESTION = /\b(?:experience|experienced|worked (?:with|in|on)|familiar|familiarity|proficien\w*|background in|used|exposure|knowledge of|skilled)\b/i;
const BARE_NEGATIVE = /^\s*(?:no|nope|none|never|not yet|not really|0|zero|n\/a|no experience)\s*[.!]?\s*$/i;

/**
 * True when `answer`, saved for `question`, is a negative the career graph
 * contradicts: a "no" to an experience question the graph backs directly,
 * or, in free text, one it backs through transferable experience. A negative
 * the owner gave for this requirement with the graph in view (its `topic` is
 * among the requirement's `ownerAnswers`) is never contradicted: the owner
 * was asked once and that answer stands.
 */
export function graphContradictsNegative(question: FormQuestion, answer: string, knowledge: ApplyKnowledge, topic?: string): boolean {
  if (!knowledge.careerGraph || !EXPERIENCE_QUESTION.test(question.label)) return false;
  if (!BARE_NEGATIVE.test(answer) && !isSelfDisqualifyingNegativeClaim(answer)) return false;
  const views = knowledge.careerGraph(question.label);
  const freeText = question.kind === "text" || question.kind === "textarea";
  if (topic !== undefined && views.some(({ ownerAnswers }) => ownerAnswers?.includes(topic))) return false;
  return views.some(({ status }) => status === "direct" || (freeText && status === "cross_knowledge"));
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

    const rateUnit = question.rateUnit ?? (knowledge.rateAsks && requestedRateUnit(question));
    if (rateUnit) {
      const ask = knowledge.rateAsks?.[rateUnit];
      const fitted = ask !== undefined && Number.isFinite(ask) && ask > 0
        ? fitToQuestion(question, String(ask))
        : undefined;
      if (fitted) resolved.push({ question, ...fitted, source: `config:${rateUnit}Ask` });
      else unanswered.push({ ...question, rateUnit });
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
    const exactLabel = question.exactAnswerLabel;
    if (exactLabel === "") {
      unanswered.push(question);
      continue;
    }
    const lookupLabel = exactLabel ?? question.label;
    const profileHit = exactLabel || question.kind === "textarea" ? undefined : profileFact(lookupLabel, knowledge.profile);
    if (profileHit) {
      fact = profileHit.fact;
      source = `profile:${profileHit.key}`;
    } else {
      // Long free text is answered only from an exact saved answer, never from a reworded one.
      const saved = matchSavedAnswer(lookupLabel, knowledge.recall(lookupLabel), !exactLabel && question.kind !== "textarea");
      if (saved && !graphContradictsNegative(question, saved.answer, knowledge, saved.topic)) {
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
