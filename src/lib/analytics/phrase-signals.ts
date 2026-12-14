/**
 * Deterministic phrase & fitment signal analyzer over application text,
 * recorded form answers, confirmation notes, and job descriptions.
 *
 * Pure and side-effect-free: takes plain inputs and returns structured
 * positive/negative signal counts, matched snippets, JD keyword overlap,
 * knockout-answer flags, level-mismatch flags, and freshness/comp alignment.
 */

export type NegativeSignalCategory =
  | "self-disqualifying"
  | "ai-ism"
  | "meta-leak"
  | "knockout-answer"
  | "level-mismatch"
  | "custom-negative";

export type PositiveSignalCategory =
  | "quantified-metric"
  | "shipped-system"
  | "jd-keyword-overlap"
  | "warm-or-direct"
  | "comp-aligned"
  | "fresh-apply"
  | "custom-positive";

export interface SignalMatch {
  category: NegativeSignalCategory | PositiveSignalCategory;
  /** Canonical normalized phrase or rule label used for aggregation & lift ranking. */
  phrase: string;
  count: number;
  snippets: string[];
}

export interface CustomPhraseRule {
  phrase: string;
  category?: string;
}

export interface TargetCompBand {
  minAnnual?: number;
  maxAnnual?: number;
  minHourly?: number;
  maxHourly?: number;
}

export interface PhraseSignalsConfig {
  customNegativePhrases?: (string | CustomPhraseRule)[];
  customPositivePhrases?: (string | CustomPhraseRule)[];
  /** Applicant's home currency for foreign-currency knockout checks. Default "USD". */
  homeCurrency?: string;
  /** Annual compensation below which applying as an executive/CTO/founder to an IC role flags level-mismatch. Default 200_000. */
  lowBandAnnualThreshold?: number;
  /** Hourly rate below which applying as an executive/CTO/founder to an IC role flags level-mismatch. Default 100. */
  lowBandHourlyThreshold?: number;
  /** Maximum hours between posting/first_seen and submission to count as a fresh apply. Default 48. */
  freshApplyHours?: number;
  /** Optional target comp band for `comp-aligned` detection. */
  targetCompBand?: TargetCompBand;
}

export interface PhraseAnalysisInput {
  coverText?: string | null;
  draftText?: string | null;
  answersUsed?: Record<string, string> | string | null;
  confirmationNote?: string | null;
  jobTitle?: string | null;
  jobDescription?: string | null;
  company?: string | null;
  sourceId?: string | null;
  channel?: string | null;
  resumeUsed?: string | null;
  /** Optional applicant seniority/title hint (e.g. from profile roles). */
  applicantRoleHint?: string | null;
  rate?: { min?: number; max?: number; unit: "hour" | "month" | "year" } | null;
  postedAt?: string | null;
  firstSeen?: string | null;
  submittedAt?: string | null;
  isWarmIntro?: boolean;
  isStaffingAgency?: boolean;
}

export interface PhraseSignalSummary {
  negativeMatches: SignalMatch[];
  positiveMatches: SignalMatch[];
  negativeCount: number;
  positiveCount: number;
  negativeByCategory: Record<NegativeSignalCategory, number>;
  positiveByCategory: Record<PositiveSignalCategory, number>;
  jdKeywordOverlapPct: number | null;
  hasKnockoutAnswer: boolean;
  hasLevelMismatch: boolean;
  isStaffingAgency: boolean;
  isWarmOrDirect: boolean;
  isCompAligned: boolean | null;
  isFreshApply: boolean | null;
  hoursSincePosted: number | null;
}

interface PhrasePattern {
  category: NegativeSignalCategory | PositiveSignalCategory;
  phrase: string;
  regex: RegExp;
}

