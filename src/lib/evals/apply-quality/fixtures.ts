// Fixture loading (PANT-1847). The built-in suite ships with the repo and
// uses a synthetic applicant; a private suite (the owner's real recorded
// forms and answers) lives outside the repo and is pointed to by
// GIGRADAR_EVAL_FIXTURES_DIR, with the same layout:
//
//   <dir>/knowledge.json     ApplicantKnowledge
//   <dir>/forms/*.json       one FormFixture per file
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ApplicantKnowledgeSchema, FormFixtureSchema, type ApplicantKnowledge, type FormFixture } from "./types.js";

export interface EvalSuite {
  name: string;
  dir: string;
  knowledge: ApplicantKnowledge;
  fixtures: FormFixture[];
}

export const BUILTIN_FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`apply evals: could not read ${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Loads and validates one suite directory. Throws with the offending file named on any schema error. */
export function loadSuite(dir: string, name: string): EvalSuite {
  const knowledgeFile = path.join(dir, "knowledge.json");
  const knowledge = ApplicantKnowledgeSchema.safeParse(readJson(knowledgeFile));
  if (!knowledge.success) throw new Error(`apply evals: ${knowledgeFile} is invalid: ${knowledge.error.message}`);

  const formsDir = path.join(dir, "forms");
  const files = fs.readdirSync(formsDir).filter((f) => f.endsWith(".json")).sort();
  const fixtures: FormFixture[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    const file = path.join(formsDir, f);
    const parsed = FormFixtureSchema.safeParse(readJson(file));
    if (!parsed.success) throw new Error(`apply evals: ${file} is invalid: ${parsed.error.message}`);
    const fixture = parsed.data;
    if (seen.has(fixture.id)) throw new Error(`apply evals: duplicate fixture id "${fixture.id}" in ${file}`);
    seen.add(fixture.id);
    const fieldIds = new Set(fixture.steps.flatMap((s) => s.fields.map((x) => x.id)));
    for (const id of Object.keys(fixture.expected.answers)) {
      if (!fieldIds.has(id)) throw new Error(`apply evals: ${file} expects an answer for "${id}", which is not a field on the form`);
    }
    if (!knowledge.data.resumes.some((r) => r.id === fixture.expected.resumeId)) {
      throw new Error(`apply evals: ${file} expects resume "${fixture.expected.resumeId}", which is not in knowledge.json`);
    }
    fixtures.push(fixture);
  }
  if (fixtures.length === 0) throw new Error(`apply evals: no fixtures in ${formsDir}`);
  return { name, dir, knowledge: knowledge.data, fixtures };
}

/** The built-in suite, plus the private suite when GIGRADAR_EVAL_FIXTURES_DIR is set. */
export function loadSuites(env: Partial<Record<string, string>> = process.env): EvalSuite[] {
  const suites = [loadSuite(BUILTIN_FIXTURES_DIR, "builtin")];
  const privateDir = env.GIGRADAR_EVAL_FIXTURES_DIR;
  if (privateDir) suites.push(loadSuite(privateDir, "private"));
  return suites;
}
