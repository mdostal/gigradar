// PANT-1840: which stored resume goes with which gig, and the check that the
// job site is really holding that resume before anything is submitted.
//
// Why this exists: on 2026-12-03 a LinkedIn Easy Apply review page showed
// the wrong resume (vp-engineering instead of ai-agentic) because LinkedIn
// preselects the last resume used. The role-to-resume table lived in a
// README outside the repo, and the mismatch was caught only by a person
// reading the review page.
//
// Three pieces, all pure (no store, no config read, no browser):
//
// - chooseResume(): the resume for a gig and the reason, in this order:
//   a per-gig override (store/resume-overrides.ts), the first matching
//   `applyProfile.resumeRules` entry, `applyProfile.defaultResumeId`, and
//   the only stored resume when there is exactly one. With several resumes
//   and nothing matching, the answer is "none chosen" -- never the first
//   one in the list, which is how the wrong resume got through before.
// - resumeSubmitProblem(): what auto-fire checks before it lets a submit
//   adapter run (a resume is chosen, and the draft was written against it).
// - verifyReviewPageResume() / assertReviewPageResume(): what a submit
//   adapter MUST call with the file name it reads off the site's review
//   page, immediately before the final submit click. It refuses unless the
//   page shows the chosen resume. See src/lib/submit/adapter.ts.
import type { ApplyProfileConfig, Gig, ResumeRecord, ResumeRule } from "../types.js";

/** Where a resume choice came from. `none` means no resume could be chosen and nothing may be submitted. */
export type ResumeChoiceSource = "override" | "rule" | "default" | "only-resume" | "none";

export interface ResumeChoice {
  /** The chosen `ResumeRecord.id`, or null when no resume is chosen. */
  resumeId: string | null;
  /** That resume's label, for display. */
  label: string | null;
  source: ResumeChoiceSource;
  /** One sentence a person can read: why this resume, or why none. */
  reason: string;
  /** 1-based index into `applyProfile.resumeRules` when `source` is "rule". */
  ruleNumber?: number;
  /** Rules or settings that point at a resume that is no longer stored; shown so they can be fixed. */
  warnings: string[];
}

/** A per-gig choice made by the owner, persisted by store/resume-overrides.ts. */
export interface ResumeOverride {
  resumeId: string;
  note?: string | null;
}

type ResumeProfile = Pick<ApplyProfileConfig, "resumes" | "resumeRules" | "defaultResumeId"> | undefined;
type GigText = Pick<Gig, "title" | "description">;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whole-word, case-insensitive. Word boundaries are only added on sides that start/end with a word character, so "c++" and ".net" still match. */
function keywordRegex(keyword: string): RegExp {
  const k = keyword.trim();
  const start = /^\w/.test(k) ? "\\b" : "";
  const end = /\w$/.test(k) ? "\\b" : "";
  return new RegExp(`${start}${escapeRegex(k)}${end}`, "i");
}

/** Why `rule` matches `gig`, or undefined when it doesn't (an invalid pattern never matches). */
export function ruleMatch(rule: ResumeRule, gig: GigText): string | undefined {
  const pattern = rule.pattern?.trim();
  if (pattern) {
    try {
      if (new RegExp(pattern, "i").test(gig.title)) return `the title matched /${pattern}/`;
    } catch {
      // Invalid patterns are rejected when config is saved; one that slipped in by hand never matches.
    }
  }
  const text = `${gig.title}\n${gig.description ?? ""}`;
  for (const keyword of rule.keywords ?? []) {
    if (keyword.trim() === "") continue;
    if (keywordRegex(keyword).test(text)) return `the listing mentions "${keyword.trim()}"`;
  }
  return undefined;
}

function describe(record: ResumeRecord): string {
  return `"${record.label}"`;
}

/**
 * The resume to use for `gig`, and why. See this file's header for the
 * precedence. Pure: the caller passes the override it read from the store.
 */