const DEFAULT_LOW_BAND_ANNUAL = 200_000;
const DEFAULT_LOW_BAND_HOURLY = 100;
const DEFAULT_FRESH_APPLY_HOURS = 48;
const DEFAULT_TARGET_COMP: Required<TargetCompBand> = {
  minAnnual: 180_000,
  maxAnnual: 750_000,
  minHourly: 110,
  maxHourly: 450,
};

const NEGATIVE_PHRASE_PATTERNS: readonly PhrasePattern[] = [
  // self-disqualifying
  { category: "self-disqualifying", phrase: "no direct experience", regex: /\bno direct experience\b/gi },
  { category: "self-disqualifying", phrase: "haven't worked with", regex: /\bhaven['’]t worked with\b/gi },
  { category: "self-disqualifying", phrase: "have not worked with", regex: /\bhave not worked with\b/gi },
  { category: "self-disqualifying", phrase: "not my strongest", regex: /\bnot my strongest\b/gi },
  { category: "self-disqualifying", phrase: "unfortunately i don't", regex: /\bunfortunately[, ]+i don['’]t\b/gi },
  { category: "self-disqualifying", phrase: "unfortunately i do not", regex: /\bunfortunately[, ]+i do not\b/gi },
  { category: "self-disqualifying", phrase: "limited experience with", regex: /\blimited experience (?:with|in)\b/gi },
  { category: "self-disqualifying", phrase: "lack direct experience", regex: /\black(?:s|ing)? direct experience\b/gi },
  { category: "self-disqualifying", phrase: "no hands-on experience", regex: /\bno hands[- ]on experience\b/gi },
  { category: "self-disqualifying", phrase: "do not have experience", regex: /\b(?:don['’]t|do not) have (?:direct |much |any )?experience\b/gi },

  // ai-ism
  { category: "ai-ism", phrase: "delve", regex: /\bdelv(?:e|es|ing|ed)\b/gi },
  { category: "ai-ism", phrase: "tapestry", regex: /\btapestry\b/gi },
  { category: "ai-ism", phrase: "testament to", regex: /\btestament to\b/gi },
  { category: "ai-ism", phrase: "thrilled to", regex: /\bthrilled to\b/gi },
  { category: "ai-ism", phrase: "passionate about leveraging", regex: /\bpassionate about leveraging\b/gi },
  { category: "ai-ism", phrase: "synergy", regex: /\bsynerg(?:y|ies|istic)\b/gi },
  { category: "ai-ism", phrase: "ever-evolving landscape", regex: /\bever[- ]evolving landscape\b/gi },
  { category: "ai-ism", phrase: "cutting-edge", regex: /\bcutting[- ]edge\b/gi },
  { category: "ai-ism", phrase: "aligns seamlessly", regex: /\baligns seamlessly\b/gi },
  { category: "ai-ism", phrase: "unique blend of", regex: /\bunique blend of\b/gi },

  // meta-leak
  { category: "meta-leak", phrase: "owner's words", regex: /\bowner['’]s words\b/gi },
  { category: "meta-leak", phrase: "as an ai", regex: /\bas an ai\b/gi },
  { category: "meta-leak", phrase: "i am a bot", regex: /\bi am a bot\b/gi },
  { category: "meta-leak", phrase: "stories.md", regex: /\bstories\.md\b/gi },
  { category: "meta-leak", phrase: "gigradar", regex: /\bgigradar\b/gi },
  { category: "meta-leak", phrase: "[insert", regex: /\[insert\b[^\]]*\]?/gi },
  { category: "meta-leak", phrase: "tbd", regex: /\btbd\b/gi },
  { category: "meta-leak", phrase: "template placeholder", regex: /\{\{[^}]+\}\}|\[(?:company|your|role|client)\s+name\]/gi },
];

const POSITIVE_PHRASE_PATTERNS: readonly PhrasePattern[] = [
  // quantified-metric
  {
    category: "quantified-metric",
    phrase: "throughput-metric",
    regex: /\b\d+(?:,\d{3})*(?:\.\d+)?\s*[kKmMbB]?\s*(?:rps|req\/s|requests\/sec|qps|tps|events\/sec)\b/gi,
  },
  {
    category: "quantified-metric",
    phrase: "latency-metric",
    regex: /\b(?:p9[059]\s*)?(?:under\s+|<\s*)?\d+(?:\.\d+)?\s*ms\b/gi,
  },
  {
    category: "quantified-metric",
    phrase: "uptime-sla",
    regex: /\b99\.\d+%\s*(?:uptime|availability|sla)?\b/gi,
  },
  {
    category: "quantified-metric",
    phrase: "percentage-impact",
    regex: /\b\d+(?:\.\d+)?%\s*(?:reduction|increase|faster|lower|higher|improvement|savings|growth|drop|cut|less|more|accuracy|conversion)?\b/gi,
  },
  {
    category: "quantified-metric",
    phrase: "dollar-scale",
    regex: /\$\d+(?:,\d{3})*(?:\.\d+)?\s*[mMkKbB]\b/gi,
  },
  {
    category: "quantified-metric",
    phrase: "team-size",
    regex: /\b\d+\+?\s*(?:engineers?|developers?|devs|reports?|people|specialists?|architects?)\b/gi,
  },
  {
    category: "quantified-metric",
    phrase: "years-experience",
    regex: /\b\d+\+?\s*years?\b/gi,
  },
  {
    category: "quantified-metric",
    phrase: "multiplier-impact",
    regex: /\b\d+(?:\.\d+)?x\s*(?:faster|throughput|growth|scale|speedup|reduction)?\b/gi,
  },

  // shipped-system
  { category: "shipped-system", phrase: "shipped", regex: /\bshipped\b/gi },
  { category: "shipped-system", phrase: "architected", regex: /\barchitected\b/gi },
  { category: "shipped-system", phrase: "built in production", regex: /\bbuilt(?: [a-z0-9-]+){0,3} in production\b/gi },
  { category: "shipped-system", phrase: "migrated", regex: /\bmigrated\b/gi },
  { category: "shipped-system", phrase: "scaled from", regex: /\bscaled(?:\s+[a-z0-9-]+){0,2}\s+from\b/gi },
  { category: "shipped-system", phrase: "deployed", regex: /\bdeployed\b/gi },
  { category: "shipped-system", phrase: "launched in production", regex: /\blaunched(?:\s+[a-z0-9-]+){0,3}\s+(?:to|in) production\b/gi },
];

const STAFFING_AGENCY_PATTERNS: readonly RegExp[] = [
  /\brobert half\b/i,
  /\bteksystems\b/i,
  /\brandstad\b/i,
  /\bcybercoders\b/i,
  /\bmotion recruitment\b/i,
  /\binsight global\b/i,
  /\bkforce\b/i,
  /\bapex systems\b/i,
  /\bjobot\b/i,
  /\bnigel frank\b/i,
  /\bharnham\b/i,
  /\bhuxley\b/i,
  /\bactalent\b/i,
  /\bkelly services\b/i,
  /\bmanpower\b/i,
  /\badecco\b/i,
  /\bexperis\b/i,
  /\b(?:staffing|recruiting|recruitment|talent solutions|executive search)\s+(?:agency|firm|group|partners|inc|llc)\b/i,
];

const EXEC_HINT_PATTERN = /\b(?:cto|chief technology officer|chief information officer|cio|ceo|founder|co-founder|cofounder|vp of engineering|vice president|svp|evp|fractional cto|head of engineering|executive)\b/i;
const EXEC_OR_LEADERSHIP_ROLE_PATTERN = /\b(?:cto|chief|vp|vice president|director|head of|founder|fractional|principal|architect|advisor|fellow|distinguished)\b/i;
const IC_ROLE_PATTERN = /\b(?:software engineer|backend engineer|frontend engineer|full[- ]?stack engineer|developer|programmer|sde|swe|devops engineer|data engineer|ml engineer|ai engineer|systems engineer|qa engineer)\b/i;

const FOREIGN_CURRENCY_PATTERN = /(?:(?:\b(?:GBP|EUR|CAD|AUD|CHF|INR)\b|\u00a3|\u20ac)\s*\d|\d[\d,]*\s*(?:k\b)?\s*(?:GBP|EUR|CAD|AUD)\b)/gi;

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "you", "your", "our", "will",
  "have", "has", "was", "were", "been", "being", "not", "but", "can", "all", "any", "into",
  "more", "about", "who", "what", "when", "where", "how", "why", "their", "they", "them",
  "its", "also", "such", "than", "then", "there", "these", "those", "very", "just", "over",
  "some", "other", "well", "role", "team", "work", "working", "company", "position", "job",
  "looking", "seeking", "strong", "ability", "skills", "experience", "years", "including",
  "across", "using", "based", "within", "must", "should", "would", "could", "may", "per",
]);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function snippetAround(text: string, index: number, length: number, radius = 36): string {
  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + length + radius);
  const raw = text.slice(start, end).replace(/\s+/g, " ").trim();
  const prefix = start > 0 ? "..." : "";
  const suffix = end < text.length ? "..." : "";
  return `${prefix}${raw}${suffix}`;
}

function collectPatternMatches(text: string, patterns: readonly PhrasePattern[]): SignalMatch[] {
  if (!text) return [];
  const results: SignalMatch[] = [];
  for (const pat of patterns) {
    const regex = new RegExp(pat.regex.source, pat.regex.flags);
    let count = 0;
    const snippets: string[] = [];
    for (const match of text.matchAll(regex)) {
      count += 1;
      if (snippets.length < 3 && match.index !== undefined) {
        snippets.push(snippetAround(text, match.index, match[0].length));
      }
    }
    if (count > 0) {
      results.push({ category: pat.category, phrase: pat.phrase, count, snippets });
    }
  }
  return results;
}

function normalizeCustomRules(
  rules: (string | CustomPhraseRule)[] | undefined,
  defaultCategory: NegativeSignalCategory | PositiveSignalCategory,
): PhrasePattern[] {
  if (!rules || rules.length === 0) return [];
  const out: PhrasePattern[] = [];
  for (const item of rules) {
    const phrase = (typeof item === "string" ? item : item.phrase).trim();
    if (!phrase) continue;
    const category = (typeof item === "string" ? defaultCategory : (item.category as NegativeSignalCategory | PositiveSignalCategory | undefined) ?? defaultCategory);
    out.push({
      category,
      phrase: phrase.toLowerCase(),
      regex: new RegExp(escapeRegex(phrase), "gi"),
    });
  }
  return out;
}

function flattenAnswers(answersUsed: Record<string, string> | string | null | undefined): {
  pairs: Array<[string, string]>;
  rawText: string;
} {
  if (!answersUsed) return { pairs: [], rawText: "" };
  if (typeof answersUsed === "string") {
    const pairs: Array<[string, string]> = [];
    for (const line of answersUsed.split(/\r?\n|;/)) {
      const m = /^([^=:]+?)\s*[=:]\s*(.*)$/.exec(line.trim());
      if (m) pairs.push([m[1]!.trim(), m[2]!.trim()]);
    }
    return { pairs, rawText: answersUsed };
  }
  const pairs = Object.entries(answersUsed).map(([k, v]) => [k, String(v ?? "")] as [string, string]);
  const rawText = pairs.map(([k, v]) => `${k}=${v}`).join("\n");
  return { pairs, rawText };
}

function detectKnockoutAnswers(
  answersUsed: Record<string, string> | string | null | undefined,
  confirmationNote: string | null | undefined,
  jobDescription: string | null | undefined,
  homeCurrency: string,
): SignalMatch[] {
  const matches: SignalMatch[] = [];
  const add = (phrase: string, snippet: string) => {
    const existing = matches.find((m) => m.phrase === phrase);
    if (existing) {
      existing.count += 1;
      if (existing.snippets.length < 3) existing.snippets.push(snippet);
    } else {
      matches.push({ category: "knockout-answer", phrase, count: 1, snippets: [snippet] });
    }
  };

  const { pairs, rawText } = flattenAnswers(answersUsed);
  const combinedNotes = [rawText, confirmationNote ?? ""].filter(Boolean).join("\n");

  for (const [key, rawVal] of pairs) {
    const k = key.toLowerCase();
    const v = rawVal.trim();
    const vl = v.toLowerCase();
    const snippet = `${key}=${v}`.slice(0, 120);

    // Low years answer (=0, =1, =2)
    if (
      /(?:year|yr|experience|how long|how many)/i.test(k) &&
      /^(?:0|1|2|< ?1|0-1|1-2|none|zero|less than 1)(?:\s*(?:years?|yrs?))?$/i.test(vl)
    ) {
      add(`low-years=${vl.replace(/\s+/g, "")}`, snippet);
    }

    const isNo = /^(?:no|false|n\/a|none|not willing|unable|cannot)$/i.test(vl);
    if (isNo && /relocat/i.test(k)) {
      add("relocate=No", snippet);
    }
    if (isNo && /(?:on[- ]?site|in[- ]?office|hybrid|commute|in[- ]?person)/i.test(k)) {
      add("on-site=No", snippet);
    }
    if (isNo && /(?:clearance|security clearance|secret|ts\/sci|public trust)/i.test(k)) {
      add("clearance=No", snippet);
    }
    if (isNo && /(?:state|reside|located in|living in|jurisdiction|state[- ]list)/i.test(k)) {
      add("state-list=No", snippet);
    }
    if (isNo && /(?:authoriz|eligible to work|work permit|us citizen|right to work)/i.test(k)) {
      add("authorization=No", snippet);
    }
    if (/^(?:yes|true)$/i.test(vl) && /sponsor/i.test(k)) {
      add("sponsorship=Yes", snippet);
    }
  }

  // Also scan unstructured confirmation notes / raw text for explicit key=value knockout markers
  const inlineKnockouts: Array<{ phrase: string; regex: RegExp }> = [
    { phrase: "relocate=No", regex: /\brelocat(?:e|ion)\s*[:=]\s*no\b/gi },
    { phrase: "on-site=No", regex: /\bon[- ]?site\s*[:=]\s*no\b/gi },
    { phrase: "clearance=No", regex: /\bclearance\s*[:=]\s*no\b/gi },
    { phrase: "state-list=No", regex: /\bstate[- ]?list\s*[:=]\s*no\b/gi },
    { phrase: "authorization=No", regex: /\bauthoriz(?:ation|ed)\s*[:=]\s*no\b/gi },
    { phrase: "low-years-inline", regex: /\b(?:years?|yrs?|exp(?:erience)?)\s*[:=]\s*[012]\b/gi },
  ];
  for (const rule of inlineKnockouts) {
    if (matches.some((m) => m.phrase === rule.phrase)) continue;
    const m = rule.regex.exec(combinedNotes);
    if (m && m.index !== undefined) {
      add(rule.phrase, snippetAround(combinedNotes, m.index, m[0].length));
    }
  }

  // Foreign currency check (e.g. GBP / EUR when US-based)
  if (homeCurrency.toUpperCase() === "USD") {
    const currencyText = [combinedNotes, jobDescription ?? ""].filter(Boolean).join("\n");
    const foreignMatch = new RegExp(FOREIGN_CURRENCY_PATTERN.source, FOREIGN_CURRENCY_PATTERN.flags).exec(currencyText);
    if (foreignMatch && foreignMatch.index !== undefined) {
      add("foreign-currency", snippetAround(currencyText, foreignMatch.index, foreignMatch[0].length));
    }
  }

  return matches;
}

function annualizedRate(rate: PhraseAnalysisInput["rate"]): { minAnnual?: number; maxAnnual?: number; minHourly?: number; maxHourly?: number } | null {
  if (!rate) return null;
  const min = rate.min !== undefined && Number.isFinite(rate.min) && rate.min > 0 ? rate.min : undefined;
  const max = rate.max !== undefined && Number.isFinite(rate.max) && rate.max > 0 ? rate.max : undefined;
  if (min === undefined && max === undefined) return null;
  if (rate.unit === "year") {
    return {
      minAnnual: min,
      maxAnnual: max ?? min,
      minHourly: min !== undefined ? min / 2000 : undefined,
      maxHourly: (max ?? min) !== undefined ? (max ?? min)! / 2000 : undefined,
    };
  }
  if (rate.unit === "month") {
    return {
      minAnnual: min !== undefined ? min * 12 : undefined,
      maxAnnual: (max ?? min) !== undefined ? (max ?? min)! * 12 : undefined,
      minHourly: min !== undefined ? min / 160 : undefined,
      maxHourly: (max ?? min) !== undefined ? (max ?? min)! / 160 : undefined,
    };
  }
  return {
    minHourly: min,
    maxHourly: max ?? min,
    minAnnual: min !== undefined ? min * 2000 : undefined,
    maxAnnual: (max ?? min) !== undefined ? (max ?? min)! * 2000 : undefined,
  };
}

function detectLevelMismatch(
  input: PhraseAnalysisInput,
  applicantText: string,
  lowBandAnnual: number,
  lowBandHourly: number,
): SignalMatch | null {
  const title = (input.jobTitle ?? "").trim();
  if (!title) return null;
  const execIdentity = [input.applicantRoleHint ?? "", input.resumeUsed ?? "", applicantText].join(" ");
  if (!EXEC_HINT_PATTERN.test(execIdentity)) return null;
  if (EXEC_OR_LEADERSHIP_ROLE_PATTERN.test(title)) return null;
  if (!IC_ROLE_PATTERN.test(title)) return null;

  const comp = annualizedRate(input.rate);
  if (!comp) return null;

  const belowAnnual = comp.maxAnnual !== undefined && comp.maxAnnual < lowBandAnnual;
  const belowHourly = comp.maxHourly !== undefined && comp.maxHourly < lowBandHourly;
  if (!belowAnnual && !belowHourly) return null;

  const payLabel = input.rate?.unit === "hour"
    ? `$${Math.round(comp.maxHourly ?? 0)}/hr`
    : `$${Math.round((comp.maxAnnual ?? 0) / 1000)}k/yr`;
  return {
    category: "level-mismatch",
    phrase: "exec-to-low-band-ic",
    count: 1,
    snippets: [`Executive/CTO profile applied to IC role "${title}" (${payLabel})`],
  };
}

function tokenizeForOverlap(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9+#.-]+/)) {
    const clean = raw.replace(/^[.-]+|[.-]+$/g, "");
    if (clean.length < 3 || /^\d+$/.test(clean) || STOP_WORDS.has(clean)) continue;
    tokens.add(clean);
  }
  return tokens;
}

export function computeJdKeywordOverlap(
  applicationText: string,
  jobDescription: string | null | undefined,
): { pct: number | null; matchedKeywords: string[] } {
  if (!applicationText.trim() || !jobDescription?.trim()) {
    return { pct: null, matchedKeywords: [] };
  }
  const jdTokens = tokenizeForOverlap(jobDescription);
  if (jdTokens.size === 0) return { pct: null, matchedKeywords: [] };
  const appTokens = tokenizeForOverlap(applicationText);
  if (appTokens.size === 0) return { pct: 0, matchedKeywords: [] };

  const matched: string[] = [];
  for (const token of jdTokens) {
    if (appTokens.has(token)) matched.push(token);
  }
  const pct = Math.round((matched.length / jdTokens.size) * 1000) / 10;
  return { pct, matchedKeywords: matched.sort().slice(0, 12) };
}

export function detectStaffingAgency(company?: string | null, jobDescription?: string | null, sourceId?: string | null): boolean {
  const haystack = [company ?? "", jobDescription ?? "", sourceId ?? ""].join(" ");
  return STAFFING_AGENCY_PATTERNS.some((pattern) => pattern.test(haystack));
}

function detectCompAligned(rate: PhraseAnalysisInput["rate"], target: TargetCompBand | undefined): boolean | null {
  const comp = annualizedRate(rate);
  if (!comp) return null;
  const band = { ...DEFAULT_TARGET_COMP, ...target };
  if (rate?.unit === "hour") {
    const val = comp.maxHourly ?? comp.minHourly;
    if (val === undefined) return null;
    return val >= band.minHourly && val <= band.maxHourly;
  }
  const val = comp.maxAnnual ?? comp.minAnnual;
  if (val === undefined) return null;
  return val >= band.minAnnual && val <= band.maxAnnual;
}

function computeFreshApply(
  postedAt: string | null | undefined,
  firstSeen: string | null | undefined,
  submittedAt: string | null | undefined,
  freshApplyHours: number,
): { isFresh: boolean | null; hoursSincePosted: number | null } {
  const originStr = postedAt || firstSeen;
  if (!originStr || !submittedAt) return { isFresh: null, hoursSincePosted: null };
  const originMs = Date.parse(originStr);
  const submittedMs = Date.parse(submittedAt);
  if (!Number.isFinite(originMs) || !Number.isFinite(submittedMs)) return { isFresh: null, hoursSincePosted: null };
  const hours = Math.max(0, (submittedMs - originMs) / 3_600_000);
  const rounded = Math.round(hours * 10) / 10;
  return { isFresh: hours <= freshApplyHours, hoursSincePosted: rounded };
}

function emptyNegCategories(): Record<NegativeSignalCategory, number> {
  return {
    "self-disqualifying": 0,
    "ai-ism": 0,
    "meta-leak": 0,
    "knockout-answer": 0,
    "level-mismatch": 0,
    "custom-negative": 0,
  };
}

function emptyPosCategories(): Record<PositiveSignalCategory, number> {
  return {
    "quantified-metric": 0,
    "shipped-system": 0,
    "jd-keyword-overlap": 0,
    "warm-or-direct": 0,
    "comp-aligned": 0,
    "fresh-apply": 0,
    "custom-positive": 0,
  };
}

/**
 * Analyze one application's text, answers, and job metadata for positive &
 * negative fitment signals.
 */
export function analyzeApplicationSignals(
  input: PhraseAnalysisInput,
  config: PhraseSignalsConfig = {},
): PhraseSignalSummary {
  const homeCurrency = config.homeCurrency ?? "USD";
  const lowBandAnnual = config.lowBandAnnualThreshold ?? DEFAULT_LOW_BAND_ANNUAL;
  const lowBandHourly = config.lowBandHourlyThreshold ?? DEFAULT_LOW_BAND_HOURLY;
  const freshApplyHours = config.freshApplyHours ?? DEFAULT_FRESH_APPLY_HOURS;

  const { rawText: answersText } = flattenAnswers(input.answersUsed);
  const applicantText = [input.coverText ?? "", input.draftText ?? "", answersText, input.confirmationNote ?? ""]
    .map((s) => s.trim())
    .filter(Boolean)
    .join("\n\n");

  const customNegPatterns = normalizeCustomRules(config.customNegativePhrases, "custom-negative");
  const customPosPatterns = normalizeCustomRules(config.customPositivePhrases, "custom-positive");

  // Negative matches
  const negativeMatches: SignalMatch[] = [
    ...collectPatternMatches(applicantText, NEGATIVE_PHRASE_PATTERNS),
    ...collectPatternMatches(applicantText, customNegPatterns),
    ...detectKnockoutAnswers(input.answersUsed, input.confirmationNote, input.jobDescription, homeCurrency),
  ];

  const levelMismatch = detectLevelMismatch(input, applicantText, lowBandAnnual, lowBandHourly);
  if (levelMismatch) negativeMatches.push(levelMismatch);

  // Positive matches
  const positiveMatches: SignalMatch[] = [
    ...collectPatternMatches(applicantText, POSITIVE_PHRASE_PATTERNS),
    ...collectPatternMatches(applicantText, customPosPatterns),
  ];

  const overlap = computeJdKeywordOverlap(applicantText, input.jobDescription);
  if (overlap.pct !== null && overlap.pct >= 25) {
    positiveMatches.push({
      category: "jd-keyword-overlap",
      phrase: "strong-jd-overlap",
      count: 1,
      snippets: [`${overlap.pct}% JD overlap (${overlap.matchedKeywords.slice(0, 6).join(", ")})`],
    });
  }

  const isStaffingAgency = input.isStaffingAgency ?? detectStaffingAgency(input.company, input.jobDescription, input.sourceId);
  const warmMentioned =
    input.isWarmIntro === true ||
    /\b(?:referral|referred by|warm intro|direct outreach|founder intro|hiring manager)\b/i.test(
      [input.channel ?? "", input.confirmationNote ?? ""].join(" "),
    );
  const isWarmOrDirect = warmMentioned || !isStaffingAgency;
  if (warmMentioned) {
    positiveMatches.push({
      category: "warm-or-direct",
      phrase: "warm-intro-or-referral",
      count: 1,
      snippets: [`Warm intro / referral (${input.channel ?? "direct"})`],
    });
  } else if (!isStaffingAgency && input.company?.trim()) {
    positiveMatches.push({
      category: "warm-or-direct",
      phrase: "direct-employer",
      count: 1,
      snippets: [`Direct employer (${input.company.trim()})`],
    });
  }

  const isCompAligned = detectCompAligned(input.rate, config.targetCompBand);
  if (isCompAligned === true) {
    positiveMatches.push({
      category: "comp-aligned",
      phrase: "comp-in-target-band",
      count: 1,
      snippets: [`Posted comp aligned with target band`],
    });
  }

  const fresh = computeFreshApply(input.postedAt, input.firstSeen, input.submittedAt, freshApplyHours);
  if (fresh.isFresh === true) {
    positiveMatches.push({
      category: "fresh-apply",
      phrase: "applied-within-48h",
      count: 1,
      snippets: [`Applied ${fresh.hoursSincePosted}h after posting`],
    });
  }

  const negativeByCategory = emptyNegCategories();
  let negativeCount = 0;
  for (const m of negativeMatches) {
    negativeCount += m.count;
    const cat = m.category as NegativeSignalCategory;
    if (cat in negativeByCategory) negativeByCategory[cat] += m.count;
  }

  const positiveByCategory = emptyPosCategories();
  let positiveCount = 0;
  for (const m of positiveMatches) {
    positiveCount += m.count;
    const cat = m.category as PositiveSignalCategory;
    if (cat in positiveByCategory) positiveByCategory[cat] += m.count;
  }

  return {
    negativeMatches,
    positiveMatches,
    negativeCount,
    positiveCount,
    negativeByCategory,
    positiveByCategory,
    jdKeywordOverlapPct: overlap.pct,
    hasKnockoutAnswer: negativeByCategory["knockout-answer"] > 0,
    hasLevelMismatch: levelMismatch !== null,
    isStaffingAgency,
    isWarmOrDirect,
    isCompAligned,
    isFreshApply: fresh.isFresh,
    hoursSincePosted: fresh.hoursSincePosted,
  };
}
