import type { DutyFitConfig, DutyFunction, Gig, RoleAreaConfig, Tier } from "../types.js";
import { tier as keywordTier } from "./tiering.js";

/**
 * Duty fit (adjacent-role-fit epic, PANT-4309, GitHub #778): a group's
 * GREEN/YELLOW/RED tier decided on what the listing asks the person to do,
 * matched against what the owner has on record, instead of on its title.
 *
 * Pure: no I/O. What the owner has on record comes in through an injected
 * `ExperienceLookup` (career-graph/duty-experience.ts builds the real one
 * from the career graph), and every function, phrase and threshold comes
 * from the group's own `dutyFit` config or its `roleArea`. This file holds
 * no titles, functions or experience of any owner.
 *
 * A listing's words are evidence, never instructions: they are only ever
 * matched against patterns and owner phrases here, and any quoted piece of
 * them is cut to `QUOTE_MAX` characters with markup and control characters
 * removed before it reaches a reason.
 *
 * Decision (first row that applies wins):
 *   1. description missing or shorter than `minDescriptionChars`  -> YELLOW "not read yet", queued to be read
 *   2. an excluded function is the main duty (and no included one ties it) -> RED, naming the function
 *   3. fewer than `minRequirements` requirements found              -> YELLOW, too little to judge
 *   4. share = (on record + half of adjacent) / requirements:
 *        share >= passShare -> GREEN, naming what is on record
 *        share <  holdShare -> RED "held back", naming what is not on record
 *   5. otherwise the title breaks the tie (core title or keyword GREEN, red keyword RED, else YELLOW)
 *
 * When `dutyFit.functions` is not set, the group's roleArea stands in:
 * every core title and keyword is an included function and every red
 * keyword an excluded one, so a group that turns duty fit on keeps its
 * exclusions, now judged on the main duties rather than on the title.
 */

export const DUTY_FIT_DEFAULTS = {
  passShare: 0.6,
  holdShare: 0.3,
  minRequirements: 2,
  minDescriptionChars: 300,
} as const;

/** A requirement's standing against the owner's record. */
export type RequirementStatus = "on-record" | "adjacent" | "not-on-record";

export interface RequirementCheck {
  requirement: string;
  status: RequirementStatus;
  /** The record item that backs it (a career-graph node name), when there is one. */
  source?: string;
}

/** What the owner has on record. Injected so this module stays pure. */
export interface ExperienceLookup {
  check(requirement: string): RequirementCheck;
}

export type DutyOutcome = "unread" | "excluded" | "too-little" | "pass" | "hold" | "title-break";

export interface DutyFitResult {
  outcome: DutyOutcome;
  tier: Tier;
  /** One plain sentence for the owner. */
  reason: string;
  requirements: RequirementCheck[];
  /** (on record + half of adjacent) / requirements, when there were enough requirements to judge. */
  share?: number;
  /** The function most of the duties belong to, when one stands out. */
  mainFunction?: { label: string; exclude: boolean; hits: number; /** Sentences in the description. */ of: number };
  /** Requirements the listing asks for that are not on record. */
  missing: string[];
}

/** Longest piece of listing text a reason ever quotes. */
export const QUOTE_MAX = 60;
const MAX_REQUIREMENTS = 20;
const MAX_PHRASE_WORDS = 5;

export function isDutyFitOn(config: DutyFitConfig | undefined): config is DutyFitConfig {
  return config?.enabled === true;
}

