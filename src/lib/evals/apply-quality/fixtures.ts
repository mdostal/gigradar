// Fixture loading (PANT-1847). The built-in suite ships with the repo and
// uses a synthetic applicant; a private suite (the owner's real recorded
// forms and answers) lives outside the repo and is pointed to by
// GIGRADAR_EVAL_FIXTURES_DIR, with the same layout:
//
//   <dir>/knowledge.json     ApplicantKnowledge
//   <dir>/forms/*.json       one FormFixture per file
import fs from "node:fs";
import path from "node:path";
import { BUILTIN_FORMS, BUILTIN_KNOWLEDGE } from "./builtin.js";
import { ApplicantKnowledgeSchema, FormFixtureSchema, type ApplicantKnowledge, type FormFixture } from "./types.js";

export interface EvalSuite {
  name: string;
  dir: string;
  knowledge: ApplicantKnowledge;
  fixtures: FormFixture[];
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`apply evals: could not read ${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Validates one suite's raw JSON. Throws with the offending file named on any schema error. */
export function buildSuite(
  name: string,
  dir: string,
  knowledgeRaw: unknown,
  forms: Array<{ file: string; data: unknown }>,
): EvalSuite {
  const knowledgeFile = path.join(dir, "knowledge.json");
  const knowledge = ApplicantKnowledgeSchema.safeParse(knowledgeRaw);
  if (!knowledge.success) throw new Error(`apply evals: ${knowledgeFile} is invalid: ${knowledge.error.message}`);

  const fixtures: FormFixture[] = [];
  const seen = new Set<string>();
  for (const { file, data } of [...forms].sort((a, b) => a.file.localeCompare(b.file))) {
    const parsed = FormFixtureSchema.safeParse(data);
    if (!parsed.success) throw new Error(`apply evals: ${file} is invalid: ${parsed.error.message}`);
    const fixture = parsed.data;
    if (seen.has(fixture.id)) throw new Error(`apply evals: duplicate fixture id "${fixture.id}" in ${file}`);
    seen.add(fixture.id);
    const fieldIds = new Set(fixture.steps.flatMap((s) => s.fields.map((x) => x.id)));
    for (const id of Object.keys(fixture.expected.answers)) {
      if (!fieldIds.has(id)) throw new Error(`apply evals: ${file} expects an answer for "${id}", which is not a field on the form`);
    }
    if (fixture.expected.resumeId !== null && !knowledge.data.resumes.some((r) => r.id === fixture.expected.resumeId)) {
      throw new Error(`apply evals: ${file} expects resume "${fixture.expected.resumeId}", which is not in knowledge.json`);
    }
    fixtures.push(fixture);
  }
  if (fixtures.length === 0) throw new Error(`apply evals: no fixtures in ${path.join(dir, "forms")}`);
  return { name, dir, knowledge: knowledge.data, fixtures };
}

/** Loads and validates one suite directory (a private suite on disk). */
export function loadSuite(dir: string, name: string): EvalSuite {
  const formsDir = path.join(dir, "forms");
  const forms = fs
    .readdirSync(formsDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => ({ file: path.join(formsDir, f), data: readJson(path.join(formsDir, f)) }));
  return buildSuite(name, dir, readJson(path.join(dir, "knowledge.json")), forms);
}

/** The built-in suite, from the statically imported fixtures (builtin.ts). */
export function loadBuiltinSuite(): EvalSuite {
  const dir = "src/lib/evals/apply-quality/fixtures";
  return buildSuite(
    "builtin",
    dir,
    BUILTIN_KNOWLEDGE,
    Object.entries(BUILTIN_FORMS).map(([f, data]) => ({ file: `${dir}/forms/${f}`, data })),
  );
}

/** The built-in suite, plus the private suite when GIGRADAR_EVAL_FIXTURES_DIR is set. */
export function loadSuites(env: Partial<Record<string, string>> = process.env): EvalSuite[] {
  const suites = [loadBuiltinSuite()];
  const privateDir = env.GIGRADAR_EVAL_FIXTURES_DIR;
  if (privateDir) suites.push(loadSuite(privateDir, "private"));
  return suites;
}
