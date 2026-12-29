import type { ApplyProfileConfig, Config, Gig, ResumeRecord, ResumeRule } from "../types.js";
import { inRoleFamily, ROLE_FAMILY_LABELS } from "./role-families.js";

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
}

/** A per-gig choice made by the owner, persisted by store/resume-overrides.ts. */
export interface ResumeOverride {
  resumeId: string;
  note?: string | null;
}

/**
 * Whether an application gets a resume tailored to its listing: what this
 * run asked for, else `apply.tailorResumePerApplication`, else
 * `applyProfile.tailoring.enabled`.
 */
export function tailorsResumePerApplication(config: Pick<Config, "apply" | "applyProfile">, requested?: boolean): boolean {
  return requested ?? config.apply?.tailorResumePerApplication ?? config.applyProfile?.tailoring?.enabled ?? false;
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
  if (rule.roleFamily && ROLE_FAMILY_LABELS[rule.roleFamily] && inRoleFamily(rule.roleFamily, gig.title)) {
    return `the title is a ${ROLE_FAMILY_LABELS[rule.roleFamily]} role`;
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
  const chosen = (record: ResumeRecord, source: ResumeChoiceSource, reason: string, ruleNumber?: number): ResumeChoice => ({
    resumeId: record.id,
    label: record.label,
    source,
    reason,
    ...(ruleNumber !== undefined ? { ruleNumber } : {}),
  });

  if (resumes.length === 0) {
    return { resumeId: null, label: null, source: "none", reason: "No resume is stored yet. Upload one under Profile." };
  }

  if (override) {
    const record = byId.get(override.resumeId);
    if (record) {
      const note = override.note?.trim();
      return chosen(record, "override", `Chosen by hand for this gig${note ? `: ${note}` : ""}.`);
    }
    return { resumeId: null, label: null, source: "none", reason: `The manually chosen resume (${override.resumeId}) is no longer stored. Choose another resume or clear the override.` };
  }

  const rules = applyProfile?.resumeRules ?? [];
  for (const [i, rule] of rules.entries()) {
    const why = ruleMatch(rule, gig);
    if (!why) continue;
    const record = byId.get(rule.resumeId);
    if (!record) {
      return { resumeId: null, label: null, source: "none", reason: `Rule ${i + 1} matched, but resume ${rule.resumeId} is no longer stored. Update the rule.` };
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
    return { resumeId: null, label: null, source: "none", reason: `The default resume (${defaultId}) is no longer stored. Update the default.` };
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
  };
}

/**
 * Why nothing may be submitted for this gig yet, or undefined when the
 * resume side is ready: a resume is chosen and the draft was written
 * against that same resume. The scheduler checks this before preparing a submission.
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

export class ResumeMismatchError extends Error {
  constructor(reason: string) {
    super(`gigradar apply: refusing to submit: ${reason}.`);
    this.name = "ResumeMismatchError";
  }
}