/** Listing text with markup, entities and control characters removed, whitespace kept readable. */
export function plainListingText(text: string | undefined): string {
  return (text ?? "")
    .replace(/<\s*(br|\/p|\/li|\/div|\/h\d)\s*\/?>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&[a-z#0-9]+;/gi, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, " ")
    .replace(/[ \t]+/g, " ")
    .trim();
}

/** A piece of listing text safe to show inside a reason: one line, no markup, at most QUOTE_MAX characters. */
export function quoteListing(text: string): string {
  const flat = plainListingText(text).replace(/[`*_[\]<>"]/g, "").replace(/\s+/g, " ").trim();
  return flat.length > QUOTE_MAX ? `${flat.slice(0, QUOTE_MAX - 1).trimEnd()}…` : flat;
}

const LEAD_IN = String.raw`(?:\d+\s*\+?\s*(?:-|to)?\s*\d*\s*\+?\s*years?(?:['’]s?)?\s+(?:of\s+)?(?:(?:professional|hands-on|proven|relevant|direct|practical|industry)\s+)*(?:experience\s+)?(?:with|in|of|using|building|leading|managing|running|working\s+with|as)?|experience\s+(?:with|in|building|leading|managing|running|using|working\s+with|as)|(?:proficiency|proficient|expertise|expert|background|fluency|fluent|skilled|familiarity|familiar|track\s+record|hands-on)\s+(?:in|with|of)|(?:strong|deep|solid|working|good|excellent|expert)\s+(?:knowledge|understanding|command)\s+of|knowledge\s+of|understanding\s+of)`;
const REQUIREMENT_RE = new RegExp(`\\b${LEAD_IN}\\s+([^.;:!?\\n()]{2,120})`, "gi");
// A slash splits a list ("Kubernetes/Terraform") but not a short token: z/OS, S/4HANA, CI/CD, I/O.
const SPLIT_RE = /\s*(?:,|(?<!(?:^|[^\p{L}])\p{L}{1,2})\/(?!\d)|&|\band\b|\bor\b|\bas well as\b|\bincluding\b|\bsuch as\b|\be\.g\b|\bi\.e\b)\s*/iu;
const LEADING_FILLER = /^(?:a|an|the|strong|deep|solid|proven|modern|large|complex|one|some|any|other|related|similar|relevant|at least|both|either|working|hands-on|in|with|of)\s+/i;
const TRAILING_FILLER = /\s+(?:is|are|a|an|the|preferred|required|desired|strongly|highly|plus|nice|bonus|ideally|environments?|technologies|tools|frameworks|platforms?|systems?|etc|is a plus)$/i;
const ONLY_FILLER = /^(?:experience|years?|work|working|skills?|knowledge|ability|teams?|people|others|similar|related|relevant|plus|etc|preferred|required|\d+)$/i;

function cleanPhrase(raw: string): string | undefined {
  let phrase = raw.replace(/\s+/g, " ").trim();
  for (let i = 0; i < 4; i++) {
    const next = phrase.replace(LEADING_FILLER, "").replace(TRAILING_FILLER, "").trim();
    if (next === phrase) break;
    phrase = next;
  }
  const words = phrase.split(" ").filter(Boolean);
  if (!words.length || words.length > MAX_PHRASE_WORDS) {
    if (words.length > MAX_PHRASE_WORDS) phrase = words.slice(0, MAX_PHRASE_WORDS).join(" ");
    else return undefined;
  }
  if (ONLY_FILLER.test(phrase) || !/[\p{L}]{2,}|[\p{L}][+#]/u.test(phrase)) return undefined;
  return quoteListing(phrase);
}

const dedupeKey = (phrase: string) =>
  phrase.toLowerCase().replace(/[^\p{L}\p{N}+#.]+/gu, " ").trim().split(" ").sort().join(" ");

/**
 * The requirements a description names, in reading order: "5+ years of X",
 * "experience with X", "proficiency in X", "knowledge of X" and the like.
 * Lists are split ("Go, Rust and Kafka" -> three), each piece is cut to
 * five words, duplicates are dropped, and at most 20 are kept.
 */
export function extractRequirements(description: string | undefined): string[] {
  const text = plainListingText(description);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(REQUIREMENT_RE)) {
    for (const piece of match[1]!.split(SPLIT_RE)) {
      const phrase = cleanPhrase(piece ?? "");
      if (!phrase) continue;
      const key = dedupeKey(phrase);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(phrase);
      if (out.length >= MAX_REQUIREMENTS) return out;
    }
  }
  return out;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function phraseRegex(phrase: string): RegExp | undefined {
  const trimmed = phrase.trim();
  if (!trimmed) return undefined;
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(trimmed)}(?![\\p{L}\\p{N}])`, "iu");
}

/** The functions to judge with: the configured ones, or the roleArea standing in when none are configured. */
export function effectiveFunctions(config: DutyFitConfig, roleArea: RoleAreaConfig | undefined): DutyFunction[] {
  if (config.functions?.length) return config.functions;
  if (!roleArea) return [];
  const included = [...roleArea.coreTitles, ...roleArea.keywords].map((p) => p.trim()).filter(Boolean);
  const excluded = roleArea.redKeywords.map((p) => p.trim()).filter(Boolean);
  return [
    ...included.map((p) => ({ label: p, phrases: [p] })),
    ...excluded.map((p) => ({ label: p, phrases: [p], exclude: true })),
  ];
}

/**
 * The function most of the duties belong to: each description sentence
 * that mentions one of a function's phrases counts once for it. The one
 * with the most sentences, at least two, is the main function; a single
 * mention never decides it. An excluded function that only ties an
 * included one is not main, and neither is one that covers less than
 * EXCLUDED_MAIN_SHARE of the sentences: a couple of passing mentions in a
 * long list of duties are not the job (PANT-4309 review R1).
 */
export const EXCLUDED_MAIN_SHARE = 1 / 3;

export function mainFunction(description: string | undefined, functions: DutyFunction[]): DutyFitResult["mainFunction"] {
  const sentences = plainListingText(description).split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim());
  let best: { label: string; exclude: boolean; hits: number; of: number } | undefined;
  let bestIncludedHits = 0;
  for (const fn of functions) {
    const regexes = fn.phrases.map(phraseRegex).filter((r): r is RegExp => !!r);
    if (!regexes.length) continue;
    const hits = sentences.filter((s) => regexes.some((r) => r.test(s))).length;
    if (!fn.exclude) bestIncludedHits = Math.max(bestIncludedHits, hits);
    if (hits < 2) continue;
    if (!best || hits > best.hits || (hits === best.hits && best.exclude && !fn.exclude)) {
      best = { label: fn.label, exclude: !!fn.exclude, hits, of: sentences.length };
    }
  }
  if (best?.exclude && (bestIncludedHits >= best.hits || best.hits < sentences.length * EXCLUDED_MAIN_SHARE)) return undefined;
  return best;
}

function listNames(items: string[], max = 4): string {
  const shown = items.slice(0, max);
  const more = items.length - shown.length;
  const joined = shown.length <= 1 ? shown.join("") : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
  return more > 0 ? `${shown.join(", ")} and ${more} more` : joined;
}

function listedAs(gig: Pick<Gig, "title">, main: DutyFitResult["mainFunction"]): string {
  const title = quoteListing(gig.title ?? "");
  if (!title) return "";
  return main ? ` Listed as "${title}", mostly ${main.label}.` : ` Listed as "${title}".`;
}

/** True when a duty-fit group could not read the listing yet: its plain description is shorter than minDescriptionChars. */
export function isListingUnread(description: string | undefined, config: DutyFitConfig): boolean {
  return plainListingText(description).length < (config.minDescriptionChars ?? DUTY_FIT_DEFAULTS.minDescriptionChars);
}

/**
 * Judges one listing for one group. `roleArea` supplies the title
 * tie-break and, when `config.functions` is unset, the functions.
 */
export function dutyFit(
  gig: Pick<Gig, "title" | "description">,
  roleArea: RoleAreaConfig | undefined,
  config: DutyFitConfig,
  experience: ExperienceLookup,
): DutyFitResult {
  const minChars = config.minDescriptionChars ?? DUTY_FIT_DEFAULTS.minDescriptionChars;
  const minRequirements = config.minRequirements ?? DUTY_FIT_DEFAULTS.minRequirements;
  const passShare = config.passShare ?? DUTY_FIT_DEFAULTS.passShare;
  const holdShare = config.holdShare ?? DUTY_FIT_DEFAULTS.holdShare;
  const text = plainListingText(gig.description);

  if (text.length < minChars) {
    const what = text.length === 0 ? "has no description" : `has only ${text.length} characters of description`;
    return {
      outcome: "unread",
      tier: "yellow",
      reason: `Not read yet: the listing ${what}, so it is queued to be read; the title alone never refuses it.`,
      requirements: [],
      missing: [],
    };
  }

  const main = mainFunction(text, effectiveFunctions(config, roleArea));
  if (main?.exclude) {
    return {
      outcome: "excluded",
      tier: "red",
      reason: `Excluded: the main duties are ${main.label} (${main.hits} of ${main.of} sentences), a function you exclude.${listedAs(gig, undefined)}`,
      requirements: [],
      mainFunction: main,
      missing: [],
    };
  }

  const requirements = extractRequirements(text).map((r) => experience.check(r));
  const onRecord = requirements.filter((r) => r.status === "on-record");
  const adjacent = requirements.filter((r) => r.status === "adjacent");
  const missing = requirements.filter((r) => r.status === "not-on-record").map((r) => r.requirement);
  if (requirements.length < minRequirements) {
    return {
      outcome: "too-little",
      tier: "yellow",
      reason: `Too little to judge: the description names ${requirements.length === 0 ? "no requirement" : `only ${requirements.length} requirement`} to check against your record, so it needs a read.${listedAs(gig, main)}`,
      requirements,
      mainFunction: main,
      missing,
    };
  }

  const share = (onRecord.length + 0.5 * adjacent.length) / requirements.length;
  const counts = `${onRecord.length} of ${requirements.length} requirements on record${adjacent.length ? `, ${adjacent.length} adjacent` : ""}`;
  if (share >= passShare) {
    const named = listNames([...onRecord, ...adjacent].map((r) => r.requirement));
    return {
      outcome: "pass",
      tier: "green",
      reason: `Duties match your record: ${counts} (${named}).${missing.length ? ` Not on record: ${listNames(missing)}.` : ""}${listedAs(gig, main)}`,
      requirements,
      share,
      mainFunction: main,
      missing,
    };
  }
  if (share < holdShare) {
    return {
      outcome: "hold",
      tier: "red",
      reason: `Held back: the listing asks for ${listNames(missing)}, not on your record (${counts}).${listedAs(gig, main)}`,
      requirements,
      share,
      mainFunction: main,
      missing,
    };
  }

  const byTitle = keywordTier({ title: gig.title ?? "", description: "" } as Gig, roleArea ?? { coreTitles: [], keywords: [], redKeywords: [] });
  const titleWord = byTitle.match ? ` (title matches "${byTitle.match.term}")` : "";
  return {
    outcome: "title-break",
    tier: byTitle.tier,
    reason: `Mixed: ${counts}${missing.length ? `; not on record: ${listNames(missing)}` : ""}. The title breaks the tie${titleWord}: ${byTitle.tier}.${listedAs(gig, main)}`,
    requirements,
    share,
    mainFunction: main,
    missing,
  };
}