export function chooseResume(gig: GigText, applyProfile: ResumeProfile, override?: ResumeOverride | null): ResumeChoice {
  const resumes = applyProfile?.resumes ?? [];
  const byId = new Map(resumes.map((r) => [r.id, r]));
  const warnings: string[] = [];
  const chosen = (record: ResumeRecord, source: ResumeChoiceSource, reason: string, ruleNumber?: number): ResumeChoice => ({
    resumeId: record.id,
    label: record.label,
    source,
    reason,
    ...(ruleNumber !== undefined ? { ruleNumber } : {}),
    warnings,
  });

  if (resumes.length === 0) {
    return { resumeId: null, label: null, source: "none", reason: "No resume is stored yet. Upload one under Profile.", warnings };
  }

  if (override) {
    const record = byId.get(override.resumeId);
    if (record) {
      const note = override.note?.trim();
      return chosen(record, "override", `Chosen by hand for this gig${note ? `: ${note}` : ""}.`);
    }
    return { resumeId: null, label: null, source: "none", reason: `The manually chosen resume (${override.resumeId}) is no longer stored. Choose another resume or clear the override.`, warnings };
  }

  const rules = applyProfile?.resumeRules ?? [];
  for (const [i, rule] of rules.entries()) {
    const why = ruleMatch(rule, gig);
    if (!why) continue;
    const record = byId.get(rule.resumeId);
    if (!record) {
      warnings.push(`Rule ${i + 1} matched but points at resume ${rule.resumeId}, which is no longer stored; skipped.`);
      continue;
    }
    const note = rule.note?.trim();
    return chosen(record, "rule", `Rule ${i + 1}: ${why}${note ? ` (${note})` : ""}, so ${describe(record)}.`, i + 1);
  }

  const defaultId = applyProfile?.defaultResumeId;
  if (defaultId) {
    const record = byId.get(defaultId);
    if (record) {
      return chosen(record, "default", `No rule matched; using the default resume ${describe(record)}.`);
    }
    warnings.push(`The default resume (${defaultId}) is no longer stored.`);
  }

  if (resumes.length === 1) {
    const only = resumes[0]!;
    return chosen(only, "only-resume", `${describe(only)} is the only stored resume.`);
  }

  return {
    resumeId: null,
    label: null,
    source: "none",
    reason: `No rule matched and no default resume is set, so none of the ${resumes.length} stored resumes was chosen. Add a rule or a default under Resumes, or pick one for this gig.`,
    warnings,
  };
}

/** The resume id a draft should be grounded in when the caller didn't pick one: the chosen resume, if any. */
export function draftResumeId(choice: ResumeChoice): string | undefined {
  return choice.resumeId ?? undefined;
}

/**
 * Why nothing may be submitted for this gig yet, or undefined when the
 * resume side is ready: a resume is chosen and the draft was written
 * against that same resume. Auto-fire runs this before it calls a submit
 * adapter (apply/autofire.ts).
 */
export function resumeSubmitProblem(choice: ResumeChoice, draftResumeId: string | undefined): string | undefined {
  if (choice.resumeId === null) return `resume check failed: ${choice.reason}`;
  if (draftResumeId !== choice.resumeId) {
    return (
      `resume check failed: the draft was written against ${draftResumeId ? `resume ${draftResumeId}` : "no resume"}, ` +
      `but the chosen resume is "${choice.label}" (${choice.resumeId}). Regenerate the draft.`
    );
  }
  return undefined;
}

/** Lowercase, no extension, every run of non-alphanumerics folded to one space. "Jane_Doe-AI.pdf" -> "jane doe ai". */
export function normalizeResumeName(name: string): string {
  return name
    .trim()
    .replace(/\.(pdf|docx?|txt|rtf|odt)$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export type ReviewPageCheck = { ok: true; matched: string } | { ok: false; reason: string };

/**
 * Compares what a job site's review page shows as the attached resume
 * (usually a file name) against the chosen resume's `fileName` and
 * `label`. Exact match after normalizeResumeName(), never a substring: a
 * "CTO" resume must not pass for a "Fractional CTO" page. An empty or
 * unread value fails -- an adapter that couldn't read the page has not
 * verified anything.
 */
export function verifyReviewPageResume(expected: ResumeRecord | undefined, shownOnPage: string | null | undefined): ReviewPageCheck {
  if (!expected) return { ok: false, reason: "no resume was chosen for this gig, so nothing can be submitted" };
  const shown = shownOnPage?.trim() ?? "";
  if (shown === "") {
    return { ok: false, reason: `could not read which resume the review page holds; expected "${expected.fileName ?? expected.label}"` };
  }
  const want = [expected.fileName, expected.label].filter((n): n is string => typeof n === "string" && n.trim() !== "");
  const shownNorm = normalizeResumeName(shown);
  const hit = want.find((n) => normalizeResumeName(n) === shownNorm);
  if (hit) return { ok: true, matched: hit };
  return {
    ok: false,
    reason: `the review page shows "${shown}" but the chosen resume is "${expected.label}"${expected.fileName ? ` (${expected.fileName})` : ""}`,
  };
}

/** Thrown by assertReviewPageResume(): the site holds a different resume than the one chosen. */
export class ResumeMismatchError extends Error {
  constructor(reason: string) {
    super(`gigradar apply: refusing to submit: ${reason}.`);
    this.name = "ResumeMismatchError";
  }
}

/** verifyReviewPageResume(), throwing ResumeMismatchError on failure. Submit adapters call this right before the final submit click. */
export function assertReviewPageResume(expected: ResumeRecord | undefined, shownOnPage: string | null | undefined): void {
  const check = verifyReviewPageResume(expected, shownOnPage);
  if (!check.ok) throw new ResumeMismatchError(check.reason);
}
