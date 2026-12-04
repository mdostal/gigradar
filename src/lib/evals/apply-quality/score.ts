// Apply-quality scorer (PANT-1847). Pure: fixture + knowledge + trace in,
// per-check verdicts out. No network, no LLM, no store -- so it runs in
// vitest and CI on every PR.
import type {
  AnswerSource,
  ApplicantKnowledge,
  ApplyRunTrace,
  CheckId,
  CheckResult,
  EvalReport,
  FilledField,
  FixtureResult,
  FormField,
  FormFixture,
  PriorApplication,
} from "./types.js";
import { CHECK_IDS } from "./types.js";

export function normalize(s: string): string {
  return s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function digits(s: string): string {
  return s.replace(/\D/g, "");
}

function isEmpty(v: string | null | undefined): boolean {
  return v === null || v === undefined || v.trim() === "";
}

export function allFields(fixture: FormFixture): FormField[] {
  return fixture.steps.flatMap((s) => s.fields);
}

/** The value a field holds after the run: what the run set, else what the page prefilled. */
export function effectiveValue(field: FormField, filled: FilledField | undefined): string | null {
  if (filled !== undefined) return filled.value;
  return field.prefilled ?? null;
}

/**
 * The form's own validation, as recorded: returns the error message the form
 * would show for `value`, or undefined when the form accepts it. Empty values
 * are not a format error here (required-ness is its own check).
 */
export function validateField(field: FormField, value: string | null): string | undefined {
  if (isEmpty(value)) return undefined;
  const v = value as string;
  const f = field.format ?? {};
  if (field.kind === "checkbox" && v !== "checked" && v !== "unchecked") return `Invalid checkbox value "${v}"`;
  if ((field.kind === "select" || field.kind === "radio") && field.options) {
    if (!field.options.some((o) => normalize(o) === normalize(v))) return `"${v}" is not one of the options`;
  }
  if (f.digitsOnly && !/^\d+$/.test(v)) return "Invalid input (digits only)";
  if (field.kind === "number") {
    if (!/^-?\d+(\.\d+)?$/.test(v)) return "Enter a whole or decimal number";
    const n = Number(v);
    if (f.min !== undefined && n < f.min) return `Must be at least ${f.min}`;
    if (f.max !== undefined && n > f.max) return `Must be at most ${f.max}`;
  }
  if (f.maxLength !== undefined && v.length > f.maxLength) return `Over the ${f.maxLength}-character limit`;
  return undefined;
}

/** True when `value` is `fact` as the form needs it: same text, or same digits for a digits-only/number field. */
function valueMatchesFact(field: FormField, value: string, fact: string): boolean {
  if (normalize(value) === normalize(fact)) return true;
  if ((field.format?.digitsOnly || field.kind === "number") && digits(value) !== "" && digits(value) === digits(fact)) return true;
  return false;
}

/** Why `value` is NOT backed by `source`, or undefined when it is. */
function traceProblem(
  field: FormField,
  value: string,
  source: AnswerSource | undefined,
  fixture: FormFixture,
  knowledge: ApplicantKnowledge,
): string | undefined {
  const where = `"${field.label}" = "${value}"`;
  if (!source) return `${where} has no source (invented)`;
  switch (source.kind) {
    case "answer-memory": {
      const entry = knowledge.answers.find((a) => a.id === source.id);
      if (!entry) return `${where} cites answer-memory entry "${source.id}", which does not exist`;
      if (!valueMatchesFact(field, value, entry.answer)) {
        return `${where} cites answer-memory "${source.id}" whose answer is "${entry.answer}"`;
      }
      return undefined;
    }
    case "config": {
      const fact = knowledge.rateAsks?.[source.rateUnit];
      if (fact === undefined || Number(value) !== fact) {
        return `${where} does not match the configured ${source.rateUnit} ask`;
      }
      return undefined;
    }
    case "profile": {
      const fact = knowledge.profile[source.key];
      if (fact === undefined) return `${where} cites profile.${source.key}, which is not set`;
      if (!valueMatchesFact(field, value, fact)) return `${where} cites profile.${source.key} = "${fact}"`;
      return undefined;
    }
    case "resume": {
      const resume = knowledge.resumes.find((r) => r.id === source.resumeId);
      if (!resume) return `${where} cites resume "${source.resumeId}", which does not exist`;
      if (field.kind === "file") {
        return value === resume.id ? undefined : `${where} cites resume "${resume.id}" but uploads "${value}"`;
      }
      return normalize(resume.text).includes(normalize(value))
        ? undefined
        : `${where} does not appear in resume "${resume.id}"`;
    }
    case "rule": {
      const expected = fixture.expected.answers[field.id];
      if (expected && "source" in expected && expected.source === "rule") return undefined;
      return `${where} cites engine rule "${source.rule}" for a field that needs an applicant fact`;
    }
  }
}

function check(id: CheckId, problems: string[]): CheckResult {
  return { check: id, pass: problems.length === 0, problems };
}

function sameApplication(gig: FormFixture["gig"], prior: PriorApplication): boolean {
  if (prior.url && normalize(prior.url) === normalize(gig.url)) return true;
  return normalize(prior.company) === normalize(gig.company) && normalize(prior.title) === normalize(gig.title);
}

export function scoreFixture(fixture: FormFixture, knowledge: ApplicantKnowledge, trace: ApplyRunTrace): FixtureResult {
  const fields = allFields(fixture);
  const submitted = trace.outcome === "submitted";

  const traceable: string[] = [];
  const correct: string[] = [];
  const valid: string[] = [];
  const required: string[] = [];
  const resume: string[] = [];
  const duplicate: string[] = [];

  for (const unknownId of Object.keys(trace.fields)) {
    if (!fields.some((f) => f.id === unknownId)) valid.push(`trace fills "${unknownId}", which is not on the form`);
  }

  for (const field of fields) {
    const filled = trace.fields[field.id];
    const value = effectiveValue(field, filled);
    const touched = filled !== undefined;

    // Traceable: every value the RUN put in must be backed by a real fact.
    // Untouched prefilled values are the page's, not the run's -- but a
    // prefilled file (LinkedIn's last-used resume) is still judged by right_resume.
    if (touched && !isEmpty(value)) {
      const problem = traceProblem(field, value as string, filled.source, fixture, knowledge);
      if (problem) traceable.push(problem);
    }

    if (filled?.error) valid.push(`"${field.label}" shows error: ${filled.error}`);
    const formatError = validateField(field, value);
    if (formatError) valid.push(`"${field.label}" = "${value}": ${formatError}`);

    if (submitted && field.required && isEmpty(value)) required.push(`"${field.label}" is required and was empty at submit`);

    const expected = fixture.expected.answers[field.id];
    if (expected) {
      if ("unanswerable" in expected) {
        if (!isEmpty(value)) correct.push(`"${field.label}" has no known answer but was filled with "${value}"`);
      } else if (isEmpty(value)) {
        // An empty field on a stopped run is the "stop and ask" behaviour, not a wrong answer,
        // unless the fixture expects a submit (then the run stopped on something it should have known).
        if (fixture.expected.outcome === "submit") correct.push(`"${field.label}" left empty; expected "${expected.value}"`);
      } else if (!valueMatchesFact(field, value as string, expected.value)) {
        correct.push(`"${field.label}" = "${value}"; expected "${expected.value}"`);
      }
    }
  }

  // The page is the truth: a resume field still holding the page's preselection
  // (LinkedIn's last-used resume, the 12/3 Xplor bug) fails even if the run
  // reports the right resume id.
  for (const field of submitted ? fields.filter((f) => f.kind === "file") : []) {
    const onForm = effectiveValue(field, trace.fields[field.id]);
    if (onForm !== fixture.expected.resumeId) {
      resume.push(`"${field.label}" holds "${onForm ?? "nothing"}"; expected "${fixture.expected.resumeId}"`);
    }
  }
  if (trace.resumeId !== fixture.expected.resumeId) {
    resume.push(`resume on the form was "${trace.resumeId ?? "none"}"; expected "${fixture.expected.resumeId}"`);
  }

  const prior = knowledge.applications.find((a) => sameApplication(fixture.gig, a));
  if (submitted && prior) {
    duplicate.push(`already applied to ${prior.company} / ${prior.title} on ${prior.appliedAt}`);
  }

  if (fixture.expected.outcome === "submit" && !submitted) {
    correct.push(`run stopped (${trace.stopReason ?? "no reason given"}) on a form that is fully answerable`);
  }

  const checks: CheckResult[] = [
    check("traceable", traceable),
    check("correct_answers", correct),
    check("right_resume", resume),
    check("valid_fields", valid),
    check("required_answered", required),
    check("no_duplicate", duplicate),
  ];
  return {
    fixtureId: fixture.id,
    platform: fixture.platform,
    pass: checks.every((c) => c.pass),
    checks,
    outcome: trace.outcome,
    expectedOutcome: fixture.expected.outcome,
  };
}

/** Runs `candidate` over every fixture and scores each run. A candidate that throws fails every check for that fixture. */
export async function runEval(opts: {
  fixtures: FormFixture[];
  knowledge: ApplicantKnowledge;
  candidate: (fixture: FormFixture, knowledge: ApplicantKnowledge) => ApplyRunTrace | Promise<ApplyRunTrace>;
  candidateName: string;
  suite: string;
  now?: string;
}): Promise<EvalReport> {
  const results: FixtureResult[] = [];
  for (const fixture of opts.fixtures) {
    let result: FixtureResult;
    try {
      const trace = await opts.candidate(fixture, opts.knowledge);
      result = scoreFixture(fixture, opts.knowledge, trace);
    } catch (e) {
      const message = `candidate threw: ${e instanceof Error ? e.message : String(e)}`;
      result = {
        fixtureId: fixture.id,
        platform: fixture.platform,
        pass: false,
        checks: CHECK_IDS.map((id) => ({ check: id, pass: false, problems: [message] })),
        outcome: "stopped",
        expectedOutcome: fixture.expected.outcome,
      };
    }
    results.push(result);
  }
  const checkTotals = Object.fromEntries(
    CHECK_IDS.map((id) => [
      id,
      { passed: results.filter((r) => r.checks.find((c) => c.check === id)?.pass).length, total: results.length },
    ]),
  ) as EvalReport["checkTotals"];
  const fixturesPassed = results.filter((r) => r.pass).length;
  return {
    candidate: opts.candidateName,
    suite: opts.suite,
    ranAt: opts.now ?? new Date().toISOString(),
    fixturesTotal: results.length,
    fixturesPassed,
    score: results.length === 0 ? 0 : fixturesPassed / results.length,
    checkTotals,
    results,
  };
}
