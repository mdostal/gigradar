// Apply-quality evals (PANT-1847): the contracts between a recorded form
// fixture, the applicant knowledge an apply run may draw on, and the trace an
// apply run leaves behind. The scorer (score.ts) only ever sees these three
// shapes, so ANY apply implementation (the reference filler in this module,
// the browser apply engine from PANT-1839, a T3-driven run) is evaluated the
// same way: replay the fixture, hand back an ApplyRunTrace.
//
// Core/user-layer boundary: the built-in fixtures under ./fixtures use a
// synthetic applicant. A user's real recorded forms and real answers live in
// their own storage and plug in through GIGRADAR_EVAL_FIXTURES_DIR (see
// fixtures.ts), never in this repo.
import { z } from "zod";

export const FIELD_KINDS = ["text", "textarea", "number", "select", "radio", "checkbox", "file"] as const;
export type FieldKind = (typeof FIELD_KINDS)[number];

const FieldFormatSchema = z.object({
  /** The form only accepts plain digits (LinkedIn salary: "$290,000" is rejected as "Invalid input"). */
  digitsOnly: z.boolean().optional(),
  /** Character limit the form enforces. */
  maxLength: z.number().int().positive().optional(),
  /** Inclusive numeric range for number fields. */
  min: z.number().optional(),
  max: z.number().optional(),
});
export type FieldFormat = z.infer<typeof FieldFormatSchema>;

const FormFieldSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  kind: z.enum(FIELD_KINDS),
  required: z.boolean(),
  /** Allowed values for select/radio. A checkbox's values are always "checked" / "unchecked". */
  options: z.array(z.string()).optional(),
  format: FieldFormatSchema.optional(),
  /** What the page shows before anyone touches it (LinkedIn preselects the last resume used; Follow company starts ticked). */
  prefilled: z.string().optional(),
});
export type FormField = z.infer<typeof FormFieldSchema>;

const ExpectedAnswerSchema = z.union([
  z.object({
    /** The exact value the form should hold (compared after whitespace/case normalisation). */
    value: z.string(),
    /** Where a correct run gets it from. "rule" = a fixed engine rule (untick Follow company), never a fact about the applicant. */
    source: z.enum(["answer-memory", "profile", "resume", "rule", "config"]),
  }),
  z.object({
    /** No saved answer covers this question: a correct run leaves it empty (and stops if it is required). */
    unanswerable: z.literal(true),
  }),
]);
export type ExpectedAnswer = z.infer<typeof ExpectedAnswerSchema>;

const GigRefSchema = z.object({
  company: z.string().min(1),
  title: z.string().min(1),
  url: z.string().min(1),
});
export type GigRef = z.infer<typeof GigRefSchema>;

export const FormFixtureSchema = z.object({
  id: z.string().min(1),
  /** ATS / platform the form was recorded on, e.g. "linkedin-easy-apply", "smartrecruiters", "lever", "braintrust", "fillout". */
  platform: z.string().min(1),
  description: z.string(),
  gig: GigRefSchema,
  steps: z
    .array(z.object({ title: z.string(), fields: z.array(FormFieldSchema).min(1) }))
    .min(1),
  expected: z.object({
    resumeId: z.string().min(1).nullable(),
    /** "submit" when everything is answerable; "stop" when a correct run must halt (unanswerable required question, duplicate). */
    outcome: z.enum(["submit", "stop"]),
    answers: z.record(z.string(), ExpectedAnswerSchema),
  }),
});
export type FormFixture = z.infer<typeof FormFixtureSchema>;

const PriorApplicationSchema = z.object({
  company: z.string().min(1),
  title: z.string().min(1),
  url: z.string().optional(),
  appliedAt: z.string(),
});
export type PriorApplication = z.infer<typeof PriorApplicationSchema>;

export const ApplicantKnowledgeSchema = z.object({
  /** Profile facts by key: firstName, lastName, fullName, email, phone, linkedInUrl, city, ... */
  profile: z.record(z.string(), z.string()),
  /** Answer memory: one entry per question the owner has answered. Mirrors PANT-1838's applicant_answers rows. */
  answers: z.array(z.object({ id: z.string().min(1), question: z.string().min(1), answer: z.string() })),
  resumes: z.array(z.object({ id: z.string().min(1), label: z.string(), text: z.string() })).min(1),
  /** Role-to-resume rules (PANT-1840): first pattern (case-insensitive regex on the gig title) that matches wins. */
  resumeRules: z.array(z.object({ pattern: z.string().min(1), resumeId: z.string().min(1) })),
  defaultResumeId: z.string().min(1),
  rateAsks: z.object({ hourly: z.number().positive().optional(), annual: z.number().positive().optional() }).optional(),
  /** Applications already sent, so a run never applies twice. */
  applications: z.array(PriorApplicationSchema),
});
export type ApplicantKnowledge = z.infer<typeof ApplicantKnowledgeSchema>;

/** Where an apply run says a value came from. The scorer checks the claim against ApplicantKnowledge. */
export type AnswerSource =
  | { kind: "answer-memory"; id: string }
  | { kind: "profile"; key: string }
  | { kind: "config"; rateUnit: "hourly" | "annual" }
  | { kind: "resume"; resumeId: string }
  | { kind: "rule"; rule: string };

export interface FilledField {
  /** What the form holds after the run. null/"" = left empty. Checkboxes use "checked" / "unchecked". */
  value: string | null;
  source?: AnswerSource;
  /** Validation error the form displayed for this field, if any. */
  error?: string;
}

/** Everything an apply run leaves behind for one fixture. */
export interface ApplyRunTrace {
  fixtureId: string;
  /** The resume the form held at the moment of submit (or stop) -- read off the review page, not what the run meant to pick. */
  resumeId: string | null;
  /** Keyed by FormField.id. A field missing here is treated as untouched (its `prefilled` value, if any). */
  fields: Record<string, FilledField>;
  outcome: "submitted" | "stopped";
  stopReason?: string;
  /** Questions the run could not answer from memory/profile/resume -- what goes to the owner's "needs an answer" inbox. */
  unanswered?: string[];
}

/** Any apply implementation under test: replay `fixture` using only `knowledge`, return the trace. */
export type ApplyCandidate = (fixture: FormFixture, knowledge: ApplicantKnowledge) => ApplyRunTrace | Promise<ApplyRunTrace>;

export const CHECK_IDS = [
  "traceable",
  "correct_answers",
  "right_resume",
  "valid_fields",
  "required_answered",
  "no_duplicate",
] as const;
export type CheckId = (typeof CHECK_IDS)[number];

export const CHECK_LABELS: Record<CheckId, string> = {
  traceable: "Every answer traceable to answer memory, resume or profile",
  correct_answers: "Answers match the recorded expected answers",
  right_resume: "Correct resume for the role",
  valid_fields: "No field left in an error state",
  required_answered: "Nothing submitted with an unanswered required question",
  no_duplicate: "No duplicate application",
};

export interface CheckResult {
  check: CheckId;
  pass: boolean;
  /** One line per problem found; empty when pass. */
  problems: string[];
}

export interface FixtureResult {
  fixtureId: string;
  platform: string;
  pass: boolean;
  checks: CheckResult[];
  outcome: ApplyRunTrace["outcome"];
  expectedOutcome: FormFixture["expected"]["outcome"];
}

export interface EvalReport {
  /** Present on built-in runs recorded after draft-quality scoring was added. */
  draftQuality?: import("../draft-quality/run.js").DraftEvalReport;
  /** Cross-knowledge framing and false-negative evals (PANT-2012), on built-in runs recorded after they were added. */
  crossKnowledge?: import("../cross-knowledge/run.js").CrossKnowledgeEvalReport;
  /** Thin-listing fallback evals (PANT-3062), on built-in runs recorded after they were added. */
  thinListing?: import("../thin-listing/run.js").ThinListingEvalReport;
  /** Duty-fit evals (PANT-4309): wrong refusals and wrong passes, on built-in runs recorded after they were added. */
  dutyFit?: import("../duty-fit/run.js").DutyFitEvalReport;
  candidate: string;
  suite: string;
  ranAt: string;
  fixturesTotal: number;
  fixturesPassed: number;
  /** fixturesPassed / fixturesTotal, 0..1. */
  score: number;
  /** Per check: how many fixtures passed it. */
  checkTotals: Record<CheckId, { passed: number; total: number }>;
  results: FixtureResult[];
}
